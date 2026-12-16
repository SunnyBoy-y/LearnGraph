"""sandboxd ASGI entrypoint and application factory."""

from __future__ import annotations

import logging
import threading
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from sandboxd.api import SandboxAPI
from sandboxd.auth import AdminAuth, ServiceAuth, request_id_middleware
from sandboxd.config import SandboxdConfig, SandboxdConfigError
from sandboxd.controller import SandboxController
from sandboxd.runtime.docker import DockerRuntimeBackend
from sandboxd.runtime.port import RuntimeBackendPort
from sandboxd.store import SandboxdStore
from sandboxd.migration_agent import ManagedMigrationAgent

logger = logging.getLogger("sandboxd.main")


def _default_runtime(config: SandboxdConfig) -> RuntimeBackendPort:
    """Assemble the runtime adapter selected by ``runtime_backend``.

    ``docker`` is the legacy implementation. ``wsl_oci`` is the desktop/WSL
    OCI runtime (imported lazily so a deployment that never uses it does not
    need its dependencies installed).
    """
    if config.runtime_backend == "wsl_oci":
        try:
            from sandboxd.runtime.oci import OciRuntimeBackend
        except ImportError as exc:  # pragma: no cover - deployment misconfiguration
            raise SandboxdConfigError(
                "wsl_oci runtime selected but sandboxd.runtime.oci is unavailable"
            ) from exc
        return OciRuntimeBackend(config)
    return DockerRuntimeBackend(
        deployment_id=config.deployment_id,
        docker_host=config.docker_host,
        runtime_image=config.runtime_image,
        egress_proxy_url=config.egress_proxy_url,
        egress_proxy_container=config.egress_proxy_container,
        seccomp_dir=config.seccomp_dir,
        workspace_uid=config.workspace_uid,
        cgroup_parent=config.cgroup_parent,
        resident_enabled=config.resident_enabled,
        preload_python=config.preload_python,
    )


def create_app(
    config: SandboxdConfig,
    store: SandboxdStore | None = None,
    runtime: RuntimeBackendPort | None = None,
    *,
    start_workers: bool = True,
) -> FastAPI:
    """Build the ASGI application.

    ``runtime`` may be injected (tests use a fake); the default follows
    ``config.runtime_backend`` (docker | wsl_oci).
    """
    if store is None:
        store = SandboxdStore(config.state_path)
    if runtime is None:
        runtime = _default_runtime(config)
    controller = SandboxController(config, store, runtime)
    migration_agent = ManagedMigrationAgent(config)
    api = SandboxAPI(
        controller,
        service_auth=ServiceAuth(config.token),
        admin_auth=AdminAuth(config.admin_token),
        migration_agent=migration_agent,
    )

    app = FastAPI(title="sandboxd", version="0.1.0", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.controller = controller
    app.state.store = store
    app.state.runtime = runtime
    app.state.migration_agent = migration_agent
    app.middleware("http")(request_id_middleware)
    app.include_router(api.build_router())

    stop_event = threading.Event()

    @asynccontextmanager
    async def _lifespan(_: FastAPI):
        store.init()
        if config.reconcile_on_start:
            try:
                controller.reconcile()
            except Exception:  # noqa: BLE001
                logger.exception("startup reconciliation failed")
        sweep_thread: threading.Thread | None = None
        execution_thread: threading.Thread | None = None
        sampler = None
        if start_workers:
            def sample_load():
                while not stop_event.wait(.4):
                    try:
                        controller.sample_active_node()
                    except Exception:
                        logger.debug('Capacity refresh failed', exc_info=True)
            sampler = threading.Thread(target=sample_load, name='sandboxd-load', daemon=True)
            sampler.start()

            def recover_executions():
                while not stop_event.is_set():
                    try:
                        controller.reconcile_executions()
                    except Exception:
                        logger.exception('Execution reconciliation tick failed')
                    try:
                        migration_agent.sweep()
                    except Exception:
                        logger.warning("Migration agent lease cleanup failed")
                    stop_event.wait(1)
            execution_thread = threading.Thread(target=recover_executions, name='sandboxd-executions', daemon=True)
            execution_thread.start()
            sweep_thread = threading.Thread(
                target=_ttl_sweep_loop,
                args=(controller, config.ttl_sweep_interval_seconds, stop_event),
                name="sandboxd-ttl-sweep",
                daemon=True,
            )
            sweep_thread.start()
        try:
            yield
        finally:
            stop_event.set()
            if sweep_thread is not None:
                sweep_thread.join(timeout=2)
            if execution_thread is not None:
                execution_thread.join(timeout=2)
            if sampler is not None:
                sampler.join(timeout=2)
            if hasattr(runtime, "close"):
                runtime.close()

    app.router.lifespan_context = _lifespan

    @app.middleware("http")
    async def _error_envelope(request: Request, call_next):
        try:
            return await call_next(request)
        except Exception as exc:  # noqa: BLE001 - never leak daemon internals
            logger.exception("unhandled sandboxd error on %s", request.url.path)
            return JSONResponse(
                status_code=500,
                content={
                    "error": {
                        "code": "execution_failed",
                        "message": "internal sandboxd error",
                        "retryable": False,
                        "request_id": getattr(request.state, "request_id", ""),
                        "details": {},
                    }
                },
            )

    return app


def _ttl_sweep_loop(controller: SandboxController, interval_seconds: int, stop_event: threading.Event) -> None:
    while not stop_event.is_set():
        stop_event.wait(interval_seconds)
        if stop_event.is_set():
            break
        try:
            deleted = controller.sweep_expired()
            controller.maintain_warm_pool()
            if deleted:
                logger.info("TTL sweep deleted %s expired sandboxes", deleted)
        except Exception:  # noqa: BLE001
            logger.exception("TTL sweep failed")


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    try:
        config = SandboxdConfig.from_env()
    except SandboxdConfigError as exc:
        raise SystemExit(f"sandboxd configuration error: {exc}") from exc
    app = create_app(config)
    import uvicorn

    uvicorn.run(app, host=config.listen_host, port=config.port, log_level="info")


if __name__ == "__main__":
    main()
