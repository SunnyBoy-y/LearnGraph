"""Disposable native control plane used only by opt-in recovery tests."""
from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import sys
import threading
import time

if __name__ == "__main__":
    import site

    for directory in json.loads(os.environ["LEARNGRAPH_TEST_PYTHON_SITES"]):
        site.addsitedir(directory)

from docker_test_safety import owned_container
from sandboxd.config import SandboxdConfig
from sandboxd.main import create_app
from sandboxd.runtime.docker import DockerRuntimeBackend
from sandboxd.store import SandboxdStore


def _publish_json(path, value):
    path = Path(path)
    staged = path.with_suffix(".tmp")
    staged.write_text(json.dumps(value), encoding="utf-8")
    staged.replace(path)


class OwnedGoalRuntime(DockerRuntimeBackend):
    def __init__(self, *, deployment_id, container_id, dispatch_path, block_execution=None, ack_path=None):
        super().__init__(deployment_id=deployment_id)
        self.container_id = container_id
        self.dispatch_path = Path(dispatch_path)
        self.block_execution = block_execution
        self.ack_path = Path(ack_path) if ack_path else None
        self._record_lock = threading.Lock()

    def _container(self, client, handle):
        if handle.runtime_instance_id != self.container_id:
            raise RuntimeError("Native test handle escaped its owned runner")
        owned_container(self.container_id)
        return super()._container(client, handle)

    def create(self, spec):
        raise RuntimeError("A recovery test must not provision a replacement runner")

    def start_exec(self, handle, argv, **kwargs):
        entry = {"execution_id": kwargs["execution_id"], "argv": list(argv)}
        with self._record_lock, self.dispatch_path.open("ab") as output:
            output.write((json.dumps(entry) + "\n").encode())
        super().start_exec(handle, argv, **kwargs)
        if kwargs["execution_id"] == self.block_execution:
            _publish_json(self.ack_path, {"pid": os.getpid(), "execution_id": self.block_execution})
            # The parent kills this exact process after observing the real effect.
            # Do not let an acknowledgement escape if the fault-injection deadline expires.
            time.sleep(90)
            raise RuntimeError("The test parent did not terminate the blocked control plane")


def serve(spec_path):
    import uvicorn

    spec_path = Path(spec_path).resolve()
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    config = SandboxdConfig(**spec["config"])
    for value in (config.state_path, spec["dispatch_path"], spec["ack_path"], spec["ready_path"]):
        if not Path(value).resolve().is_relative_to(spec_path.parent):
            raise RuntimeError("Native test state must remain in its disposable directory")
    if (config.listen_host != "127.0.0.1" or not config.deployment_id.startswith("lg-test-goal-")
            or spec["owner"] != os.environ.get("LEARNGRAPH_TEST_DOCKER_OWNER")
            or spec["project"] != os.environ.get("LEARNGRAPH_TEST_DOCKER_PROJECT")):
        raise RuntimeError("The control process requires its explicit private fixture identity")
    owned_container(spec["container_id"])
    runtime = OwnedGoalRuntime(deployment_id=config.deployment_id, container_id=spec["container_id"],
        dispatch_path=spec["dispatch_path"], block_execution=spec.get("block_execution"), ack_path=spec["ack_path"])
    store = SandboxdStore(config.state_path)
    store.init()
    app = create_app(config, store=store, runtime=runtime, start_workers=False)
    server = uvicorn.Server(uvicorn.Config(app, lifespan="off", access_log=False, log_level="warning"))
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(128)
        _publish_json(spec["ready_path"], {"pid": os.getpid(), "nonce": spec["nonce"],
            "host": "127.0.0.1", "port": listener.getsockname()[1]})
        try:
            server.run(sockets=[listener])
        finally:
            runtime.close()


if __name__ == "__main__":
    serve(sys.argv[1])
