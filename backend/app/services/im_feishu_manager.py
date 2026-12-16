from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime
import importlib.util
import logging
import os
from pathlib import Path
import subprocess
import sys
import time

from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.im_models import IMChannelConfig, IMChannelState

logger = logging.getLogger(__name__)

_CONNECTED_GRACE_SECONDS = 3.0


@dataclass
class _ChannelRuntimeStatus:
    status: str  # "connecting" | "connected" | "retrying" | "error"
    last_error: str | None = None
    retry_count: int = 0
    next_retry_at: float | None = None


@dataclass
class _ManagedListener:
    config_id: str
    app_id: str
    updated_at: datetime | None
    process: subprocess.Popen[bytes]
    started_at: float


class FeishuListenerManager:
    def __init__(self) -> None:
        self._children: dict[str, _ManagedListener] = {}
        self._retry_at: dict[str, tuple[float, int]] = {}
        self._statuses: dict[str, _ChannelRuntimeStatus] = {}
        self._wake_event: asyncio.Event | None = None
        self._sdk_missing_logged = False

    def wake(self) -> None:
        if self._wake_event is not None:
            self._wake_event.set()

    def get_status(self, config_id: str) -> dict:
        if not self._has_sdk():
            return {
                "connection_status": "error",
                "last_error": "服务端未安装飞书 SDK（lark_oapi），无法建立长连接。",
                "retry_count": 0,
                "next_retry_in": None,
            }
        st = self._statuses.get(config_id)
        if st is None:
            return {
                "connection_status": "connecting",
                "last_error": None,
                "retry_count": 0,
                "next_retry_in": None,
            }
        next_retry_in: int | None = None
        if st.status == "retrying" and st.next_retry_at is not None:
            next_retry_in = max(0, int(round(st.next_retry_at - time.monotonic())))
        return {
            "connection_status": st.status,
            "last_error": st.last_error,
            "retry_count": st.retry_count,
            "next_retry_in": next_retry_in,
        }

    def retry_now(self, config_id: str) -> None:
        self._retry_at.pop(config_id, None)
        st = self._statuses.get(config_id)
        if st is not None and st.status in ("retrying", "error"):
            self._statuses[config_id] = _ChannelRuntimeStatus(status="connecting")
        self.wake()

    def _has_sdk(self) -> bool:
        if importlib.util.find_spec("lark_oapi") is not None:
            return True
        if not self._sdk_missing_logged:
            self._sdk_missing_logged = True
            logger.info("lark_oapi is not installed; per-user Feishu listeners are disabled.")
        return False

    def _stop_child(self, child: _ManagedListener) -> None:
        proc = child.process
        if proc.poll() is not None:
            return
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=2)
        except OSError:
            pass

    def _stop_all(self) -> None:
        for child in list(self._children.values()):
            self._stop_child(child)
        self._children.clear()

    def reconcile_once(self) -> None:
        if not self._has_sdk():
            return
        now = time.monotonic()
        with SessionLocal() as db:
            configs = list(
                db.scalars(
                    select(IMChannelConfig).where(
                        IMChannelConfig.provider == "feishu",
                        IMChannelConfig.enabled.is_(True),
                    )
                )
            )
            states = {
                state.config_id: state
                for state in db.scalars(select(IMChannelState))
            }
        desired = {cfg.id: cfg for cfg in configs}

        for config_id in list(self._statuses):
            if config_id not in desired:
                self._statuses.pop(config_id, None)
                self._retry_at.pop(config_id, None)

        for config_id in list(self._children):
            child = self._children[config_id]
            cfg = desired.get(config_id)
            if cfg is None or cfg.app_id != child.app_id or cfg.updated_at != child.updated_at:
                self._stop_child(child)
                del self._children[config_id]
                self._retry_at.pop(config_id, None)
                self._statuses.pop(config_id, None)
                continue
            exit_code = child.process.poll()
            if exit_code is not None:
                uptime = now - child.started_at
                failures = 1 if uptime > 30 else self._retry_at.get(config_id, (0.0, 0))[1] + 1
                delay = min(60, 5 * (2 ** min(failures - 1, 4)))
                self._retry_at[config_id] = (now + delay, failures)
                state = states.get(config_id)
                err_msg = (
                    state.last_error
                    if state is not None and state.last_error
                    else f"飞书长连接已断开（退出码 {exit_code}），正在自动重试"
                )
                self._statuses[config_id] = _ChannelRuntimeStatus(
                    status="retrying",
                    last_error=err_msg,
                    retry_count=failures,
                    next_retry_at=now + delay,
                )
                logger.warning(
                    "Feishu listener for config %s (%s) exited with code %s; retrying in %ss",
                    config_id,
                    child.app_id,
                    exit_code,
                    delay,
                )
                del self._children[config_id]
            elif now - child.started_at >= _CONNECTED_GRACE_SECONDS:
                self._statuses[config_id] = _ChannelRuntimeStatus(status="connected")

        for config_id, cfg in desired.items():
            if config_id in self._children:
                continue
            retry_at, _failures = self._retry_at.get(config_id, (0.0, 0))
            if now < retry_at:
                continue
            try:
                child_env = os.environ.copy()
                # Separate OS processes cannot share app's in-process SQLite
                # write gate; give the listener a higher busy_timeout so
                # transient cross-process contention waits instead of fast-failing.
                try:
                    current_busy = int(child_env.get("LEARNGRAPH_SQLITE_BUSY_TIMEOUT_MS") or 0)
                except ValueError:
                    current_busy = 0
                if current_busy < 10_000:
                    child_env["LEARNGRAPH_SQLITE_BUSY_TIMEOUT_MS"] = "10000"
                command = [sys.executable, "-m", "app.services.im_feishu"]
                if child_env.get("LEARNGRAPH_DESKTOP_PACKAGE") in ("setup", "portable"):
                    # Keep the profile cwd for SQLite. The host's sys.path is process-local.
                    listener = Path(__file__).resolve().with_name("im_feishu.py")
                    command = [sys.executable, "-I", "-B", "-X", "utf8", str(listener)]
                proc = subprocess.Popen(
                    [*command, "--config-id", config_id],
                    env=child_env,
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                )
                self._children[config_id] = _ManagedListener(
                    config_id=config_id,
                    app_id=cfg.app_id,
                    updated_at=cfg.updated_at,
                    process=proc,
                    started_at=now,
                )
                self._statuses[config_id] = _ChannelRuntimeStatus(status="connecting")
            except Exception:
                logger.exception("Failed to start Feishu listener for config %s", config_id)
                self._retry_at[config_id] = (now + 15, 1)
                self._statuses[config_id] = _ChannelRuntimeStatus(
                    status="retrying",
                    last_error="启动飞书长连接进程失败，正在自动重试",
                    retry_count=1,
                    next_retry_at=now + 15,
                )

    def _next_wait_timeout(self) -> float:
        timeout = 15.0
        now = time.monotonic()
        if self._retry_at:
            soonest = min(t for t, _ in self._retry_at.values())
            timeout = min(timeout, max(0.5, soonest - now))
        for config_id, child in self._children.items():
            st = self._statuses.get(config_id)
            if st is not None and st.status == "connecting":
                remaining = _CONNECTED_GRACE_SECONDS - (now - child.started_at)
                timeout = min(timeout, max(0.5, remaining))
        return timeout

    async def supervise(self, stop_event: asyncio.Event) -> None:
        self._wake_event = asyncio.Event()
        try:
            while not stop_event.is_set():
                try:
                    await asyncio.to_thread(self.reconcile_once)
                except Exception:
                    logger.exception("Feishu listener reconciliation failed")
                self._wake_event.clear()
                stop_task = asyncio.create_task(stop_event.wait())
                wake_task = asyncio.create_task(self._wake_event.wait())
                try:
                    _done, pending = await asyncio.wait(
                        {stop_task, wake_task},
                        timeout=self._next_wait_timeout(),
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for task in pending:
                        task.cancel()
                except asyncio.CancelledError:
                    stop_task.cancel()
                    wake_task.cancel()
                    raise
        finally:
            self._wake_event = None
            await asyncio.to_thread(self._stop_all)


feishu_listener_manager = FeishuListenerManager()
