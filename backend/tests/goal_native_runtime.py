"""Owned native runner; no live sandboxd endpoint or business mounts."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import asdict
from datetime import timedelta
import json
import os
from pathlib import Path
import subprocess
import sys
import sysconfig
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest


@contextmanager
def owned_goal_runner(tmp_path, monkeypatch, *, control_process=False):
    if os.environ.get("LEARNGRAPH_TEST_CHAT_GOAL_NATIVE_EXEC") != "1":
        pytest.skip("opt in with LEARNGRAPH_TEST_CHAT_GOAL_NATIVE_EXEC=1; creates an owned native runner")
    if control_process and os.environ.get("LEARNGRAPH_TEST_CHAT_GOAL_CONTROL_PROCESS") != "1":
        pytest.skip("opt in with LEARNGRAPH_TEST_CHAT_GOAL_CONTROL_PROCESS=1; starts a disposable HTTP child process")
    import docker
    from docker_test_safety import OWNER, owned_container

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "sandboxd"))
    from fastapi.testclient import TestClient
    from sandboxd.config import SandboxdConfig
    from sandboxd.main import create_app
    from sandboxd.runtime.docker import _seccomp_options
    from sandboxd.store import SandboxdStore, SandboxRecord
    from app.domain.models import utc_now
    from app.providers.remote.sandboxd_client import SandboxdClient
    from goal_native_daemon import OwnedGoalRuntime

    docker_client = docker.from_env()
    owner, project = uuid4().hex, "lg-sandboxd-test-" + uuid4().hex[:10]
    deployment = "lg-test-goal-" + uuid4().hex
    sandbox_id, owner_session = "sb_" + uuid4().hex, "native-goal-owner"
    labels = {OWNER: owner, "com.docker.compose.project": project,
              "com.learngraph.managed": "true", "com.learngraph.deployment_id": deployment,
              "com.learngraph.sandbox_id": sandbox_id, "com.learngraph.session_id": owner_session,
              "com.learngraph.runtime_kind": "python-node", "com.learngraph.volume_name": project + "_workspace",
              "com.learngraph.workspace_limit_bytes": str(16 * 1024 * 1024)}
    network = volume = container = None
    clients, runtimes, processes = [], [], []
    dispatch_path, ack_path = tmp_path / "native-dispatch.jsonl", tmp_path / "native-ack.json"
    image_tag = os.environ.get("LEARNGRAPH_TEST_CHAT_GOAL_RUNNER_IMAGE", "learngraph-runner:office-preview-20261210")

    def check_resource(resource):
        resource.reload()
        if any((resource.attrs.get("Labels") or {}).get(key) != value for key, value in labels.items()):
            raise RuntimeError("Refusing to remove a foreign native-runner resource")

    def kill_control():
        if processes and processes[-1].poll() is None:
            processes[-1].kill()
            processes[-1].wait(timeout=10)

    def read_dispatches():
        if not dispatch_path.exists():
            return []
        entries = [json.loads(line) for line in dispatch_path.read_text(encoding="utf-8").splitlines()]
        return [{**entry, "argv": tuple(entry["argv"])} for entry in entries]

    try:
        image = docker_client.images.get(image_tag)  # Local only; never pull or retag.
        image_config = image.attrs["Config"]
        if (image_config.get("Labels") or {}).get("com.learngraph.runner-abi") != "1":
            raise RuntimeError("The native goal fixture requires the reviewed runner ABI")
        if set(image_config.get("Volumes") or {}) - {"/workspace"}:
            raise RuntimeError("The native runner must not create extra anonymous mounts")
        profiles = Path(__file__).resolve().parents[1] / "sandbox"
        network = docker_client.networks.create(project + "_default", internal=True, labels=labels)
        volume = docker_client.volumes.create(project + "_workspace", labels=labels)
        container = docker_client.containers.create(image.id, name=project + "-runner",
            labels=labels, network=network.name, volumes={volume.name: {"bind": "/workspace", "mode": "rw"}},
            user="65532:65532", read_only=True, cap_drop=["ALL"],
            security_opt=_seccomp_options(str(profiles), "python-node"),
            mem_limit="256m", memswap_limit="256m", nano_cpus=1_000_000_000, pids_limit=64,
            tmpfs={"/tmp": "rw,nosuid,nodev,noexec,size=67108864,mode=1777"},
            command=["sleep", "infinity"])
        with pytest.MonkeyPatch.context() as scope:
            scope.setenv("LEARNGRAPH_TEST_DOCKER_PROJECT", project)
            scope.setenv("LEARNGRAPH_TEST_DOCKER_OWNER", owner)
            owned_container(container.id)
            container.start()

            now = utc_now()
            config = SandboxdConfig(listen_host="127.0.0.1", port=8090, token=uuid4().hex,
                admin_token=None, state_path=str(tmp_path / "native-controller.db"), deployment_id=deployment,
                docker_host=None, runtime_backend="docker", runtime_image=image.id, egress_network_enabled=False,
                egress_proxy_url=None, egress_proxy_container=None, max_request_bytes=1024 * 1024,
                max_file_bytes=1024 * 1024, max_stdout_bytes=64 * 1024, max_active=1,
                workspace_uid="65532:65532", reconcile_on_start=False, reconcile_grace_seconds=0,
                ttl_sweep_interval_seconds=60, network_label="com.learngraph.sandbox", seccomp_dir=str(profiles))
            store = SandboxdStore(config.state_path)
            store.init()
            store.insert_sandbox(SandboxRecord(sandbox_id=sandbox_id, deployment_id=deployment,
                owner_scope=f"{deployment}|{owner_session}", owner_workspace_id="pg-workspace",
                owner_session_id=owner_session, session_id=owner_session, workspace_key=owner_session,
                runtime_kind="python-node", state="running", volume_name=volume.name,
                container_id=container.id, image_digest=image.id, runner_abi="1", policy_digest=None,
                egress_network=None, limits_json=json.dumps({"disk_bytes": 16 * 1024 * 1024}), ttl_seconds=3600,
                expires_at=(now + timedelta(hours=1)).isoformat(), created_at=now.isoformat(),
                updated_at=now.isoformat(), last_used_at=now.isoformat()))

            def restart(*, block_execution=None):
                kill_control()
                for client in clients:
                    client.close()
                clients.clear()
                for runtime in runtimes:
                    runtime.close()
                runtimes.clear()
                if control_process:
                    import httpx

                    generation = uuid4().hex
                    ready_path, spec_path = tmp_path / (generation + "-ready.json"), tmp_path / (generation + "-spec.json")
                    spec = {"config": asdict(config), "container_id": container.id, "owner": owner, "project": project,
                        "dispatch_path": str(dispatch_path), "ack_path": str(ack_path), "ready_path": str(ready_path),
                        "nonce": generation, "block_execution": block_execution}
                    spec_path.write_text(json.dumps(spec), encoding="utf-8")
                    allowed = {"SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
                               "HOME", "DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"}
                    env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
                    env.update(LEARNGRAPH_TEST_DOCKER_PROJECT=project, LEARNGRAPH_TEST_DOCKER_OWNER=owner,
                        PYTHONPATH=os.pathsep.join([str(Path(__file__).parent), str(Path(__file__).resolve().parents[2] / "sandboxd")]),
                        LEARNGRAPH_TEST_PYTHON_SITES=json.dumps(list({sysconfig.get_path("purelib"), sysconfig.get_path("platlib")})),
                        PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1")
                    # Windows venv launchers may spawn a second interpreter PID.
                    # Own the actual service process rather than a launcher shim.
                    executable = sys._base_executable if os.name == "nt" else sys.executable
                    with (tmp_path / (generation + "-control.log")).open("wb") as log:
                        process = subprocess.Popen([executable, str(Path(__file__).with_name("goal_native_daemon.py")), str(spec_path)],
                            cwd=tmp_path, env=env, stdout=log, stderr=subprocess.STDOUT,
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
                    processes.append(process)
                    deadline, transport = time.monotonic() + 20, None
                    while time.monotonic() < deadline:
                        if process.poll() is not None:
                            raise RuntimeError("Owned native control process exited before HTTP readiness")
                        if ready_path.exists():
                            ready = json.loads(ready_path.read_text(encoding="utf-8"))
                            if (ready.get("pid") != process.pid or ready.get("nonce") != generation
                                    or ready.get("host") != "127.0.0.1" or type(ready.get("port")) is not int
                                    or not 1024 < ready["port"] < 65536):
                                raise RuntimeError("HTTP fixture readiness does not identify the owned process")
                            if transport is None:
                                url = f"http://127.0.0.1:{ready['port']}"
                                transport = httpx.Client(base_url=url, trust_env=False, timeout=httpx.Timeout(30, connect=1))
                                clients.append(transport)
                            try:
                                if transport.get("/v1/health/live").status_code == 200:
                                    return SandboxdClient(url=url, token=config.token, deployment_id=deployment, client=transport)
                            except httpx.TransportError:
                                pass
                        time.sleep(0.05)
                    raise RuntimeError("Owned native control process did not become HTTP-ready")
                runtime = OwnedGoalRuntime(deployment_id=deployment, container_id=container.id, dispatch_path=dispatch_path)
                runtimes.append(runtime)
                reopened = SandboxdStore(config.state_path)
                reopened.init()
                app = create_app(config, store=reopened, runtime=runtime, start_workers=False)
                transport = TestClient(app)  # In-process HTTP routing; no port or external credentials.
                clients.append(transport)
                return SandboxdClient(url="http://testserver", token=config.token, deployment_id=deployment,
                                      client=transport)

            yield SimpleNamespace(restart=restart, sandbox_id=sandbox_id, owner_session=owner_session,
                                  read_dispatches=read_dispatches, container_id=container.id, kill_control=kill_control,
                                  control_handle=lambda: processes[-1], ack_path=ack_path)
            owned_container(container.id)
    finally:
        kill_control()
        for client in clients:
            client.close()
        for runtime in runtimes:
            runtime.close()
        if container is not None:
            with pytest.MonkeyPatch.context() as scope:
                scope.setenv("LEARNGRAPH_TEST_DOCKER_PROJECT", project)
                scope.setenv("LEARNGRAPH_TEST_DOCKER_OWNER", owner)
                owned_container(container.id)
                container.remove(force=True, v=False)
        if volume is not None:
            check_resource(volume)
            volume.remove()
        if network is not None:
            check_resource(network)
            network.remove()
        docker_client.close()
