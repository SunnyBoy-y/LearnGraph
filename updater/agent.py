"""Run on the Docker host, outside the application container: python -m updater.

Only published stable releases from the operator-configured repository can be
installed. Compose configuration and secrets never travel through the HTTP API.
"""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import hmac
import json
import os
from pathlib import Path, PureWindowsPath
import re
import secrets
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

SERVICES = ("app", "preview", "egress-proxy")
TERMINAL = {"succeeded", "failed", "rolled_back", "rollback_failed"}
VERSION = re.compile(r"^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$")
COMPAT_LABEL = "io.learngraph.update-compatibility"
DATABASE_LABEL = "io.learngraph.primary-database"
DATABASE_CAPABILITY = "sqlite-postgresql-v1"
LAYOUT_LABEL = "io.learngraph.sqlite-layout"
SQLITE_LAYOUT = "shards-v1"
TOPOLOGY_LABEL = "io.learngraph.app-topology"
COMBINED_TOPOLOGY = "combined-preview-v1"
OFFICIAL_REPOSITORY = "SunnyBoy-y/LearnGraph"
OFFICIAL_IMAGE = "ghcr.io/sunnyboy-y/learngraph"
OCI_COMPOSE_FILE = "/opt/learngraph/deployment/docker-compose.oci.yml"
IMAGE_PREFLIGHT = '''import sys
from app.core.version import application_version
from app.core.config import Settings
expected = sys.argv[1]
if application_version() != expected or Settings(_env_file=None).app_version != expected:
    raise RuntimeError('Image release identity does not match its packaged VERSION')
'''


def version(value: str) -> tuple[int, ...]:
    match = VERSION.fullmatch(value)
    if not match:
        raise ValueError("仅支持正式 Release 版本号，例如 v0.5 或 v1.2.3")
    return tuple(int(part) if part is not None else 0 for part in match.groups())


def now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def atomic_json(path: Path, value: object) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False, indent=2)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


class UpdateError(Exception):
    def __init__(self, message: str, status: int = 409):
        super().__init__(message)
        self.status = status


# Older SQLite images cannot import newer maintenance modules. These checks
# must also stay active when the container sets PYTHONOPTIMIZE.
LEGACY_SQLITE_GUARD = '''import os,json,sqlite3
from pathlib import Path
root=Path(os.environ.get('LEARNGRAPH_DATABASE_MIGRATION_STATE_DIR') or '/data/database-migration')
if (root/'active.json').exists():
    raise RuntimeError('PostgreSQL activation forbids the legacy SQLite updater')
job=json.loads((root/'job.json').read_text()) if (root/'job.json').exists() else {}
if job and job.get('state') not in ('CANCELLED','COMPLETED','FAILED'):
    raise RuntimeError('Database migration is in progress')
url=os.environ.get('LEARNGRAPH_DATABASE_URL','sqlite:////data/learngraph.db')
if not url.startswith('sqlite:///'):
    raise RuntimeError('Only SQLite is supported')
src=sqlite3.connect(Path(url[10:]).resolve().as_uri()+'?mode=ro',uri=True)
try:
    fenced=src.execute("SELECT 1 FROM sqlite_master WHERE name='_lg_database_fence'").fetchone()
    if src.execute("SELECT 1 FROM sqlite_master WHERE name='_lg_layout'").fetchone():
        raise RuntimeError('Sharded SQLite requires the layout-aware maintenance tool')
    row=src.execute('SELECT sealed FROM _lg_database_fence WHERE singleton=1').fetchone() if fenced else None
    if job.get('state') == 'FAILED':
        if fenced and not row or src.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name GLOB '_lg_capture_*'").fetchone():
            raise RuntimeError('SQLite capture is still active')
    if row and row[0]:
        raise RuntimeError('Sealed SQLite cannot be used as the primary database')
except BaseException:
    src.close()
    raise
'''


class Agent:
    def __init__(self, root: Path, repository: str, image: str,
                 compose_files: list[str] | None = None, timeout: int = 180, backup_timeout: int = 900):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
            raise ValueError("Invalid GitHub repository")
        if not re.fullmatch(r"(?:[a-z0-9][a-z0-9.-]*:[0-9]+/)?[a-z0-9][a-z0-9./_-]*", image):
            raise ValueError("Image must be a registry/repository without a tag")
        self.root = root.resolve()
        self.host_root: Path | PureWindowsPath | None = None
        self.repository, self.image, self.timeout = repository, image, timeout
        self.backup_timeout = backup_timeout
        self.state_dir = self.root / "data" / "updater"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.state_file = self.state_dir / "state.json"
        self.override = self.root / "docker-compose.update.json"
        self.compose_files = compose_files or ["docker-compose.yml", "docker-compose.updater.yml"]
        self.lock = threading.RLock()
        self.check_lock = threading.Lock()
        self.operation_lock = threading.Lock()
        if self.state_file.exists():
            self.state = json.loads(self.state_file.read_text(encoding="utf-8"))
            self.state.setdefault("service_enabled", True)
        else:
            # Seed the first deployment only. The administrator owns subsequent changes.
            initial = os.environ.get('LEARNGRAPH_UPDATE_SERVICE_ENABLED', '').strip().casefold()
            self.state = {
                "service_enabled": initial not in {"0", "false", "off", "no"},
                "auto_install": False, "releases": [], "checked_at": None,
                "etag": None, "check_error": None, "jobs": [], "failed_versions": [],
            }
        if self.state.get("repository", repository).casefold() != repository.casefold():
            raise ValueError("已有更新器状态属于其他 GitHub 仓库，请先在宿主机完成部署迁移")
        self.state["repository"] = repository
        token_file = self.state_dir / "token"
        if not token_file.exists():
            token_file.write_text(secrets.token_urlsafe(48), encoding="ascii")
        # Read-only bind mount into UID 1000 application; the directory contains
        # only this service credential. Private journal/backups are kept apart.
        token_file.chmod(0o644)
        self.token = token_file.read_text(encoding="ascii").strip()
        if len(self.token) < 32:
            raise ValueError("Updater token is too short")
        self.private = self.state_dir / "private"
        self.private.mkdir(exist_ok=True, mode=0o700)
        self.private.chmod(0o700)

    def save(self) -> None:
        with self.lock:
            atomic_json(self.state_file, self.state)

    def configure_sidecar(self) -> None:
        self.override = self.state_dir / "images.json"
        own = json.loads(self.command(["inspect", os.environ["HOSTNAME"]]))[0]
        labels = own["Config"]["Labels"]
        project = labels.get("com.docker.compose.project")
        directory = labels.get("com.docker.compose.project.working_dir", "")
        host = PureWindowsPath(directory) if PureWindowsPath(directory).drive else Path(directory)
        if (not host.is_absolute() or not project or project != os.environ.get("COMPOSE_PROJECT_NAME")
                or labels.get("com.docker.compose.service") != "release-updater"):
            raise UpdateError("无法确认更新器所属的 Compose 项目")
        bundled = Path(OCI_COMPOSE_FILE)
        if self.compose_files == [bundled.as_posix()]:
            # OCI deployments deliberately have no host Compose/VERSION files.
            # The exact published template ships in the immutable updater image,
            # so upgrading and rolling back do not need the OCI registry/cache.
            release = labels.get("org.opencontainers.image.version", "")
            if (not VERSION.fullmatch(release) or not bundled.is_file()
                    or labels.get("io.learngraph.compose.oci") != f"oci://{self.image}:{release}-compose"
                    or any(bundled == Path(m["Destination"])
                           or Path(m["Destination"]) in bundled.parents for m in own["Mounts"])):
                raise UpdateError("OCI 部署配置与更新器镜像不匹配")
            self.host_root = host
            hashes = dict(line.split() for line in self.compose(["config", "--hash", "release-updater"]).splitlines())
            if hashes.get("release-updater") != labels.get("com.docker.compose.config-hash"):
                raise UpdateError("OCI 部署环境与更新器内置配置不同，已拒绝更新")
            self.timeout = max(self.timeout, int(os.environ.get('LEARNGRAPH_CONTAINER_STARTUP_TIMEOUT') or 600))
            return
        mounts = {item["Destination"]: item["Source"] for item in own["Mounts"] if item["Type"] == "bind"}
        for name in self.compose_files:
            source = mounts.get(str(self.root / name))
            expected = host / name
            if source and type(host)(source) == expected:
                continue
            # Docker Desktop may expose the VM path instead of the drive path.
            if isinstance(expected, PureWindowsPath) and re.fullmatch(r"[A-Za-z]:", expected.drive):
                vm_path = Path("/run/desktop/mnt/host", expected.drive[0].lower(), *expected.parts[1:])
                if source == vm_path.as_posix():
                    continue
            raise UpdateError("更新器挂载的 Compose 文件与部署目录不一致")
        self.host_root = host
        self.timeout = max(self.timeout, int(os.environ.get('LEARNGRAPH_CONTAINER_STARTUP_TIMEOUT') or 600))

    def command_environment(self) -> dict[str, str]:
        env = os.environ.copy()
        if not env.get("COMPOSE_PROJECT_NAME"):
            env.pop("COMPOSE_PROJECT_NAME", None)
        if self.host_root:
            # Relative bind sources belong to the daemon host, not the sidecar.
            token = env.get("LEARNGRAPH_HOST_BRIDGE_TOKEN_FILE") or "data/host-bridge/token"
            env["LEARNGRAPH_HOST_BRIDGE_TOKEN_FILE"] = str(self.host_root / token)
            data = env.get("LEARNGRAPH_DATA_DIR", "")
            if data.startswith(("./", "../", ".\\", "..\\")):
                env["LEARNGRAPH_DATA_DIR"] = str(self.host_root / data)
        return env

    def command_failed(self, result) -> None:
        pass  # Production diagnostics must not enter public job records.

    def command(self, args: list[str], timeout: int = 60) -> str:
        environment = self.command_environment()
        version_file = self.root / "VERSION"
        if version_file.exists():
            environment["LEARNGRAPH_APP_VERSION"] = version_file.read_text(encoding="utf-8").strip()
        try:
            result = subprocess.run(["docker", *args], cwd=self.root, timeout=timeout,
                                    capture_output=True, text=True, encoding="utf-8", errors="replace", env=environment,
                                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise UpdateError("Docker 命令不可用或超时，请检查更新器宿主机日志", 503) from exc
        if result.returncode:
            self.command_failed(result)
            if args[:2] == ["manifest", "inspect"] and re.search(r"manifest unknown|no such manifest", result.stderr, re.I):
                raise UpdateError("镜像尚未发布", 404)
            # Docker diagnostics can contain environment values. Do not return
            # stderr to the browser or persist it in a public job record.
            raise UpdateError(f"Docker {args[0]} 执行失败，请在宿主机检查 Docker/镜像权限", 503)
        return result.stdout.strip()

    def compose(self, args: list[str], timeout: int = 60) -> str:
        files = [part for file in self.compose_files for part in ("-f", file)]
        if self.compose_files == [OCI_COMPOSE_FILE]:
            # Absolute image-bundled templates otherwise stamp their parent
            # directory into replacement containers, breaking the next update.
            files += ["--project-directory", str(self.root)]
        if self.override.exists():
            files += ["-f", str(self.override)]
        return self.command(["compose", *files, *args], timeout)

    def services(self) -> tuple[str, ...]:
        # Discover the operator's base topology, never resurrect a service
        # merely because an old image-selection override still mentions it.
        files = [part for file in self.compose_files for part in ("-f", file)]
        declared = set(self.command(["compose", *files, "config", "--services"]).splitlines())
        if not {"app", "egress-proxy"} <= declared:
            raise UpdateError("Compose 必须声明 app 和 egress-proxy")
        return tuple(service for service in SERVICES if service in declared)

    def containers(self) -> dict[str, dict]:
        result = {}
        for service in self.services():
            ids = self.compose(["ps", "--all", "--quiet", service]).splitlines()
            if len(ids) != 1:
                raise UpdateError(f"{service} 必须恰好有一个容器；不支持多副本或尚未启动的栈")
            result[service] = json.loads(self.command(["inspect", ids[0]]))[0]
        projects = {item["Config"].get("Labels", {}).get("com.docker.compose.project") for item in result.values()}
        if len(projects) != 1 or None in projects:
            raise UpdateError("服务不属于同一 Compose 项目")
        return result

    def current(self) -> dict:
        ids = self.compose(["ps", "--all", "--quiet", "app"]).splitlines()
        if len(ids) != 1:
            raise UpdateError("app 必须恰好有一个容器")
        app = json.loads(self.command(["inspect", ids[0]]))[0]
        try:
            self.image_info(app["Image"])
        except UpdateError as exc:
            raise UpdateError("当前运行镜像已不在本地镜像库，无法保证回滚；请重新部署并保留基线镜像") from exc
        labels = app["Config"].get("Labels", {})
        return {"version": labels.get("org.opencontainers.image.version", "unknown"),
                "image": app["Image"], "compatibility": labels.get(COMPAT_LABEL)}

    def snapshot(self) -> dict:
        with self.lock:
            state = json.loads(json.dumps(self.state))
        try:
            current, error = self.current(), None
        except UpdateError as exc:
            current, error = {"version": "unknown", "image": None, "compatibility": None}, str(exc)
        releases = state["releases"]
        latest = releases[0] if releases else None
        try:
            has_update = bool(latest and version(latest["version"]) > version(current["version"]))
        except ValueError:
            has_update = False
        if latest:
            latest['image'] = f"{self.image}:{latest['version']}"
        image_pending = bool(has_update and latest["version"] == state.get("pending_image"))
        service_enabled = bool(state.get("service_enabled", True))
        if image_pending and service_enabled and not state['check_error'] and state.get('source_revision'):
            latest['source_revision'] = state['source_revision']
        result = {"enabled": service_enabled, "service_enabled": service_enabled, "check_only": not service_enabled,
                  "runtime_mode": "docker", "optional_backup": True, "repository": self.repository, "current": current,
                  "latest": latest, "has_update": has_update and not image_pending, "image_pending": image_pending,
                  "auto_install": state["auto_install"],
                  "checked_at": state["checked_at"], "check_error": state["check_error"],
                  "deployment_error": error, "jobs": list(reversed(state["jobs"]))}
        if not service_enabled:
            result["message"] = "Docker 更新服务已关闭，可在「设置 → 关于 → 版本与更新」中重新开启。"
        return result

    def latest_public_release(self) -> dict:
        # Never send API credentials to the public fallback.
        base = f'https://github.com/{self.repository}/releases'
        with urlopen(Request(base + '/latest', headers={'User-Agent': 'LearnGraph-Updater'}), timeout=8) as response:
            url = response.geturl()
            tag = url.removeprefix(base + '/tag/')
            if url != base + '/tag/' + tag or not VERSION.fullmatch(tag):
                raise ValueError('Invalid stable tag')
            return {'version': tag, 'url': url, 'notes': '', 'published_at': None}

    def release_revision(self, tag: str) -> str | None:
        # Only the default public channel supports a manual source build. Resolve
        # the tag server-side so the confirmation identifies immutable content.
        if (self.repository != OFFICIAL_REPOSITORY or self.image != OFFICIAL_IMAGE
                or not VERSION.fullmatch(tag)):
            return None
        request = Request(f'https://api.github.com/repos/{self.repository}/commits/refs/tags/{tag}',
                          headers={'Accept': 'application/vnd.github.sha', 'User-Agent': 'LearnGraph-Updater'})
        try:
            with urlopen(request, timeout=6) as response:
                revision = response.read(64).decode('ascii').strip()
            return revision if re.fullmatch('[0-9a-f]{40}', revision) else None
        except (OSError, ValueError):
            return None

    def check(self) -> None:
        # One conditional request at a time, including manual checks.
        with self.check_lock:
            headers = {"Accept": "application/vnd.github+json", "User-Agent": "LearnGraph-Updater",
                       "X-GitHub-Api-Version": "2022-11-28"}
            releases = self.state['releases']
            etag = self.state.get('etag')
            if etag:
                headers["If-None-Match"] = etag
            if os.environ.get("LEARNGRAPH_UPDATE_GITHUB_TOKEN"):
                headers["Authorization"] = "Bearer " + os.environ["LEARNGRAPH_UPDATE_GITHUB_TOKEN"]
            try:
                request = Request(f"https://api.github.com/repos/{self.repository}/releases?per_page=100", headers=headers)
                with urlopen(request, timeout=12) as response:
                    raw = response.read(8 * 1024 * 1024 + 1)
                    if len(raw) > 8 * 1024 * 1024:
                        raise ValueError('Release response too large')
                    payload = json.loads(raw)
                    if not isinstance(payload, list):
                        raise ValueError('Invalid release feed')
                    releases = []
                    for release in payload:
                        tag = release.get("tag_name", "")
                        if release.get("draft") or release.get("prerelease") or not VERSION.fullmatch(tag):
                            continue
                        releases.append({"version": tag, "notes": (release.get("body") or "")[:20000],
                                         "url": f"https://github.com/{self.repository}/releases/tag/{tag}",
                                         "published_at": release.get("published_at")})
                    releases.sort(key=lambda item: version(item["version"]), reverse=True)
                    etag = response.headers.get("ETag")
            except HTTPError as exc:
                if exc.code != 304:
                    try:
                        if exc.code not in (403, 429) or 'Authorization' in headers:
                            raise
                        latest = self.latest_public_release()
                    except (OSError, ValueError, AttributeError, TypeError):
                        with self.lock:
                            self.state.update(check_error=f"GitHub Release 检查失败（HTTP {exc.code}）", checked_at=now())
                            self.save()
                        return
                    releases, etag = [latest], None
            except (URLError, OSError, ValueError, TypeError, AttributeError):
                with self.lock:
                    self.state.update(check_error="GitHub Release 检查失败，请检查网络", checked_at=now())
                    self.save()
                return
            pending = None
            if releases:
                tag = releases[0]["version"]
                try:
                    probe = version(tag) > version(self.current()["version"])
                except (UpdateError, ValueError):
                    # The sidecar may start before the application on a fresh stack.
                    probe = True
                try:
                    if probe:
                        self.command(["manifest", "inspect", f"{self.image}:{tag}"], 12)
                except UpdateError as exc:
                    # Only a definitive missing tag should suppress installation.
                    # Registry timeouts may still allow a pull via the daemon.
                    if exc.status == 404:
                        pending = tag
            revision = self.release_revision(pending) if pending else None
            with self.lock:
                # Never expose the new tag with the previous release's readiness.
                self.state.update(releases=releases, etag=etag, check_error=None, checked_at=now(),
                                  pending_image=pending, source_revision=revision)
                self.save()

    def active(self) -> bool:
        return self.operation_lock.locked() or any(
            job["status"] not in TERMINAL or job["status"] == "rollback_failed"
            or job.get("maintenance_reserved", False) for job in self.state["jobs"]
        )

    def set_policy(self, enabled: bool | None = None, *, auto_install: bool | None = None,
                   service_enabled: bool | None = None) -> dict:
        if enabled is not None and auto_install is None:
            auto_install = enabled
        with self.lock:
            if auto_install is not None:
                self.state["auto_install"] = auto_install
            if service_enabled is not None:
                self.state["service_enabled"] = service_enabled
            self.save()
            return {
                "auto_install": self.state["auto_install"],
                "service_enabled": self.state.get("service_enabled", True),
            }

    def submit(self, target: str | None = None, rollback_id: str | None = None,
               request_id: str | None = None, *, backup_before_update: bool = False,
               source_revision: str | None = None) -> dict:
        if type(backup_before_update) is not bool:
            raise UpdateError("Invalid backup_before_update", 422)
        with self.lock:
            if request_id:
                existing = next((j for j in self.state["jobs"] if j.get("request_id") == request_id), None)
                if existing:
                    return json.loads(json.dumps(existing))
            if not self.state.get("service_enabled", True):
                raise UpdateError("Docker 更新服务已关闭，请在「设置 → 关于 → 版本与更新」中开启", 503)
            if self.active():
                raise UpdateError("已有更新任务正在运行")
            if source_revision is not None:
                if (rollback_id or not isinstance(source_revision, str) or not re.fullmatch('[0-9a-f]{40}', source_revision)
                        or source_revision != self.state.get('source_revision') or target != self.state.get('pending_image')
                        or not self.state['releases'] or self.state['releases'][0]['version'] != target
                        or self.repository != OFFICIAL_REPOSITORY or self.image != OFFICIAL_IMAGE):
                    raise UpdateError('Release 构建来源已变化，请重新检查更新')
            rollback = None
            if rollback_id:
                rollback = next((j for j in self.state["jobs"] if j["id"] == rollback_id and j["status"] == "succeeded"), None)
                if not rollback:
                    raise UpdateError("找不到可回退的成功部署记录", 404)
                target = rollback["previous_version"]
                # A deliberate downgrade must not be undone by the next poll.
                self.state["auto_install"] = False
            elif target and target == self.state.get("pending_image") and not source_revision:
                raise UpdateError("该版本的 Docker 镜像尚未就绪，请稍后重新检查更新")
            elif self.state.get('check_error'):
                raise UpdateError('请先重新检查 GitHub Release，不能使用过期的版本列表升级')
            elif not any(release["version"] == target for release in self.state["releases"]):
                raise UpdateError("目标必须是已检测到的正式 GitHub Release", 422)
            job = {"id": secrets.token_hex(12), "request_id": request_id, "target_version": target,
                   "kind": "rollback" if rollback else "update", "status": "queued", "created_at": now(),
                   "message": "任务已排队", "rollback_id": rollback_id, "backup_before_update": backup_before_update}
            if source_revision:
                job['source_revision'] = source_revision
            self.state["jobs"].append(job)
            self.save()  # Persist acceptance before the HTTP response / worker.
            threading.Thread(target=self.execute, args=(job["id"],), daemon=True).start()
            return json.loads(json.dumps(job))

    def phase(self, job: dict, status: str, message: str, **fields) -> None:
        with self.lock:
            if status == "applying":
                fields.setdefault("switch_started_at", now())
            job.update(status=status, message=message, updated_at=now(), **fields)
            self.save()

    def write_images(self, images: dict[str, str]) -> None:
        versions = {}
        for image in dict.fromkeys(images.values()):
            release = (self.image_info(image)["Config"].get("Labels") or {}).get("org.opencontainers.image.version")
            if not isinstance(release, str) or not VERSION.fullmatch(release):
                raise UpdateError("目标镜像缺少有效的版本标签，已拒绝切换")
            versions[image] = release
        selection = json.loads(self.override.read_text(encoding="utf-8")) if self.override.exists() else {}
        services = selection.setdefault("services", {})
        for service in set(SERVICES) - set(images):
            services.pop(service, None)
        for service, image in images.items():
            config = services.setdefault(service, {})
            config["image"] = image
            environment = config.get("environment") or {}
            if isinstance(environment, list):
                environment = dict(item.split("=", 1) if "=" in item else (item, None) for item in environment)
            if not isinstance(environment, dict):
                raise UpdateError("镜像选择文件的环境配置格式无效，原配置未修改")
            config["environment"] = environment
            # Follow each immutable image, including rollback; host VERSION
            # and inherited deployment variables may still name an old release.
            environment["LEARNGRAPH_APP_VERSION"] = versions[image]
        atomic_json(self.override, selection)

    def pin(self, images: dict[str, str], job_id: str) -> dict[str, str]:
        pins = {}
        for service, image_id in images.items():
            tag = f"learngraph-retained:{job_id}-{service}"
            self.command(["image", "tag", image_id, tag])
            pins[service] = tag
        return pins

    def image_info(self, image: str) -> dict:
        return json.loads(self.command(["image", "inspect", image]))[0]

    def preflight_images(self, images: dict[str, str]) -> None:
        for image in dict.fromkeys(images.values()):
            release = (self.image_info(image)["Config"].get("Labels") or {}).get("org.opencontainers.image.version")
            if not isinstance(release, str) or not VERSION.fullmatch(release):
                raise UpdateError("目标镜像缺少有效的版本标签")
            try:
                # No production volumes, credentials, Docker socket or network.
                # Catch broken release packages before stopping the old service.
                self.command(["run", "--rm", "--network", "none", "--read-only",
                              "--cap-drop", "ALL", "--entrypoint", "python", image,
                              "-B", "-c", IMAGE_PREFLIGHT, release], 60)
            except UpdateError as exc:
                raise UpdateError("目标镜像未通过版本与启动配置自检，运行中的服务未切换") from exc

    def verify_configuration(self, containers: dict[str, dict]) -> None:
        # A shell-only env override or an omitted hardening file must not
        # silently change volumes, credentials or ports during an update.
        hashes = dict(line.split() for line in self.compose(["config", "--hash", ",".join(containers)]).splitlines())
        for service, container in containers.items():
            labels = container["Config"].get("Labels", {})
            directory = labels.get("com.docker.compose.project.working_dir", "")
            # Compose stamps the caller's directory, which changes after the
            # first sidecar replacement. Both must still pass config-hash.
            from_host = self.host_root and type(self.host_root)(directory) == self.host_root
            if not directory or (not from_host and Path(directory).resolve() != self.root):
                raise UpdateError("Compose 工作目录与运行中的部署不一致，已拒绝更新")
            if hashes.get(service) != labels.get("com.docker.compose.config-hash"):
                raise UpdateError(f"{service} 的 Compose 配置与运行中容器不同；请恢复原文件/环境并先同步部署")
            if container["State"].get("Health", {}).get("Status") != "healthy":
                raise UpdateError(f"{service} 当前不健康，不能作为可回滚基线")

    def compatibility(self, images: dict[str, str]) -> str:
        values = {(self.image_info(image)["Config"].get("Labels") or {}).get(COMPAT_LABEL) for image in images.values()}
        if len(values) != 1 or not next(iter(values)):
            raise UpdateError("镜像缺少一致的数据库兼容标记；请先部署支持更新器的基线版本")
        return next(iter(values))

    def maintenance(self, container: str, operation: str, *args) -> dict:
        output = self.command(["exec", container, "learngraph-entrypoint", "python", "-m", "app.services.database_maintenance", operation, *args], self.backup_timeout)
        try:
            return json.loads(output)
        except (ValueError, TypeError) as exc:
            raise UpdateError("数据库维护工具未返回有效结果", 503) from exc

    def database_status(self, container: dict) -> dict:
        capability = (container["Config"].get("Labels") or {}).get(DATABASE_LABEL)
        if capability == DATABASE_CAPABILITY:
            return self.maintenance(container["Id"], "status")
        # Older SQLite releases remain updatable. Never infer SQLite from the
        # bootstrap environment when a PostgreSQL activation manifest exists.
        self.command(["exec", container["Id"], "python", "-c",
            LEGACY_SQLITE_GUARD + "\nsrc.close()\n"])
        return {"engine": "sqlite", "capability": None}

    def verify_database(self, job: dict) -> None:
        expected = job.get("database", {})
        if expected.get("engine") == "postgresql" or expected.get("identity"):
            current = self.database_status(self.containers()["app"])
            if any(current.get(key) != expected.get(key) for key in ("engine", "activation_id", "identity")):
                raise UpdateError("更新后的主数据库身份发生变化；禁止切换到其他主数据库")

    def release_maintenance(self, job: dict) -> None:
        if job.get("maintenance_reserved"):
            app = self.containers()["app"]
            self.maintenance(app["Id"], "release", "--owner", job["id"])
            job["maintenance_reserved"] = False
            job.pop("maintenance_cleanup_required", None)
            job.pop("recovery_retry_at", None)
            job.pop("recovery_attempts", None)
            self.save()

    def defer_recovery(self, job: dict) -> None:
        attempts = job.get("recovery_attempts", 0) + 1
        job.update(recovery_attempts=attempts,
                   recovery_retry_at=time.time() + min(300, 15 * 2 ** min(attempts - 1, 5)))
        self.save()

    def finish_recovery(self, job: dict) -> None:
        # A failed rollback is still in flight. Keep the maintenance reservation
        # until the original service and its database identity are healthy.
        if job["status"] == "rollback_failed":
            return
        try:
            self.release_maintenance(job)
        except UpdateError:
            self.phase(job, job["status"], job["message"], maintenance_cleanup_required=True)
            self.defer_recovery(job)

    def backup(self, job: dict, container: str) -> None:
        if job.get("database", {}).get("capability") == DATABASE_CAPABILITY:
            import hashlib
            remote = f"/data/.backup-work/learngraph-update-{job['id']}.zip"
            dest = self.private / (job["id"] + ".zip")
            verified = False
            try:
                info = self.maintenance(container, "backup", "--owner", job["id"], "--output", remote)
                self.command(["cp", f"{container}:{remote}", str(dest)], self.backup_timeout)
                dest.chmod(0o600)
                digest = hashlib.sha256()
                with dest.open("rb") as handle:
                    while block := handle.read(1024 * 1024):
                        digest.update(block)
                if digest.hexdigest() != info["sha256"] or dest.stat().st_size != info["bytes"]:
                    raise UpdateError("宿主机数据库备份与容器内校验结果不一致")
                verified = True
                job["backup"] = {"file": dest.name, "bytes": info["bytes"], "sha256": info["sha256"], "engine": info["engine"]}
                self.save()
            finally:
                if not verified:
                    dest.unlink(missing_ok=True)
                with contextlib.suppress(UpdateError):
                    self.command(["exec", container, "python", "-c", f"from pathlib import Path; Path({remote!r}).unlink(missing_ok=True)"])
            return
        remote = f"/tmp/learngraph-update-{job['id']}.db"
        script = LEGACY_SQLITE_GUARD + f'''
try:
    dst=sqlite3.connect({remote!r})
    try:
        src.backup(dst)
        if dst.execute('PRAGMA integrity_check').fetchall()!=[('ok',)] or dst.execute('PRAGMA foreign_key_check').fetchone():
            raise RuntimeError('SQLite backup integrity validation failed')
    finally:
        dst.close()
finally:
    src.close()
'''
        self.command(["exec", container, "python", "-c", script], self.backup_timeout)
        try:
            dest = self.private / (job["id"] + ".db")
            self.command(["cp", f"{container}:{remote}", str(dest)], self.backup_timeout)
            dest.chmod(0o600)
        finally:
            with contextlib.suppress(UpdateError):
                self.command(["exec", container, "python", "-c", f"import os; os.unlink({remote!r})"])

    def replace(self, images: dict[str, str]) -> None:
        # No pull, build, dependency recreation, volume deletion, or image prune.
        # Exact local image IDs make rollback independent of mutable remote tags.
        if set(images) != set(self.services()):
            raise UpdateError("目标部署拓扑与当前 Compose 不一致，禁止跨拓扑自动回退")
        self.write_images(images)
        self.compose(["up", "-d", "--no-deps", "--no-build", "--pull", "never",
                      "--wait", "--wait-timeout", str(self.timeout), *images], self.timeout + 90)
        actual = self.containers()
        for service in images:
            if actual[service]["Image"] != images[service]:
                raise UpdateError(f"{service} 镜像与目标不一致")
            if actual[service]["State"].get("Health", {}).get("Status") != "healthy":
                raise UpdateError(f"{service} 未通过容器健康检查")
        # App's Compose probe is liveness only. Require DB readiness as well.
        self.verify_readiness(actual["app"]["Id"])

    def verify_readiness(self, container: str) -> None:
        self.command(["exec", container, "python", "-c",
                      "import json,urllib.request; r=json.load(urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health',timeout=10));\nif r.get('status')!='ok': raise RuntimeError('Database readiness failed')"], 20)

    def reconcile_external_deployment(self, job: dict) -> bool:
        actual = self.containers()
        for container in actual.values():
            labels = container["Config"].get("Labels", {})
            if (container.get("State", {}).get("Health", {}).get("Status") != "healthy"
                    or job.get("compose_project") and labels.get("com.docker.compose.project") != job["compose_project"]):
                return False
            source = (self.image_info(container["Image"])["Config"].get("Labels") or {}).get("org.opencontainers.image.source", "")
            if source.casefold().rstrip("/") != f"https://github.com/{self.repository}".casefold():
                return False
        self.verify_readiness(actual["app"]["Id"])
        try:
            self.verify_configuration(actual)
        except UpdateError:
            # A source rebuild may have intentionally used the base Compose
            # files without the updater's old image selection. Adopt it only
            # when the complete service config hashes match that base exactly.
            if not self.override.exists():
                raise
            files = [part for file in self.compose_files for part in ("-f", file)]
            hashes = dict(line.split() for line in self.command(
                ["compose", *files, "config", "--hash", ",".join(actual)]).splitlines())
            if any(hashes.get(service) != container["Config"].get("Labels", {}).get("com.docker.compose.config-hash")
                   for service, container in actual.items()):
                raise UpdateError("外部部署与原 Compose 配置不一致，未修改镜像选择")
            previous = json.loads(self.override.read_text(encoding="utf-8"))
            atomic_json(self.private / (job["id"] + "-superseded-compose.json"), previous)
            atomic_json(self.override, {"services": {}})
            try:
                self.verify_configuration(actual)
            except Exception:
                atomic_json(self.override, previous)
                raise
        # A source rebuild can repair a previously broken deployment. Preserve
        # that healthy operator-selected deployment, and close the obsolete job
        # as failed rather than claiming that its requested rollback succeeded.
        job.pop("recovery_retry_at", None)
        job.pop("recovery_attempts", None)
        self.phase(job, "failed", "旧更新任务已被外部健康部署取代，保留当前服务", external_deployment_reconciled=True)
        return True

    def restore(self, job: dict) -> None:
        mutations = [item for item in self.state["jobs"] if item.get("previous_images")
                     and item["status"] in {"applying", "rolling_back", "rollback_failed", "succeeded", "rolled_back"}]
        if mutations and max(enumerate(mutations), key=lambda entry: (
                entry[1].get("switch_started_at", entry[1].get("created_at", "")), entry[0]))[1]["id"] != job["id"]:
            self.phase(job, "failed", "已有后续部署记录，旧回滚任务不再修改服务")
            job.pop("recovery_retry_at", None)
            self.save()
            return
        self.phase(job, "rolling_back", "正在恢复更新前的镜像，不恢复数据库快照",
                   rollback_attempts=job.get("rollback_attempts", 0) + 1)
        try:
            if job.get('sqlite_layout_upgrade'):
                # A timed-out first boot may still be converting, or may have
                # published and accepted writes. Never reconnect an old image.
                current = self.containers()
                if any(item['Image'] not in (job['previous_images'].get(service), job['target_images'].get(service))
                       or job.get('compose_project') and item['Config']['Labels'].get('com.docker.compose.project') != job['compose_project']
                       for service, item in current.items()):
                    if self.reconcile_external_deployment(job):
                        return
                    raise UpdateError('部署已发生变更')
                if (set(current) != set(job['target_images']) or any(
                        item['Image'] != job['target_images'][service] or
                        item.get('State', {}).get('Health', {}).get('Status') != 'healthy'
                        for service, item in current.items())):
                    raise UpdateError('等待分库升级完成')
                self.verify_database(job)
                job.pop('recovery_retry_at', None)
                job.pop('recovery_attempts', None)
                job.pop('error', None)
                self.state['failed_versions'] = [v for v in self.state['failed_versions'] if v != job['target_version']]
                self.phase(job, 'succeeded', '分库升级完成，容器和数据库已通过健康检查')
                return
            for service, previous in job["previous_images"].items():
                ids = self.compose(["ps", "--all", "--quiet", service]).splitlines()
                if len(ids) > 1:
                    raise UpdateError("回滚服务出现多副本，不能自动覆盖")
                for container_id in ids:
                    current = json.loads(self.command(["inspect", container_id]))[0]
                    allowed = {previous, job.get("target_images", {}).get(service)}
                    project = current["Config"].get("Labels", {}).get("com.docker.compose.project")
                    if current["Image"] not in allowed or (job.get("compose_project") and project != job["compose_project"]):
                        if self.reconcile_external_deployment(job):
                            return
                        raise UpdateError("运行服务已被其他部署替换，禁止自动覆盖")
            self.replace(job["previous_images"])
            self.verify_database(job)
            job.pop("recovery_retry_at", None)
            job.pop("recovery_attempts", None)
            self.phase(job, "rolled_back", "更新失败，已恢复原版本并通过健康检查")
        except Exception:
            message = ('正在等待分库版本恢复健康，禁止自动回退到旧格式；请检查空间及启动日志'
                       if job.get('sqlite_layout_upgrade') else '回滚尚未通过健康检查，将自动重试；原镜像已保留')
            self.phase(job, "rollback_failed", message)
            self.defer_recovery(job)

    def prepare_image(self, job: dict) -> dict:
        tag = job['target_version']
        revision = job.get('source_revision')
        if not revision:
            self.phase(job, 'pulling', '正在下载版本镜像（旧服务继续运行）')
            reference = f'{self.image}:{tag}'
            self.command(['pull', reference], 1800)
            return self.image_info(reference)

        self.phase(job, 'building', f'正在从 Release {tag} 构建镜像，原服务继续运行')
        if self.release_revision(tag) != revision:
            raise UpdateError('无法确认 Release 提交，请重新检查更新')
        try:
            image_id = self.command([
                'build', '--load', '--quiet', '--build-arg', f'APP_VERSION={tag}',
                '--label', f'org.opencontainers.image.revision={revision}',
                f'https://github.com/{OFFICIAL_REPOSITORY}.git#{revision}',
            ], 3600)
        except UpdateError as exc:
            raise UpdateError('Release 构建失败，请检查 Docker BuildKit、网络和磁盘空间，或等待发布镜像', 503) from exc
        if not re.fullmatch('sha256:[0-9a-f]{64}', image_id):
            raise UpdateError('构建未返回可验证的镜像 ID')
        info = self.image_info(image_id)
        if (info['Config'].get('Labels') or {}).get('org.opencontainers.image.revision') != revision:
            raise UpdateError('构建镜像与确认的 Release 提交不匹配')
        return info

    def execute(self, job_id: str) -> None:
        with self.operation_lock:
            self.execute_job(job_id)

    def execute_job(self, job_id: str) -> None:
        job = next(item for item in self.state["jobs"] if item["id"] == job_id)
        try:
            self.phase(job, "preparing", "检查当前容器与镜像")
            containers = self.containers()
            self.verify_configuration(containers)
            database = self.database_status(containers["app"])
            job["database"] = database
            self.save()
            previous = {service: item["Image"] for service, item in containers.items()}
            compatibility = self.compatibility(previous)
            old_version = containers["app"]["Config"].get("Labels", {}).get("org.opencontainers.image.version", "unknown")
            if job["kind"] == "rollback":
                old = next(item for item in self.state["jobs"] if item["id"] == job["rollback_id"])
                images = old["previous_images"]
            else:
                if version(job["target_version"]) <= version(old_version):
                    raise UpdateError("升级目标必须高于当前版本；降级请使用部署历史回退")
                info = self.prepare_image(job)
                labels = info["Config"].get("Labels") or {}
                if labels.get("org.opencontainers.image.version") != job["target_version"]:
                    raise UpdateError("镜像版本标签与 Release 不匹配")
                if labels.get("org.opencontainers.image.source", "").casefold().rstrip("/") != f"https://github.com/{self.repository}".casefold():
                    raise UpdateError("镜像来源与配置的 GitHub 仓库不匹配")
                images = {service: info["Id"] for service in containers}
            if "preview" not in containers and (self.image_info(images["app"])["Config"].get("Labels") or {}).get(TOPOLOGY_LABEL) != COMBINED_TOPOLOGY:
                raise UpdateError("目标镜像不支持合并预览拓扑，禁止更新或回退到独立预览版本")
            if self.compatibility(images) != compatibility:
                raise UpdateError("数据库兼容标记不同，禁止自动升级/回退；请使用人工备份迁移流程")
            if database['engine'] == 'sqlite':
                old_layout = (self.image_info(previous['app'])['Config'].get('Labels') or {}).get(LAYOUT_LABEL)
                next_layout = (self.image_info(images['app'])['Config'].get('Labels') or {}).get(LAYOUT_LABEL)
                if old_layout != next_layout:
                    if old_layout is not None or next_layout != SQLITE_LAYOUT or job['kind'] != 'update':
                        raise UpdateError('目标镜像不兼容当前 SQLite 分库布局，禁止覆盖或降级')
                    job['sqlite_layout_upgrade'] = True
            if database["engine"] == "postgresql" and any((self.image_info(image)["Config"].get("Labels") or {}).get(DATABASE_LABEL) != DATABASE_CAPABILITY for image in images.values()):
                raise UpdateError("目标镜像不支持 PostgreSQL 单向主库，禁止升级或版本回退到 SQLite 版本")
            if images == previous:
                raise UpdateError("目标镜像已经运行")
            self.phase(job, "preparing", "检查镜像版本与启动配置（旧服务继续运行）")
            self.preflight_images(images)
            pins = self.pin(previous, job["id"])
            self.pin(images, job["id"] + "-target")
            if database.get("capability") == DATABASE_CAPABILITY:
                job["maintenance_reserved"] = True
                self.save()
                self.maintenance(containers["app"]["Id"], "reserve", "--owner", job["id"])
            job.update(previous_images=previous, target_images=images, previous_version=old_version, retained_tags=pins,
                       compose_project=containers["app"]["Config"].get("Labels", {}).get("com.docker.compose.project"))
            if job.get("backup_before_update", False):
                self.phase(job, "backing_up", "正在创建并验证主数据库一致性备份")
                self.backup(job, containers["app"]["Id"])
            self.verify_configuration(self.containers())
            # Journal BEFORE changing the override or replacing any container.
            self.phase(job, "applying", "正在替换应用（含预览）和出网代理，连接将短暂中断")
            self.replace(images)
            self.verify_database(job)
            self.phase(job, "succeeded", "版本切换完成，容器与数据库健康检查通过")
        except Exception as exc:
            message = str(exc) if isinstance(exc, (UpdateError, ValueError)) else "更新器发生内部错误"
            with self.lock:
                # Infrastructure/backup failures before a switch do not prove
                # the release is broken. Quarantine only a failed live switch.
                if job['status'] == 'pulling' and isinstance(exc, UpdateError) and exc.status == 503:
                    message = '镜像尚未就绪或无法拉取，请检查仓库权限和网络。未切换服务，可稍后重试。'
                elif job["kind"] == "update" and job['status'] in {"applying", "rolling_back"}:
                    self.state["failed_versions"] = list(set(self.state["failed_versions"] + [job["target_version"]]))
                job["error"] = message
                self.save()
            if job["status"] in {"applying", "rolling_back"}:
                self.restore(job)
            else:
                self.phase(job, "failed", message)
        finally:
            self.finish_recovery(job)

    def recover(self) -> None:
        with self.operation_lock:
            for job in self.state["jobs"]:
                if job["status"] in {"applying", "rolling_back", "rollback_failed"} and job.get("previous_images"):
                    if job["kind"] == "update":
                        self.state["failed_versions"] = list(set(self.state["failed_versions"] + [job["target_version"]]))
                    self.restore(job)
                elif job["status"] not in TERMINAL:
                    self.phase(job, "failed", "更新器重启中断了切换前的任务；运行中的容器未修改")
                self.finish_recovery(job)

    def retry_pending_recovery(self) -> None:
        # Never interpret an in-process worker's applying/queued job as a crash.
        if not self.operation_lock.acquire(blocking=False):
            return
        try:
            for job in self.state["jobs"]:
                if job.get("recovery_retry_at", 0) > time.time():
                    continue
                if job["status"] == "rollback_failed" and job.get("previous_images"):
                    self.restore(job)
                if job["status"] in TERMINAL:
                    self.finish_recovery(job)
        finally:
            self.operation_lock.release()

    def poll(self, stop: threading.Event, interval: int) -> None:
        next_check = 0.0
        while not stop.is_set():
            try:
                self.retry_pending_recovery()
            except Exception:
                pass
            try:
                if time.monotonic() < next_check:
                    continue
                next_check = time.monotonic() + interval
                with self.lock:
                    service_enabled = bool(self.state.get("service_enabled", True))
                if service_enabled:
                    self.check()
                    data = self.snapshot()
                    with self.lock:
                        target = data["latest"]["version"] if data["latest"] else None
                        should_install = (self.state.get("service_enabled", True)
                                          and self.state["auto_install"] and data["has_update"]
                                          and not self.state["check_error"] and not self.active()
                                          and target not in self.state["failed_versions"])
                    if should_install:
                        self.submit(target=target)
            except Exception:
                # A transient Docker/GitHub error must not kill the scheduler.
                pass
            finally:
                # Recovery must not wait for the much slower release poll.
                stop.wait(min(15, max(0, next_check - time.monotonic())))


def handler(agent: Agent):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # Never log credentials or request bodies.

        def dispatch(self):
            try:
                if not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + agent.token):
                    raise UpdateError("Unauthorized", 401)
                if self.headers.get("Origin"):
                    raise UpdateError("Browser origins cannot access the host agent directly", 403)
                if self.command == "GET" and self.path == "/v1/health":
                    return 200, {"status": "ok", "service": "learngraph-updater"}
                if self.command == "GET" and self.path == "/v1/status":
                    return 200, agent.snapshot()
                if self.command != "POST":
                    raise UpdateError("Not found", 404)
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4096:
                    raise UpdateError("Invalid body length", 413)
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict):
                    raise UpdateError("Expected an object", 422)
                if self.path == "/v1/check":
                    agent.check()
                    return 200, agent.snapshot()
                if self.path == "/v1/policy":
                    auto_install = body.get("auto_install")
                    service_enabled = body.get("service_enabled")
                    if ((auto_install is None and service_enabled is None)
                            or (auto_install is not None and type(auto_install) is not bool)
                            or (service_enabled is not None and type(service_enabled) is not bool)
                            or not set(body).issubset({"auto_install", "service_enabled"})):
                        raise UpdateError("Invalid policy payload", 422)
                    return 200, agent.set_policy(auto_install=auto_install, service_enabled=service_enabled)
                if self.path == "/v1/jobs":
                    request_id = body.get("request_id")
                    if not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9-]{16,64}", request_id):
                        raise UpdateError("A valid request_id is required", 422)
                    target, rollback_id = body.get("version"), body.get("rollback_id")
                    if bool(target) == bool(rollback_id):
                        raise UpdateError("Choose one version or rollback_id", 422)
                    if target is not None and (not isinstance(target, str) or not VERSION.fullmatch(target)):
                        raise UpdateError("Invalid version", 422)
                    if rollback_id is not None and (not isinstance(rollback_id, str) or not re.fullmatch(r"[a-f0-9]{24}", rollback_id)):
                        raise UpdateError("Invalid rollback_id", 422)
                    return 202, agent.submit(target, rollback_id, request_id,
                                             source_revision=body.get('source_revision'),
                                             backup_before_update=body.get("backup_before_update", False))
                raise UpdateError("Not found or invalid payload", 422)
            except UpdateError as exc:
                return exc.status, {"error": str(exc)}
            except (ValueError, TypeError, KeyError):
                return 422, {"error": "Invalid request"}
            except Exception:
                return 500, {"error": "Updater internal error"}

        def respond(self):
            self.connection.settimeout(30)
            status, body = self.dispatch()
            encoded = json.dumps(body, ensure_ascii=False).encode("utf-8")
            with contextlib.suppress(BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(encoded)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(encoded)

        do_GET = respond
        do_POST = respond

    return Handler


@contextlib.contextmanager
def process_lock(path: Path):
    """OS lock is released on crash; a stale PID file cannot block recovery."""
    with path.open("a+b") as file:
        file.seek(0)
        file.write(b"0")
        file.flush()
        file.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise SystemExit("Another updater already owns this deployment") from exc
        try:
            yield
        finally:
            file.seek(0)
            if os.name == "nt":
                msvcrt.locking(file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(file, fcntl.LOCK_UN)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-dir", type=Path, default=Path.cwd())
    parser.add_argument('--sidecar', action='store_true', help='Keep image override in the updater state directory')
    parser.add_argument("--repository", default=OFFICIAL_REPOSITORY)
    parser.add_argument("--image", default=OFFICIAL_IMAGE)
    parser.add_argument("--compose-file", action="append", help="Repeat in the original deployment order")
    parser.add_argument("--host", default="0.0.0.0", help="Container must reach this address; restrict with host firewall")
    parser.add_argument("--port", type=int, default=34116)
    parser.add_argument("--interval", type=int, default=3600)
    parser.add_argument("--backup-timeout", type=int, default=900, help="Primary database backup/verification/copy timeout in seconds")
    parser.add_argument("--init-only", action="store_true", help="Create the service token without starting or changing containers")
    args = parser.parse_args()
    if args.interval < 300:
        parser.error("--interval must be at least 300 seconds")
    state_dir = args.project_dir.resolve() / "data" / "updater"
    state_dir.mkdir(parents=True, exist_ok=True)
    with process_lock(state_dir / "agent.lock"):
        agent = Agent(args.project_dir, args.repository, args.image, args.compose_file, backup_timeout=args.backup_timeout)
        # Token bootstrap runs before Compose starts, without a Docker socket.
        if args.init_only:
            print("Updater credential initialized at data/updater/token; no container was changed.")
            return
        if args.sidecar:
            agent.configure_sidecar()
        if not agent.state_file.exists():
            agent.save()
        agent.recover()
        stop = threading.Event()
        server = ThreadingHTTPServer((args.host, args.port), handler(agent))
        server.daemon_threads = True
        thread = threading.Thread(target=agent.poll, args=(stop, args.interval), daemon=True)
        thread.start()
        print(f"LearnGraph updater listening on {args.host}:{args.port}; repository={args.repository}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            stop.set()
            server.server_close()


if __name__ == "__main__":
    main()
