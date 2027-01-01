"""Docker runtime adapter for sandboxd.

Ports the hardened runner semantics of the legacy LearnGraph Docker backend
(UID 65532, read-only rootfs, drop ALL, NNP, seccomp profiles, resource
limits, network-none default, reviewed per-sandbox egress) onto named volumes
and per-sandbox internal egress networks.

Security invariants (fail closed):
- image must be an immutable sha256 digest reference;
- API callers can never express privileged / host mounts / host network /
  device / cap_add options — this adapter only builds fixed hardened specs;
- file paths are validated by the controller before reaching this layer and
  re-checked here;
- output/exec timeout terminates the execution's container-local process group;
- only containers/volumes/networks bearing the deployment's managed labels
  are ever touched.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import io
import json
import logging
import re
import struct
import tarfile
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import urlsplit, urlunsplit

from sandboxd.runtime.port import (
    FILE_MEMORY_LIMIT,
    StagedFile,
    RuntimeCapability,
    RuntimeCreateSpec,
    RuntimeExecResult,
    RuntimeFileEntry,
    RuntimeHandle,
)
from sandboxd.paths import validate_relative_path
from sandboxd.runtime.resident import PROGRAM, ResidentRunner

logger = logging.getLogger(__name__)

CODE_RUNTIME_KIND = "python-node"
BROWSER_RUNTIME_KIND = "python-node-browser"
CODE_SHM_SIZE = "64m"
BROWSER_SHM_SIZE = "1g"
WORKSPACE_MOUNT = "/workspace"
RUNNER_UID = "65532:65532"
MAX_WORKSPACE_FILES = 20_000
MAX_WORKSPACE_DIRS = 5_000
_SANITIZE = re.compile(r"[^a-z0-9_.-]+")


class DockerRuntimeError(RuntimeError):
    pass


class DockerRuntimeUnavailable(DockerRuntimeError):
    pass


class DockerWorkspaceQuotaExceeded(DockerRuntimeError):
    pass


class DockerOutputLimitExceeded(DockerRuntimeError):
    pass


def image_ref_is_pinned(image_ref: str) -> bool:
    if "@sha256:" in image_ref:
        return True
    if image_ref.startswith("sha256:"):
        digest = image_ref.removeprefix("sha256:")
        return len(digest) == 64 and all(ch in "0123456789abcdef" for ch in digest)
    return False


def sanitize_name(value: str, *, max_len: int = 63) -> str:
    """Docker object name sanitization (lowercase alnum, dash, underscore, dot)."""
    cleaned = _SANITIZE.sub("-", value.casefold()).strip("-")
    return cleaned[:max_len]


def proxy_url_with_digest(proxy_url: str, digest: str | None) -> str:
    """Embed the egress policy digest as proxy URL userinfo.

    Plain HTTP clients (curl/wget/requests) read HTTP(S)_PROXY and send a bare
    CONNECT; the multi-tenant egress proxy identifies the workspace by the
    ``Proxy-Authorization: Basic <digest>:...`` header. Embedding the digest as
    URL userinfo makes every plain client authenticate automatically. The
    dedicated fetch runner still sets ``auth=(digest, "")`` explicitly (httpx
    honors it over URL userinfo), so both paths agree on the username=digest.
    """
    if not digest:
        return proxy_url
    parts = urlsplit(proxy_url)
    host = parts.hostname or ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    netloc = f"{digest}:x@{host}"
    if parts.port:
        netloc += f":{parts.port}"
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def _seccomp_options(seccomp_dir: str, runtime_kind: str) -> list[str]:
    if runtime_kind == CODE_RUNTIME_KIND:
        profile_name = "seccomp_profile_code.json"
    elif runtime_kind == BROWSER_RUNTIME_KIND:
        profile_name = "seccomp_profile.json"
    else:
        raise DockerRuntimeUnavailable(f"Unsupported runtime kind: {runtime_kind}")
    profile_path = Path(seccomp_dir) / profile_name
    try:
        profile = json.loads(profile_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise DockerRuntimeUnavailable(
            f"seccomp profile is unavailable for {runtime_kind}"
        ) from exc
    return [f"seccomp={json.dumps(profile, separators=(',', ':'))}", "no-new-privileges:true"]


_WALK_USAGE_SCRIPT = (
    "import json, os\n"
    "root = '/workspace'\n"
    "total = files = dirs = 0\n"
    "for dp, dns, fns in os.walk(root):\n"
    "    dirs += 1\n"
    "    for name in fns:\n"
    "        p = os.path.join(dp, name)\n"
    "        total += os.path.getsize(p) if os.path.isfile(p) else 0\n"
    "        files += 1\n"
    "print(json.dumps({'bytes': total, 'files': files, 'dirs': dirs}))"
)


class DockerRuntimeBackend:
    """Volume-based hardened Docker runtime implementing RuntimeBackendPort."""

    def __init__(
        self,
        *,
        deployment_id: str,
        docker_host: str | None = None,
        runtime_image: str | None = None,
        egress_proxy_url: str | None = None,
        egress_proxy_container: str | None = None,
        seccomp_dir: str = "",
        workspace_uid: str = RUNNER_UID,
        cgroup_parent: str | None = None,
        resident_enabled: bool = True,
        preload_python: bool = False,
    ) -> None:
        self.deployment_id = deployment_id
        self.docker_host = docker_host
        self.runtime_image = runtime_image or ""
        self.egress_proxy_url = egress_proxy_url
        self.egress_proxy_container = egress_proxy_container
        self.seccomp_dir = seccomp_dir
        self.workspace_uid = workspace_uid
        self.cgroup_parent = cgroup_parent
        self._cpu_sample = None
        self.resident_enabled = resident_enabled
        self.preload_python = preload_python
        self._runners = {}
        self._runner_lock = threading.Lock()
        self._memory_samples = {}
        self._managed_labels = {
            "com.learngraph.managed": "true",
            "com.learngraph.deployment_id": deployment_id,
        }
        self._client_lock = threading.Lock()
        self._cached_client: Any = None
        self._usage_cache: dict[str, tuple[float, dict[str, int]]] = {}
        self._usage_lock = threading.Lock()

    # --- docker client -----------------------------------------------------

    def _create_client(self) -> Any:
        try:
            import docker
        except ImportError as exc:
            raise DockerRuntimeUnavailable("docker SDK is not installed") from exc
        try:
            if self.docker_host:
                client = docker.DockerClient(base_url=self.docker_host, timeout=30)
            else:
                client = docker.from_env(timeout=30)
            client.ping()
            return client
        except Exception as exc:
            raise DockerRuntimeUnavailable(f"Docker Engine is unavailable: {type(exc).__name__}") from exc

    def _client(self):
        with self._client_lock:
            if self._cached_client is not None:
                return self._cached_client
            client = self._create_client()
            self._cached_client = client
            return client

    def _invalidate_client(self, client: Any) -> None:
        with self._client_lock:
            if client is not None and client is self._cached_client:
                self._cached_client = None
        if client is not None:
            try:
                client.close()
            except Exception:  # noqa: BLE001
                pass

    def _close(self, client: Any) -> None:
        if client is None:
            return
        with self._client_lock:
            is_cached = client is self._cached_client
        if not is_cached:
            try:
                client.close()
            except Exception:  # noqa: BLE001
                pass

    def close(self) -> None:
        with self._runner_lock:
            runners = list(self._runners.values())
            self._runners.clear()
        for runner in runners:
            if runner:
                runner.close()
        with self._client_lock:
            client = self._cached_client
            self._cached_client = None
        if client is not None:
            try:
                client.close()
            except Exception:  # noqa: BLE001
                pass

    def probe(self) -> RuntimeCapability:
        """Probe Docker Engine reachability only.

        Runtime image presence is a controller/store concern (env pin or
        Bootstrap-installed record); the adapter must not fail-closed just
        because no env image was provided when a Bootstrap record exists.
        """
        client = None
        try:
            client = self._client()
            client.ping()
        except DockerRuntimeUnavailable as exc:
            return RuntimeCapability(False, str(exc))
        except Exception:
            self._invalidate_client(client)
            client = None
            try:
                client = self._client()
                client.ping()
            except DockerRuntimeUnavailable as exc:
                return RuntimeCapability(False, str(exc))
            except Exception:
                return RuntimeCapability(False, "Docker Engine is unavailable")
        finally:
            self._close(client)
        return RuntimeCapability(True)

    def artifact_present(self, runtime_digest: str) -> bool:
        """True when the immutable runtime image still exists in Docker Engine.

        Readiness and status reporting must not trust a persisted runtime record
        alone: if the image is deleted while the daemon is running, every new
        sandbox fails at create time. Presence is a cheap metadata lookup, so
        it is safe to call on every health/status probe.
        """
        client = None
        try:
            client = self._client()
            client.images.get(runtime_digest)
            return True
        except Exception:  # noqa: BLE001 - presence probe is best-effort
            return False
        finally:
            self._close(client)

    def capacity(self) -> tuple[int, int]:
        client = self._client()
        try:
            info = client.info()
            return int(info.get("NCPU") or 0), int(info.get("MemTotal") or 0)
        finally:
            self._close(client)

    def _host_pressure(self, host_memory):
        # /proc reflects the daemon host for a local Docker socket only.
        result = {}
        if self.docker_host and not self.docker_host.startswith('unix:'):
            return result
        try:
            lines = Path('/proc/meminfo').read_text().splitlines()
            available = next(int(line.split()[1]) * 1024 for line in lines if line.startswith('MemAvailable:'))
            result['host_used_memory_bytes'] = max(0, host_memory - available)
            ticks = [int(n) for n in Path('/proc/stat').read_text().splitlines()[0].split()[1:9]]
            total, idle = sum(ticks), ticks[3] + ticks[4]
            previous = self._cpu_sample
            self._cpu_sample = total, idle
            if previous and total > previous[0]:
                busy = 1 - (idle - previous[1]) / (total - previous[0])
                result['observed_cpu_percent'] = max(0, min(100, 100 * busy))
        except (OSError, ValueError, IndexError, StopIteration):
            pass
        for resource in ('cpu', 'memory', 'io'):
            try:
                sample = Path('/proc/pressure', resource).read_text().splitlines()[0]
                result[resource + '_pressure'] = float(sample.split()[1].split('=')[1])
            except (OSError, ValueError, IndexError):
                continue
        return result

    def observe(self) -> dict[str, Any]:
        """Aggregate live resource usage of this deployment's managed
        containers (memory working-set). Host totals are returned alongside so
        schedulers can compute pressure ratios for dynamic admission."""
        from docker.errors import InvalidVersion

        client = self._client()
        try:
            info = client.info()
            host_cpu = int(info.get("NCPU") or 0)
            host_memory = int(info.get("MemTotal") or 0)
            observed_memory = 0
            active_containers = 0
            try:
                containers = client.containers.list(
                    filters={
                        "label": f"com.learngraph.deployment_id={self.deployment_id}"
                    }
                )
            except Exception:  # noqa: BLE001 - probe is best-effort
                containers = []
            def _sample_memory(container: Any) -> int:
                try:
                    # We only need memory usage. Docker's default non-streaming
                    # mode waits for two samples (needed for CPU deltas), which
                    # used to add a sampling interval for every container.
                    try:
                        stat = container.stats(stream=False, one_shot=True)
                    except InvalidVersion:
                        stat = container.stats(stream=False)
                except Exception:  # noqa: BLE001 - one bad container must not fail the probe
                    return 0
                return int((stat.get("memory_stats") or {}).get("usage") or 0)

            if len(containers) > 1:
                with ThreadPoolExecutor(max_workers=min(8, len(containers))) as pool:
                    mems = list(pool.map(_sample_memory, containers))
            else:
                mems = [_sample_memory(c) for c in containers]
            self._memory_samples = {getattr(container, 'id', ''): size for container, size in zip(containers, mems)}
            for mem in mems:
                if mem:
                    observed_memory += mem
                    active_containers += 1
            return {
                "host_cpu_count": host_cpu,
                "host_memory_bytes": host_memory,
                "observed_memory_bytes": observed_memory,
                **self._host_pressure(host_memory),
                "active_containers": active_containers,
            }
        finally:
            self._close(client)

    # --- lifecycle ---------------------------------------------------------

    def _managed_labels_for(self, spec: RuntimeCreateSpec) -> dict[str, str]:
        labels = dict(self._managed_labels)
        labels.update(
            {
                "com.learngraph.sandbox_id": spec.sandbox_id,
                "com.learngraph.session_id": spec.session_id,
                "com.learngraph.runtime_kind": spec.runtime_kind,
                "com.learngraph.volume_name": spec.workspace_ref,
                "com.learngraph.workspace_limit_bytes": str(spec.disk_bytes),
                "com.learngraph.policy_digest": spec.policy_digest or "",
                "com.learngraph.egress_network": spec.egress_network or "",
            }
        )
        labels.update(spec.labels)
        return labels

    def _egress_proxy_container(self, client: Any):
        """Locate the egress proxy container to attach to per-sandbox networks.

        Resolution order: configured container name/ID, then the compose
        service label. Failing to find the proxy is a hard error (fail closed)
        so a misconfigured egress never silently dead-ends runners.
        """
        name = (self.egress_proxy_container or "").strip()
        candidates: list[Any] = []
        if name:
            try:
                candidates = [client.containers.get(name)]
            except Exception:  # noqa: BLE001
                candidates = []
        if not candidates:
            try:
                candidates = client.containers.list(
                    filters={"label": "com.docker.compose.service=egress-proxy"}
                )
            except Exception:  # noqa: BLE001
                candidates = []
        if not candidates:
            raise DockerRuntimeUnavailable(
                "egress proxy container was not found (configure SANDBOXD_EGRESS_PROXY_CONTAINER)"
            )
        return candidates[0]

    def _ensure_egress_network(self, client: Any, spec: RuntimeCreateSpec) -> str | None:
        if not spec.policy_digest or not spec.egress_network or not self.egress_proxy_url:
            return None
        try:
            network = client.networks.get(spec.egress_network)
            network_labels = (network.attrs or {}).get("Labels") or {}
            if network_labels.get("com.learngraph.managed") != "true" or network_labels.get(
                "com.learngraph.deployment_id"
            ) != self.deployment_id:
                raise DockerRuntimeUnavailable(
                    f"egress network {spec.egress_network} exists but is not managed by this deployment"
                )
        except DockerRuntimeUnavailable:
            raise
        except Exception:
            network = client.networks.create(
                spec.egress_network,
                driver="bridge",
                internal=True,
                labels={
                    "com.learngraph.managed": "true",
                    "com.learngraph.deployment_id": self.deployment_id,
                    "com.learngraph.sandbox_id": spec.sandbox_id,
                },
            )
        # Attach the egress proxy to the per-sandbox network so the runner can
        # actually reach it, and alias it with the proxy URL hostname (e.g.
        # ``egress-proxy``) so ``HTTP(S)_PROXY=http://egress-proxy:8888``
        # resolves inside the isolated network. Idempotent: an
        # already-attached proxy is skipped.
        from urllib.parse import urlsplit

        proxy_host = ""
        try:
            proxy_host = (urlsplit(self.egress_proxy_url).hostname or "").strip()
        except Exception:  # noqa: BLE001
            proxy_host = ""
        proxy = self._egress_proxy_container(client)
        try:
            attached = [c.id for c in network.containers]
        except Exception:  # noqa: BLE001
            attached = []
        if proxy.id not in attached:
            try:
                network.connect(proxy, aliases=[proxy_host] if proxy_host else None)
            except Exception as exc:  # noqa: BLE001
                raise DockerRuntimeUnavailable(
                    f"failed to attach egress proxy to {spec.egress_network}: {type(exc).__name__}"
                ) from exc
        return spec.egress_network

    def create(self, spec: RuntimeCreateSpec) -> RuntimeHandle:
        if not image_ref_is_pinned(spec.runtime_ref):
            raise DockerRuntimeUnavailable("runtime image must be an immutable sha256 digest")
        client = self._client()
        container = None
        try:
            from docker.types import Mount, Ulimit

            client.images.get(spec.runtime_ref)
            try:
                volume = client.volumes.get(spec.workspace_ref)
                volume_labels = (volume.attrs or {}).get("Labels") or {}
                if volume_labels.get("com.learngraph.managed") != "true":
                    raise DockerRuntimeUnavailable(
                        f"volume {spec.workspace_ref} exists but is not managed by this deployment"
                    )
            except DockerRuntimeUnavailable:
                raise
            except Exception:
                client.volumes.create(
                    spec.workspace_ref,
                    labels={
                        "com.learngraph.managed": "true",
                        "com.learngraph.deployment_id": self.deployment_id,
                        "com.learngraph.sandbox_id": spec.sandbox_id,
                    },
                )

            egress_network = self._ensure_egress_network(client, spec)
            network_kwargs: dict[str, Any]
            container_env: list[str] = []
            if egress_network:
                network_kwargs = {"network": egress_network}
                proxy_url = proxy_url_with_digest(
                    self.egress_proxy_url, spec.policy_digest
                )
                container_env = [
                    "HTTP_PROXY=" + proxy_url,
                    "HTTPS_PROXY=" + proxy_url,
                    "NO_PROXY=localhost,127.0.0.1,.local",
                    "LEARNGRAPH_EGRESS_POLICY_DIGEST=" + spec.policy_digest,
                ]
            else:
                # Default posture: fully offline.
                network_kwargs = dict(network_mode="none")

            shm_size = CODE_SHM_SIZE if spec.runtime_kind == CODE_RUNTIME_KIND else BROWSER_SHM_SIZE
            container = client.containers.create(
                spec.runtime_ref,
                command=["sleep", "infinity"],
                detach=True,
                name=f"lg-sb-{spec.sandbox_id}",
                labels=self._managed_labels_for(spec),
                **network_kwargs,
                environment=(
                    container_env
                    + [
                        "HOME=/tmp",
                        "XDG_CONFIG_HOME=/tmp/.config",
                        "XDG_CACHE_HOME=/tmp/.cache",
                    ]
                ),
                read_only=True,
                user=self.workspace_uid,
                cap_drop=["ALL"],
                security_opt=_seccomp_options(self.seccomp_dir, spec.runtime_kind),
                mem_limit=spec.memory_bytes,
                memswap_limit=spec.memory_swap_bytes,
                pids_limit=spec.pids_max,
                nano_cpus=int(spec.cpu_count * 1_000_000_000),
                cpu_shares=max(2, int((spec.cpu_request or spec.cpu_count) * 1024)),
                cgroup_parent=self.cgroup_parent,
                ulimits=[
                    Ulimit(name="fsize", soft=spec.disk_bytes, hard=spec.disk_bytes),
                ],
                shm_size=shm_size,
                mounts=[
                    Mount(
                        target=WORKSPACE_MOUNT,
                        source=spec.workspace_ref,
                        type="volume",
                        read_only=False,
                    )
                ],
                tmpfs={"/tmp": "rw,noexec,nosuid,nodev,size=67108864,mode=1777"},
            )
            container.start()
            return RuntimeHandle(spec.sandbox_id, container.id)
        except DockerRuntimeUnavailable:
            raise
        except Exception as exc:
            if container is not None:
                try:
                    container.remove(force=True)
                except Exception:  # noqa: BLE001
                    pass
            raise DockerRuntimeError(f"failed to create sandbox runtime: {type(exc).__name__}") from exc
        finally:
            self._close(client)

    def _container(self, client: Any, handle: RuntimeHandle):
        try:
            container = client.containers.get(handle.runtime_instance_id or f'lg-sb-{handle.sandbox_id}')
        except Exception as exc:
            from docker.errors import NotFound
            if isinstance(exc, NotFound):
                raise DockerRuntimeError("sandbox runtime container is missing") from exc
            raise DockerRuntimeUnavailable("sandbox runtime inspection failed") from exc
        if (container.labels.get('com.learngraph.managed') != 'true'
                or container.labels.get('com.learngraph.deployment_id') != self.deployment_id
                or container.labels.get('com.learngraph.sandbox_id', '') != handle.sandbox_id
                or (not handle.sandbox_id and container.labels.get('com.learngraph.smoke') != 'true')):
            raise DockerRuntimeUnavailable(
                "container is not managed by this sandboxd deployment"
            )
        return container

    # --- bootstrap ---------------------------------------------------------

    def install_runtime(self, source: str) -> tuple[str, dict[str, str]]:
        """Install a runtime from an opaque source (registry tag or digest).

        Docker implementation: pull the tag and resolve an immutable
        ``sha256:...`` RepoDigest. Returns ``(runtime_digest, labels)``. Tags
        that resolve to multiple repositories are rejected (the deployment
        pins one registry).
        """
        tag = (source or "").strip()
        if not tag:
            raise DockerRuntimeError("bootstrap runtime source must not be empty")
        if "@sha256:" in tag or tag.startswith("sha256:"):
            # Already an immutable reference; verify presence without pulling.
            digest_ref = tag
        else:
            client = None
            try:
                client = self._client()
                try:
                    pulled = client.images.pull(tag)
                except Exception as exc:
                    raise DockerRuntimeUnavailable(
                        f"failed to pull bootstrap image {tag}: {type(exc).__name__}"
                    ) from exc
                repo_digests = [d for d in (pulled.attrs or {}).get("RepoDigests") or [] if "@sha256:" in d]
                if not repo_digests:
                    raise DockerRuntimeError(
                        f"bootstrap image {tag} has no RepoDigest; refusing to pin it"
                    )
                if len({d.split("@", 1)[1] for d in repo_digests}) != 1:
                    raise DockerRuntimeError(
                        f"bootstrap image {tag} resolves to multiple digests; refusing to pin it"
                    )
                digest_ref = repo_digests[0]
            finally:
                self._close(client)
        if not image_ref_is_pinned(digest_ref):
            raise DockerRuntimeError(f"resolved image reference is not pinned: {digest_ref}")
        client = None
        try:
            client = self._client()
            image = client.images.get(digest_ref)
            labels = dict(image.labels or {})
        except Exception as exc:
            raise DockerRuntimeUnavailable(
                f"pinned bootstrap image {digest_ref} is not present in Docker Engine"
            ) from exc
        finally:
            self._close(client)
        return digest_ref, labels

    def smoke_test(
        self, runtime_digest: str, runtime_kind: str, *, timeout_seconds: int = 120
    ) -> tuple[bool, str]:
        """Run a bounded offline smoke of a pinned runner image.

        Creates a short-lived hardened container (no workspace volume, network
        none, runner UID, read-only rootfs, drop ALL, NNP, seccomp, resource
        limits, tmpfs) and executes fixed interpreter probes (Python + Node).
        Browser runtimes must also launch Chromium and produce a screenshot.
        The container is always removed in ``finally``; a crash leaves no
        managed smoke container behind.
        """
        image_ref = runtime_digest
        if not image_ref_is_pinned(image_ref):
            return False, "image is not an immutable sha256 digest"
        client = self._client()
        container = None
        try:
            from docker.types import Ulimit

            client.images.get(image_ref)
            shm_size = (
                CODE_SHM_SIZE
                if runtime_kind == CODE_RUNTIME_KIND
                else BROWSER_SHM_SIZE
            )
            # Chromium's renderer/print processes exceed the interpreter-only
            # budget, especially when ARM64 runs under QEMU. Match the default
            # browser session limits; keep code-only smoke lightweight.
            memory_bytes = 2 * 1024**3 if runtime_kind == BROWSER_RUNTIME_KIND else 512 * 1024**2
            pids_limit = 512 if runtime_kind == BROWSER_RUNTIME_KIND else 128
            container = client.containers.create(
                image_ref,
                command=["sleep", "infinity"],
                detach=True,
                name=f"lg-sandboxd-smoke-{uuid.uuid4().hex[:8]}",
                labels={
                    "com.learngraph.managed": "true",
                    "com.learngraph.deployment_id": self.deployment_id,
                    "com.learngraph.smoke": "true",
                },
                network_mode="none",
                environment=[
                    "HOME=/tmp",
                    "XDG_CONFIG_HOME=/tmp/.config",
                    "XDG_CACHE_HOME=/tmp/.cache",
                ],
                read_only=True,
                user=self.workspace_uid,
                cap_drop=["ALL"],
                security_opt=_seccomp_options(self.seccomp_dir, runtime_kind),
                mem_limit=memory_bytes,
                memswap_limit=memory_bytes,
                pids_limit=pids_limit,
                nano_cpus=1_000_000_000,
                ulimits=[
                    Ulimit(
                        name="fsize",
                        soft=64 * 1024 * 1024,
                        hard=64 * 1024 * 1024,
                    )
                ],
                shm_size=shm_size,
                tmpfs={"/tmp": "rw,noexec,nosuid,nodev,size=67108864,mode=1777"},
            )
            container.start()
            probes = (
                (
                    "python",
                    "-c",
                    "import sys, json; print(json.dumps({'python': sys.version.split()[0]}))",
                ),
                ("node", "--version"),
            )
            if runtime_kind == BROWSER_RUNTIME_KIND:
                probes += (("node", "/opt/learngraph/browser-smoke.js"),)
            for argv in probes:
                result = self._run_exec(
                    client,
                    container,
                    argv,
                    workdir="/tmp",
                    timeout_seconds=timeout_seconds,
                    output_limit=16 * 1024,
                )
                if result.timed_out:
                    return False, f"smoke timed out for {' '.join(argv)}"
                if result.exit_code != 0:
                    # Chromium prints its full launch command before the real
                    # failure. Preserve the tail containing the fatal reason.
                    detail = result.stderr.decode("utf-8", "replace").strip()[-1200:]
                    return False, f"smoke failed for {' '.join(argv)}: {detail or result.exit_code}"
            return True, ""
        except DockerRuntimeUnavailable:
            raise
        except Exception as exc:  # noqa: BLE001 - smoke must never crash the daemon
            return False, f"smoke failed: {type(exc).__name__}"
        finally:
            if container is not None:
                try:
                    container.remove(force=True, v=False)
                except Exception:  # noqa: BLE001
                    pass
            self._close(client)

    def list_managed(self, deployment_id: str) -> list[tuple[str, str]]:
        """Return ``(sandbox_id, created_at)`` for managed containers of a deployment.

        Used by reconciliation to detect orphans (objects whose durable record
        is gone). Only containers bearing the deployment's managed labels are
        considered.
        """
        client = self._client()
        try:
            containers = client.containers.list(
                all=True,
                filters={
                    "label": [
                        "com.learngraph.managed=true",
                        f"com.learngraph.deployment_id={deployment_id}",
                    ]
                },
            )
            result: list[tuple[str, str]] = []
            for container in containers:
                sandbox_id = container.labels.get("com.learngraph.sandbox_id")
                if not sandbox_id:
                    continue
                created_at = ""
                try:
                    created_at = str((container.attrs or {}).get("Created") or "")
                except Exception:  # noqa: BLE001
                    pass
                result.append((sandbox_id, created_at))
            return result
        finally:
            self._close(client)

    def observed_memory(self, container_id):
        return self._memory_samples.get(container_id, 0)

    def _disconnect(self, handle):
        with self._runner_lock:
            runner = self._runners.pop(handle.runtime_instance_id, None)
        if runner:
            runner.close()

    def _runner(self, handle):
        with self._runner_lock:
            runner = self._runners.get(handle.runtime_instance_id)
            return runner if runner and not runner.closed else None

    def is_live(self, handle):
        runner = self._runner(handle)
        return runner is not None and not runner.closed

    def _connect_runner(self, container):
        if not self.resident_enabled or not container.labels.get('com.learngraph.sandbox_id'):
            return None
        with self._runner_lock:
            current = self._runners.get(container.id)
            if current and not current.closed:
                return current
            if container.id in self._runners and current is None:
                return None
            self._runners[container.id] = None
        runner = None
        try:
            stream = container.exec_run(['python', '-I', '-u', '-c', PROGRAM], stdin=True,
                                        socket=True, user=RUNNER_UID).output
            runner = ResidentRunner(stream, self._read_frame)
            runner.call('ping')
        except Exception:
            if runner:
                runner.close()
            logger.warning('Resident runner unavailable, using detached supervisor', exc_info=True)
            return None
        with self._runner_lock:
            if container.id in self._runners:
                self._runners[container.id] = runner
                return runner
        runner.close()
        return None

    def prepare_runner(self, handle):
        if not self.resident_enabled and not self.preload_python:
            return
        container = self._ensure_running(self._client(), handle)
        self._connect_runner(container)
        if self.preload_python:
            # Only trusted image modules, before the first assignment. Warm filesystem pages
            # without sharing mutable interpreter state or native thread pools with commands.
            container.exec_run(['python', '-I', '-B', '-c',
                'import importlib.util as u; [__import__(m) for m in ("openpyxl","numpy","pandas") if u.find_spec(m)]'],
                user=RUNNER_UID, detach=True)

    def wait_execution(self, handle, execution_id, seconds):
        runner = self._runner(handle)
        if runner:
            runner.wait(execution_id, seconds)
        else:
            time.sleep(min(.08, seconds))

    def resume(self, sandbox_id: str, runtime_instance_id: str | None) -> RuntimeHandle:
        client = self._client()
        try:
            container = self._container(client, RuntimeHandle(sandbox_id, runtime_instance_id))
            if container.status != "running":
                container.start()
            return RuntimeHandle(sandbox_id, container.id)
        finally:
            self._close(client)

    def grow(self, handle, limits):
        container = self._container(self._client(), handle)
        container.update(mem_limit=limits['memory_bytes'], memswap_limit=limits['memory_swap_bytes'],
                         cpu_shares=max(2, int(limits['cpu_request'] * 1024)))

    def checkpoint(self, handle: RuntimeHandle) -> None:
        self._disconnect(handle)
        client = self._client()
        container = self._container(client, handle)
        api = client.api
        response = api._post_json(api._url('/containers/{0}/checkpoints', container.id),
                                  data={'CheckpointID': 'lg-idle', 'Exit': True})
        api._raise_for_status(response)

    def restore(self, handle: RuntimeHandle) -> RuntimeHandle:
        client = self._client()
        container = self._container(client, handle)
        api = client.api
        if container.status != 'running':
            response = api._post(api._url('/containers/{0}/start', container.id), params={'checkpoint': 'lg-idle'})
            api._raise_for_status(response)
        try:
            response = api._delete(api._url('/containers/{0}/checkpoints/lg-idle', container.id))
            if response.status_code not in (204, 404):
                api._raise_for_status(response)
        except Exception:
            logger.warning('Could not prune checkpoint for %s', handle.sandbox_id, exc_info=True)
        return handle

    def stop(self, handle: RuntimeHandle) -> None:
        self._disconnect(handle)
        client = self._client()
        try:
            container = self._container(client, handle)
            if container.status == "running":
                container.stop(timeout=10)
        except DockerRuntimeUnavailable:
            raise
        except DockerRuntimeError:
            # Already gone / never existed — stop is best-effort idempotent.
            return
        finally:
            self._close(client)

    def delete(self, handle: RuntimeHandle) -> None:
        self._disconnect(handle)
        if handle.runtime_instance_id:
            with self._usage_lock:
                self._usage_cache.pop(handle.runtime_instance_id, None)
        client = self._client()
        try:
            try:
                container = self._container(client, handle)
                container.remove(force=True, v=True)
            except DockerRuntimeUnavailable:
                raise
            except DockerRuntimeError:
                # Container already gone; nothing to remove.
                pass
            except Exception as exc:
                from docker.errors import NotFound
                if not isinstance(exc, NotFound):
                    raise
            # Remove the sandbox volume by managed label lookup (container id
            # may be stale after a recreate).
            labels = {
                "com.learngraph.managed": "true",
                "com.learngraph.deployment_id": self.deployment_id,
                "com.learngraph.sandbox_id": handle.sandbox_id,
            }
            for volume in client.volumes.list(filters={"label": _label_filter(labels)}):
                try:
                    volume.remove(force=True)
                except Exception:  # noqa: BLE001
                    logger.warning("failed to remove managed volume for %s", handle.sandbox_id)
            for network in client.networks.list(filters={"label": _label_filter(labels)}):
                # The egress proxy stays attached to every per-sandbox network.
                # After ``container.remove(force=True)`` the sandbox endpoint is
                # cleaned asynchronously, so disconnecting it can transiently
                # 404 and network removal can fail while the endpoint lingers.
                # Retry with a short backoff until the network is actually gone.
                removed = False
                last_error: Exception | None = None
                for attempt in range(6):
                    try:
                        # ``networks.list()`` attrs omit the Containers map, so
                        # ``network.containers`` is empty there. Re-fetch the
                        # network fresh to enumerate real endpoints (the egress
                        # proxy stays attached until disconnected).
                        fresh = client.api.inspect_network(network.id)
                        for container_id in (fresh.get("Containers") or {}):
                            try:
                                network.disconnect(container_id)
                            except Exception:  # noqa: BLE001 - endpoint already gone
                                pass
                        network.remove()
                        removed = True
                        break
                    except Exception as exc:  # noqa: BLE001
                        last_error = exc
                        if attempt == 5:
                            break
                        time.sleep(0.5)
                if not removed:
                    logger.warning(
                        "failed to remove managed network %s for %s: %s",
                        network.name,
                        handle.sandbox_id,
                        last_error,
                    )
        finally:
            self._close(client)

    # --- exec --------------------------------------------------------------

    def _terminate_process_group(
        self,
        client: Any,
        container: Any,
        pid: int | None,
        *,
        grace_seconds: float = 2.0,
    ) -> None:
        """TERM → grace → KILL a process group inside the container.

        Never kills the container: a sibling execution (same user, different
        chat workspace) must keep running when one task times out, is
        truncated, or is cancelled.
        """
        if not pid or pid <= 0:
            return
        for signal in ("TERM", "KILL"):
            try:
                kill_exec = client.api.exec_create(
                    container.id,
                    ["kill", "-" + signal, "--", f"-{pid}"],
                    user=RUNNER_UID,
                    privileged=False,
                    tty=False,
                )
                client.api.exec_start(self._exec_id(kill_exec))
            except Exception:  # noqa: BLE001 - best-effort process termination
                logger.debug(
                    "process-group %s signal %s failed for pid %s",
                    signal,
                    pid,
                    container.id,
                )
            if signal == "TERM":
                time.sleep(max(0.0, grace_seconds))

    def start_exec(self, handle, argv, *, execution_id, cwd, timeout_seconds, output_limit):
        from sandboxd.runtime.supervisor import SUPERVISOR
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", execution_id):
            raise DockerRuntimeError("Invalid execution id")
        client = self._client()
        try:
            spec = {"id": execution_id, "argv": list(argv), "cwd": cwd,
                    "timeout": timeout_seconds, "limit": output_limit}
            runner = self._runner(handle) or self._connect_runner(self._ensure_running(client, handle))
            if runner:
                try:
                    runner.call('start', spec=spec)
                    return
                except OSError:
                    # Replay with the same execution id. The supervisor owns the exclusive launch guard.
                    self._disconnect(handle)
            container = self._ensure_running(client, handle)
            # Detaching the watchdog from this daemon is the restart boundary.
            container.exec_run(["python", "-c", SUPERVISOR, json.dumps(spec)],
                               user=RUNNER_UID, detach=True,
                               environment={"HOME":"/tmp", "XDG_CONFIG_HOME":"/tmp/.config", "XDG_CACHE_HOME":"/tmp/.cache"})
        finally:
            self._close(client)

    def execution_result(self, handle, execution_id):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", execution_id):
            raise DockerRuntimeError("Invalid execution id")
        runner = self._runner(handle)
        if runner:
            try:
                return runner.call('read', id=execution_id)
            except OSError:
                self._disconnect(handle)
        client = self._client()
        try:
            container = self._container(client, handle)
            out = container.exec_run(['cat','/tmp/learngraph-exec-' + execution_id + '/result.json'],user=RUNNER_UID)
            if out.exit_code != 0:
                return None
            if not out.output:
                return None
            return json.loads(out.output)
        finally:
            self._close(client)

    def _run_exec(self, client, container, argv, *, workdir, timeout_seconds, output_limit, execution_id=None):
        ephemeral = execution_id is None
        execution_id = execution_id or ("ex_" + uuid.uuid4().hex)
        handle = RuntimeHandle(container.labels.get('com.learngraph.sandbox_id', ''), container.id)
        self.start_exec(handle, argv, execution_id=execution_id, cwd=workdir,
                        timeout_seconds=timeout_seconds, output_limit=output_limit)
        deadline = time.monotonic() + timeout_seconds + 10
        while time.monotonic() < deadline:
            result = self.execution_result(handle, execution_id)
            if result and result["status"] not in {'running','launching'}:
                if ephemeral:
                    self.forget_exec(handle,execution_id,retain_replay_guard=False)
                return RuntimeExecResult(result["exit_code"], result["stdout"].encode(),
                    result["stderr"].encode(), result["timed_out"], result["truncated"], result["latency_ms"])
            self.wait_execution(handle, execution_id, .1)
        raise DockerRuntimeError("Execution supervisor did not report completion")

    def forget_exec(self, handle, execution_id, *, retain_replay_guard=True):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}",execution_id):
            raise DockerRuntimeError('Invalid execution id')
        runner = self._runner(handle)
        if runner:
            runner.forget(execution_id)
            try:
                runner.call('forget', id=execution_id, retain=retain_replay_guard)
                return
            except OSError:
                self._disconnect(handle)
        client = self._client()
        try:
            container = self._container(client,handle)
            result = container.exec_run(['python','-c',
                "import shutil,sqlite3,sys;from pathlib import Path;"
                "db=sqlite3.connect('/tmp/learngraph-completed.sqlite3',timeout=5);"
                "db.execute('CREATE TABLE IF NOT EXISTS completed (execution_id TEXT PRIMARY KEY)');"
                "db.execute('INSERT OR IGNORE INTO completed VALUES (?)',(sys.argv[1],));"
                "db.execute('DELETE FROM completed WHERE rowid NOT IN (SELECT rowid FROM completed ORDER BY rowid DESC LIMIT 1000)');"
                "db.commit();"
                "shutil.rmtree('/tmp/learngraph-exec-'+sys.argv[1],ignore_errors=True);"
                "Path('/tmp/learngraph-cancel-'+sys.argv[1]).unlink(missing_ok=True);"
                "db.execute('DELETE FROM completed WHERE execution_id=?',(sys.argv[1],)) if sys.argv[2]=='0' else None;"
                "db.commit();db.close()",
                execution_id,'1' if retain_replay_guard else '0'],user=RUNNER_UID)
            if result.exit_code != 0:
                raise DockerRuntimeError('Execution result cleanup did not complete')
        finally:
            self._close(client)

    @staticmethod
    def _sock_read(sock, size: int) -> bytes:
        """Read up to ``size`` bytes from a docker exec stream socket.

        docker-py >=7.2 returns ``socket.SocketIO`` (file-like; ``read`` only)
        from ``exec_start(socket=True)``, while older versions return a raw
        socket (``recv`` only). Normalize both so output streaming is
        version-independent.
        """
        if hasattr(sock, "recv"):
            return sock.recv(size)
        return sock.read(size)

    @staticmethod
    def _read_frame(socket) -> tuple[int, bytes] | None:
        header = bytearray()
        while len(header) < 8:
            try:
                chunk = DockerRuntimeBackend._sock_read(socket, 8 - len(header))
            except Exception:  # noqa: BLE001
                return None
            if not chunk:
                return None
            header.extend(chunk)
        stream_type = header[0]
        length = struct.unpack(">I", header[4:8])[0]
        if length == 0:
            return None
        payload = bytearray()
        while len(payload) < length:
            try:
                chunk = DockerRuntimeBackend._sock_read(socket, length - len(payload))
            except Exception:  # noqa: BLE001
                return None
            if not chunk:
                return None
            payload.extend(chunk)
        return stream_type, bytes(payload)

    @staticmethod
    def _exec_id(created: Any) -> str:
        """Normalize ``exec_create`` return values across docker-py versions.

        docker-py >=7.2 returns ``{"Id": "..."}`` (dict) while older versions
        return a plain string; ``exec_start``/``exec_inspect`` must receive the
        actual id or they silently no-op (empty stream, Running stuck True,
        exit code always 0).
        """
        if isinstance(created, dict):
            value = created.get("Id") or created.get("id")
            if value:
                return str(value)
        return str(created)

    def _wait_for_exec_exit(
        self, client: Any, exec_id: str, timeout: float = 15.0
    ) -> int | None:
        """Poll ``exec_inspect`` until the exec finishes, then return its real
        exit code.

        docker-py's ``exec_start(socket=True)`` stream can EOF before the
        process exits (empty SocketIO reads), so an ``exec_inspect`` right
        after streaming may observe a still-running exec whose ``ExitCode`` is
        ``0`` regardless of the real outcome. Polling ``Running`` avoids
        misreporting every failed exec as a successful exit-0.
        """
        deadline = time.monotonic() + max(0.1, timeout)
        last_code: int | None = None
        while time.monotonic() < deadline:
            try:
                inspect = client.api.exec_inspect(exec_id)
            except Exception:  # noqa: BLE001
                return None
            running = bool(inspect.get("Running", True))
            last_code = inspect.get("ExitCode")
            if not running:
                return last_code
            time.sleep(0.1)
        return last_code

    def _ensure_running(self, client: Any, handle: RuntimeHandle):
        container = self._container(client, handle)
        if container.status != "running":
            # Only the controller's budgeted resume path may start stopped containers.
            raise DockerRuntimeUnavailable('Sandbox stopped during the operation')
        return container

    def exec_fixed(
        self,
        handle: RuntimeHandle,
        argv: tuple[str, ...],
        *,
        execution_id: str,
        timeout_seconds: int,
        output_limit: int,
    ) -> RuntimeExecResult:
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            return self._run_exec(
                client,
                container,
                argv,
                workdir=WORKSPACE_MOUNT,
                timeout_seconds=timeout_seconds,
                output_limit=output_limit,
                execution_id=execution_id,
            )
        finally:
            self._close(client)

    def exec_agent(
        self,
        handle: RuntimeHandle,
        argv: tuple[str, ...],
        *,
        execution_id: str,
        cwd: str,
        timeout_seconds: int,
        output_limit: int,
    ) -> RuntimeExecResult:
        safe_cwd = validate_relative_path(cwd or ".", allow_dot=True)
        workdir = WORKSPACE_MOUNT if safe_cwd.value == "." else f"{WORKSPACE_MOUNT}/{safe_cwd.value}"
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            return self._run_exec(
                client,
                container,
                argv,
                workdir=workdir,
                timeout_seconds=timeout_seconds,
                output_limit=output_limit,
                execution_id=execution_id,
            )
        finally:
            self._close(client)

    # --- kernels (persistent in-container REPL) ----------------------------

    @staticmethod
    def _kernel_dir(workspace_relative: str) -> str:
        safe = validate_relative_path(workspace_relative or ".", allow_dot=True).value
        base = "" if safe == "." else f"{safe}/"
        return f"{base}.learngraph"

    def start_kernel(
        self, handle: RuntimeHandle, workspace_relative: str, interpreter: str
    ) -> str:
        from sandboxd.kernel import KERNEL_CLIENT_SOURCE, KERNEL_SERVER_SOURCE

        if interpreter != "python":
            raise DockerRuntimeError(f"unsupported kernel interpreter: {interpreter}")
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            kernel_id = f"k_{uuid.uuid4().hex[:16]}"
            kernel_dir = self._kernel_dir(workspace_relative)
            port_file = f"{WORKSPACE_MOUNT}/{kernel_dir}/kernel_{kernel_id}.port"
            server_script = f"{WORKSPACE_MOUNT}/{kernel_dir}/kernel_server.py"
            self.write_file(handle, f"{kernel_dir}/kernel_server.py", KERNEL_SERVER_SOURCE.encode("utf-8"), mode=0o644)
            self.write_file(handle, f"{kernel_dir}/kernel_client.py", KERNEL_CLIENT_SOURCE.encode("utf-8"), mode=0o644)
            exec_id = self._exec_id(
                client.api.exec_create(
                    container.id,
                    ["python", server_script, kernel_id, port_file, workspace_relative or "."],
                    user=RUNNER_UID,
                    workdir=WORKSPACE_MOUNT,
                    environment={"HOME": "/tmp", "XDG_CONFIG_HOME": "/tmp/.config", "XDG_CACHE_HOME": "/tmp/.cache"},
                    privileged=False,
                    tty=False,
                )
            )
            client.api.exec_start(exec_id, detach=True)
            # Wait for the port file (bounded poll); the server writes it after
            # binding the listener.
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                try:
                    data = self.read_file(handle, f"{kernel_dir}/kernel_{kernel_id}.port", 1024)
                    json.loads(data.decode("utf-8"))
                    return kernel_id
                except (DockerRuntimeError, DockerRuntimeUnavailable, json.JSONDecodeError, UnicodeDecodeError, OSError):
                    time.sleep(0.3)
            raise DockerRuntimeError("kernel server did not start within the deadline")
        finally:
            self._close(client)

    def exec_kernel_cell(
        self,
        handle: RuntimeHandle,
        kernel_id: str,
        workspace_relative: str,
        code: str,
        *,
        timeout_seconds: int,
        output_limit: int,
    ) -> RuntimeExecResult:
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            kernel_dir = self._kernel_dir(workspace_relative)
            port_file = f"{WORKSPACE_MOUNT}/{kernel_dir}/kernel_{kernel_id}.port"
            cell_file = f"{kernel_dir}/cell_{kernel_id}_{uuid.uuid4().hex[:8]}.py"
            client_script = f"{WORKSPACE_MOUNT}/{kernel_dir}/kernel_client.py"
            self.write_file(handle, cell_file, code.encode("utf-8"), mode=0o644)
            argv = ("python", client_script, port_file, f"{WORKSPACE_MOUNT}/{cell_file}", f"cell_{uuid.uuid4().hex[:8]}")
            try:
                return self._run_exec(
                    client,
                    container,
                    argv,
                    workdir=WORKSPACE_MOUNT,
                    timeout_seconds=timeout_seconds,
                    output_limit=output_limit,
                )
            finally:
                try:
                    container.exec_run(["rm", "-f", "--", f"{WORKSPACE_MOUNT}/{cell_file}"], user=RUNNER_UID)
                except Exception:  # noqa: BLE001
                    pass
        finally:
            self._close(client)

    def stop_kernel(
        self, handle: RuntimeHandle, kernel_id: str, workspace_relative: str
    ) -> None:
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            kernel_dir = self._kernel_dir(workspace_relative)
            port_file = f"{WORKSPACE_MOUNT}/{kernel_dir}/kernel_{kernel_id}.port"
            kill_script = (
                "import json,os,signal;"
                f"d=json.load(open({port_file!r}));"
                "os.kill(d['pid'],signal.SIGTERM)"
            )
            try:
                self._run_exec(
                    client,
                    container,
                    ("python", "-c", kill_script),
                    workdir=WORKSPACE_MOUNT,
                    timeout_seconds=30,
                    output_limit=64 * 1024,
                )
            except Exception:  # noqa: BLE001 - best-effort kernel teardown
                pass
            try:
                self.delete_file(handle, f"{kernel_dir}/kernel_{kernel_id}.port")
            except Exception:  # noqa: BLE001 - watchdog cleanup is best-effort
                pass
        finally:
            self._close(client)

    def cancel_exec(self, handle: RuntimeHandle, execution_id: str) -> bool:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", execution_id):
            raise DockerRuntimeError("Invalid execution id")
        runner = self._runner(handle)
        if runner:
            try:
                return runner.call('cancel', id=execution_id)
            except OSError:
                self._disconnect(handle)
        client = self._client()
        try:
            container = self._container(client, handle)
            out = container.exec_run(["python", "-c",
                "from pathlib import Path; import sys; Path('/tmp/learngraph-cancel-'+sys.argv[1]).touch()",
                execution_id], user=RUNNER_UID)
            return out.exit_code == 0
        finally:
            self._close(client)

    # --- files -------------------------------------------------------------

    def ensure_directories(self, handle, prefix):
        safe=validate_relative_path(prefix or '.', allow_dot=True).value
        root=WORKSPACE_MOUNT if safe=='.' else WORKSPACE_MOUNT+'/'+safe
        client=self._client()
        try:
            runner = self._runner(handle) or self._connect_runner(self._ensure_running(client, handle))
            if runner:
                try:
                    runner.call('dirs', root=root)
                    return
                except OSError:
                    self._disconnect(handle)
            container = self._ensure_running(client, handle)
            result=container.exec_run(['mkdir','-p','--',*(root+'/'+name for name in ('inputs','work','outputs'))],user=RUNNER_UID)
            if result.exit_code != 0:
                raise DockerRuntimeError('Cannot initialize workspace directories')
        finally:
            self._close(client)

    def write_file(self, handle: RuntimeHandle, path: str, data: bytes | StagedFile, *, mode: int = 0o644) -> None:
        safe = validate_relative_path(path)
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            limits = self._limits_from_container(container)
            incoming = len(data)
            now = time.monotonic()
            usage: dict[str, int] | None = None
            with self._usage_lock:
                entry = self._usage_cache.get(container.id)
                if entry is not None and (now - entry[0]) <= 5.0:
                    cached = entry[1]
                    if (
                        cached["bytes"] + incoming <= int(limits["disk_bytes"] * 0.9)
                        and cached["files"] + 1 <= int(MAX_WORKSPACE_FILES * 0.9)
                    ):
                        usage = dict(cached)
            if usage is None:
                usage = self._workspace_usage_locked(client, container)
            if usage["bytes"] + incoming > limits["disk_bytes"]:
                with self._usage_lock:
                    self._usage_cache.pop(container.id, None)
                raise DockerWorkspaceQuotaExceeded("workspace byte quota exceeded")
            if usage["files"] + 1 > MAX_WORKSPACE_FILES:
                with self._usage_lock:
                    self._usage_cache.pop(container.id, None)
                raise DockerWorkspaceQuotaExceeded("workspace file count quota exceeded")
            try:
                with tempfile.SpooledTemporaryFile(max_size=FILE_MEMORY_LIMIT) as tar_stream:
                    _tar_file_with_dirs(tar_stream, safe.value, data, mode=mode)
                    container.put_archive(WORKSPACE_MOUNT, tar_stream)
            except Exception as exc:
                with self._usage_lock:
                    self._usage_cache.pop(container.id, None)
                raise DockerRuntimeError(f"failed to write workspace file: {type(exc).__name__}") from exc
            with self._usage_lock:
                self._usage_cache[container.id] = (
                    now,
                    {
                        "bytes": usage["bytes"] + incoming,
                        "files": usage["files"] + 1,
                        "dirs": usage.get("dirs", 0),
                    },
                )
        finally:
            self._close(client)

    def delete_file(self, handle: RuntimeHandle, path: str) -> None:
        safe = validate_relative_path(path)
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            result = container.exec_run(
                ["rm", "-f", "--", f"{WORKSPACE_MOUNT}/{safe.value}"],
                user=RUNNER_UID,
            )
            if result.exit_code not in (0, 1):
                raise DockerRuntimeError("failed to delete workspace file")
            with self._usage_lock:
                self._usage_cache.pop(container.id, None)
        finally:
            self._close(client)

    def read_file(self, handle: RuntimeHandle, path: str, limit_bytes: int) -> bytes:
        output = io.BytesIO()
        self.read_file_into(handle, path, limit_bytes, output)
        return output.getvalue()

    def read_file_into(self, handle: RuntimeHandle, path: str, limit_bytes: int, output: BinaryIO) -> None:
        safe = validate_relative_path(path)
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            try:
                stream, _ = container.get_archive(f"{WORKSPACE_MOUNT}/{safe.value}")
            except Exception as exc:
                raise DockerRuntimeError(f"failed to read workspace file: {type(exc).__name__}") from exc
            written = 0
            with tarfile.open(fileobj=_StreamReader(stream), mode="r|") as tar:
                for member in tar:
                    if not member.isfile():
                        continue
                    # extractfile once per member: a streaming tar cannot seek
                    # backwards, so re-extracting the same member raises
                    # tarfile.StreamError.
                    fileobj = tar.extractfile(member)
                    if fileobj is None:
                        continue
                    while True:
                        chunk = fileobj.read(64 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > limit_bytes:
                            raise DockerRuntimeError("workspace file exceeds the read limit")
                        output.write(chunk)
        finally:
            self._close(client)

    def list_files(
        self, handle: RuntimeHandle, prefix: str, limit: int, cursor: str | None
    ) -> tuple[list[RuntimeFileEntry], str | None]:
        safe_prefix = validate_relative_path(prefix, allow_dot=True).value
        if safe_prefix == ".":
            safe_prefix = ""
        offset = 0
        if cursor:
            try:
                offset = max(0, int(cursor))
            except ValueError:
                raise DockerRuntimeError("invalid list cursor")
        script = (
            "import json, os, sys; "
            "root='/workspace'; prefix=sys.argv[1]; limit=int(sys.argv[2]); offset=int(sys.argv[3]); "
            "walk=[os.path.join(dp, n) for dp, dns, fns in os.walk(root) for n in sorted(dns + fns)]; "
            "items=[(os.path.relpath(p, root).replace(os.sep, '/'), os.path.getsize(p)) "
            "for p in walk if os.path.isfile(p) "
            "and (not prefix or os.path.relpath(p, root).replace(os.sep, '/').startswith(prefix))]; "
            "selected=items[offset:offset + limit]; "
            "next_cursor='' if offset + len(selected) >= len(items) else str(offset + len(selected)); "
            "print(json.dumps({'entries': [[rel, sz] for rel, sz in selected], "
            "'next': next_cursor}))"
        )
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            result = self._run_exec(
                client,
                container,
                ("python", "-c", script, safe_prefix, str(limit), str(offset)),
                workdir=WORKSPACE_MOUNT,
                timeout_seconds=60,
                output_limit=1024 * 1024,
            )
            if result.exit_code != 0 or result.timed_out or result.truncated:
                raise DockerRuntimeError("failed to list workspace files")
            try:
                payload = json.loads(result.stdout.decode("utf-8", errors="replace"))
            except json.JSONDecodeError as exc:
                raise DockerRuntimeError("workspace listing returned invalid JSON") from exc
            entries = [
                RuntimeFileEntry(path=str(item[0]), size_bytes=int(item[1]))
                for item in payload.get("entries", [])
                if isinstance(item, list) and len(item) == 2
            ]
            return entries, str(payload.get("next") or "")
        finally:
            self._close(client)

    def workspace_usage(self, handle: RuntimeHandle) -> dict[str, int]:
        client = self._client()
        try:
            container = self._ensure_running(client, handle)
            return self._workspace_usage_locked(client, container)
        finally:
            self._close(client)

    def _workspace_usage_locked(self, client: Any, container: Any) -> dict[str, int]:
        result = self._run_exec(
            client,
            container,
            ("python", "-c", _WALK_USAGE_SCRIPT),
            workdir=WORKSPACE_MOUNT,
            timeout_seconds=60,
            output_limit=1024 * 1024,
        )
        if result.exit_code != 0 or result.timed_out or result.truncated:
            raise DockerRuntimeError("failed to compute workspace usage")
        try:
            payload = json.loads(result.stdout.decode("utf-8", errors="replace"))
        except json.JSONDecodeError as exc:
            raise DockerRuntimeError("workspace usage returned invalid JSON") from exc
        return {
            "bytes": int(payload.get("bytes") or 0),
            "files": int(payload.get("files") or 0),
            "dirs": int(payload.get("dirs") or 0),
        }

    @staticmethod
    def _limits_from_container(container: Any) -> dict[str, int]:
        raw = container.labels.get("com.learngraph.workspace_limit_bytes") or "0"
        try:
            disk_bytes = int(raw)
        except (ValueError, TypeError):
            disk_bytes = 0
        return {"disk_bytes": disk_bytes}


def _label_filter(labels: dict[str, str]) -> list[str]:
    return [f"{key}={value}" for key, value in labels.items()]


class _StreamReader(io.RawIOBase):
    """Adapter exposing a Docker archive stream as a readable binary stream."""

    def __init__(self, stream) -> None:
        self._stream = stream
        self._buffer = b""

    def readable(self) -> bool:
        return True

    def read(self, size: int = -1) -> bytes:
        if self._buffer:
            chunk, self._buffer = self._buffer[:size], self._buffer[size:]
            return chunk
        try:
            chunk = next(self._stream)
        except StopIteration:
            return b""
        if size is not None and size >= 0 and len(chunk) > size:
            self._buffer = chunk[size:]
            return chunk[:size]
        return chunk


def _tar_file_with_dirs(stream: BinaryIO, relative_path: str, data: bytes | StagedFile, *, mode: int) -> None:
    """Build a strict tar archive: the target file plus every parent directory.

    uid/gid are pinned to the runner user (65532) for every member so the
    Docker daemon's ``put_archive`` extraction chowns both files and the
    directories it creates to the exec user. Without explicit DIRECTORY
    members the daemon creates missing parent dirs as root, and the hardened
    runner (UID 65532) then gets PermissionError when a script writes a new
    file inside them (python-pptx / openpyxl / zipfile ...).
    """
    parts = [p for p in relative_path.replace("\\", "/").split("/") if p]
    now = int(time.time())
    with tarfile.open(fileobj=stream, mode="w") as tar:
        for depth in range(1, len(parts)):
            dir_info = tarfile.TarInfo(name="/".join(parts[:depth]))
            dir_info.type = tarfile.DIRTYPE
            dir_info.mode = 0o750
            dir_info.uid = 65532
            dir_info.gid = 65532
            dir_info.uname = "learngraph"
            dir_info.gname = "learngraph"
            dir_info.mtime = now
            tar.addfile(dir_info)
        info = tarfile.TarInfo(name="/".join(parts))
        info.size = len(data)
        info.mode = mode
        info.uid = 65532
        info.gid = 65532
        info.uname = "learngraph"
        info.gname = "learngraph"
        info.mtime = now
        info.type = tarfile.REGTYPE
        tar.addfile(info, data.stream if isinstance(data, StagedFile) else io.BytesIO(data))
    stream.seek(0)
