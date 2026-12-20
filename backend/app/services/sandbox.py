from __future__ import annotations

import fnmatch
import hashlib
import json
import logging
import mimetypes
import os
import re
import secrets
import shutil
import stat
import threading
import time
from pathlib import Path
from datetime import timedelta, timezone
from typing import Any, Callable, Iterable

from sqlalchemy import case, func, select, update
from sqlalchemy.orm import Session
from pydantic import ValidationError

from app.core.config import Settings
from app.core.errors import AppError
from app.core.file_lock import InterProcessFileLock
from app.core.security import Principal
from app.domain.models import (
    ChatSession,
    FileRecord,
    SandboxAgentCommand,
    SandboxExecution,
    SandboxInstance,
    SandboxJob,
    SandboxReservation,
    SandboxSession,
    SandboxTask,
    Workspace,
    new_id,
    utc_now,
)
from app.services.sandbox_authz import (
    SandboxAuthorizationService,
    destructive_intent_digest,
)
from app.services.sandbox_toolkit import SandboxToolkitMixin
from app.services.session_workspace import SessionWorkspaceService
from app.domain.schemas.sandbox import (
    SandboxAgentBashRequest,
    SandboxAgentCommandRequest,
    SandboxAgentFileEditRequest,
    SandboxAgentFileAppendRequest,
    SandboxAgentEnvironmentRequest,
    SandboxAgentDownloadRequest,
    SandboxAgentFetchRequest,
    SandboxAgentGitCloneRequest,
    SandboxAgentGitRequest,
    SandboxAgentImagePublishRequest,
    SandboxAgentFileDeleteRequest,
    SandboxAgentFileGrepRequest,
    SandboxAgentFileListRequest,
    SandboxAgentFileReadRequest,
    SandboxAgentFileWriteRequest,
    SandboxAgentNotebookRequest,
    SandboxAgentPatchRequest,
    SandboxAgentPipelineRequest,
    SandboxAgentSearchRequest,
    SandboxAgentSessionCreateRequest,
    SandboxAgentSkillListRequest,
    SandboxAgentSkillReadRequest,
    SandboxAgentSubagentRequest,
    SandboxAgentTodoRequest,
    SandboxAgentTranscribeRequest,
    SandboxAgentVideoInfoRequest,
    SandboxTaskCreateRequest,
)
from app.providers.factory import transcription_provider_for_workspace
from app.providers.remote.transcription import TranscriptionProviderError
from app.services.billing import BillingService
from app.services.chat_attachment_policy import AUDIO_EXTENSIONS
from app.providers.ports.sandbox import (
    SandboxBackendPort,
    SandboxCreateSpec,
    SandboxSessionHandle,
)
from app.providers.remote.sandbox import (
    SandboxBackendError,
    SandboxBackendUnavailable,
    SandboxCapabilityMismatch,
    SandboxDestructiveAuthorizationRequired,
    SandboxExecutionLost,
    SandboxOutputLimitExceeded,
    SandboxWorkspaceQuotaExceeded,
    image_ref_is_pinned,
    validate_agent_argv,
    validate_agent_cwd,
    validate_agent_workspace_path,
)
from app.providers.storage_factory import object_storage_provider
from app.repositories.audit import AuditRepository
from app.services.authorization import AuthorizationService
from app.services.sandbox_bootstrap import get_bootstrap_service
from app.providers.sandbox_registry import get_sandbox_backend_registry
from app.services.sandbox_runtime import (
    resolve_sandbox_image,
    resolve_sandbox_image_for_runtime,
)

_sandbox_capacity_lock = threading.RLock()
logger = logging.getLogger(__name__)


def _workload_class_for_argv(argv: Iterable[str]) -> str:
    """Map a validated argv to a workload class for server-side admission.

    Read-only scans get the cheapest envelope; heavy toolchains get bounded
    envelopes. The mapping is a hint only — the deployment's authoritative
    per-class resource vectors live in ``Settings.sandbox_workload_classes``.
    """
    lowered = [str(part).casefold() for part in argv]
    if not lowered:
        return 'default'
    executable = lowered[0].rsplit('/', 1)[-1]
    if executable in ('sh', 'bash') and len(lowered) == 3:
        # Inspect command words for sizing only. Never rewrite the validated shell arguments.
        words = re.findall(r'[a-z0-9_.-]+', lowered[2])
        if not words:
            return 'default'
        executable = words[0]
        if re.search(r'[;&|`$<>()\n]', lowered[2]):
            executable = 'compound'
    else:
        words = [executable, *lowered[1:]]
    if any(word in {'chromium', 'playwright', 'puppeteer'} for word in words):
        return 'browser'
    if any(word in {'npm', 'npx', 'pnpm', 'yarn', 'vite', 'webpack', 'tsc', 'pip', 'pip3'} for word in words):
        return 'build'
    if any(word in {'ffmpeg', 'libreoffice', 'soffice', 'convert', 'magick'} for word in words):
        return 'media'
    if executable in {'grep', 'rg', 'ls', 'cat', 'head', 'tail', 'wc', 'diff', 'file', 'stat', 'pwd'}:
        return 'read_only'
    if executable in {'python', 'python3', 'node', 'nodejs'}:
        return 'python'
    return 'default'


def _runtime_image_pinned(backend: Any, settings: Settings, local_resolved: str, runtime_kind: str = "python-node") -> bool:
    """Image-pinned status for UI/environment info.

    The sandboxd backend reports whether its control plane has an installed
    (smoke-passed) runtime; the legacy Docker backend and the
    admin-plane-unavailable case fall back to the locally persisted/env digest.
    """
    probe = getattr(backend, "runtime_image_pinned", None)
    if callable(probe):
        try:
            result = probe(runtime_kind)
        except Exception:  # noqa: BLE001 - never let a probe break the profile
            result = None
        if result is not None:
            return result
    return image_ref_is_pinned(local_resolved)

def _sandbox_workspace_root(settings: Settings) -> Path:
    root = settings.resolved_sandbox_workspace_root
    root.mkdir(parents=True, exist_ok=True)
    return root


def _sandbox_capacity_file_lock(settings: Settings) -> InterProcessFileLock:
    return InterProcessFileLock(_sandbox_workspace_root(settings) / ".runtime-capacity.lock")


def _sandbox_workspace_path(settings: Settings, relative_path: str) -> Path:
    root = _sandbox_workspace_root(settings)
    # String-based containment. ``Path.resolve()`` consults the filesystem and,
    # on Windows, can transiently return a different spelling (extended-length
    # ``\\?\`` prefix or 8.3 short name) while parent directories are being
    # created concurrently, which made the old ``parents()``-based check
    # spuriously reject valid paths under parallel first-use. ``os.path.abspath``
    # is a deterministic textual normalization, so this security check is
    # race-free while keeping the fail-closed semantics (``..``/absolute/other
    # drive inputs still normalize outside the root and are refused).
    candidate = Path(os.path.abspath(os.path.join(str(root), relative_path)))
    root_key = os.path.normcase(str(root))
    candidate_key = os.path.normcase(str(candidate))
    if candidate_key == root_key or not candidate_key.startswith(
        root_key.rstrip("\\/") + os.sep
    ):
        raise SandboxBackendError(
            f"Sandbox workspace path escaped the managed root (relative={relative_path!r})"
        )
    return candidate


def _initialize_workspace(
    settings: Settings, owner_user_id: str, sandbox_session_id: str
) -> str:
    relative = f"{owner_user_id}/{sandbox_session_id}"
    target = _sandbox_workspace_path(settings, relative)
    for directory in ("inputs", "work", "outputs"):
        (target / directory).mkdir(parents=True, exist_ok=True)
    if settings.sandbox_workspace_uid is not None:
        managed_directories = (
            target,
            target / "inputs",
            target / "work",
            target / "outputs",
        )
        for directory in managed_directories:
            try:
                os.chown(directory, settings.sandbox_workspace_uid, -1)
                os.chmod(directory, 0o750)
                # Setgid so later sub-directories inherit the group, preventing
                # cross-identity writers from losing traversal on nested paths
                # (sub-agent lanes, outputs/, inputs/).
                mode = os.stat(directory).st_mode
                if not (mode & stat.S_ISGID):
                    os.chmod(directory, mode | stat.S_ISGID)
            except OSError as exc:
                logger.error(
                    "Failed to apply sandbox workspace uid and permissions",
                    extra={
                        "workspace_path": str(directory),
                        "sandbox_workspace_uid": settings.sandbox_workspace_uid,
                    },
                    exc_info=True,
                )
                raise AppError(
                    500,
                    "sandbox_workspace_permission_invalid",
                    f"Unable to secure sandbox workspace directory {directory}",
                ) from exc
    return relative


def _session_expirations(settings: Settings, now):
    workspace_idle = now + timedelta(
        seconds=settings.sandbox_workspace_idle_ttl_seconds
    )
    absolute = now + timedelta(
        seconds=settings.sandbox_workspace_absolute_ttl_seconds
    )
    return workspace_idle, absolute


def _enforce_sandbox_capacity(
    db: Session,
    settings: Settings,
    actor_id: str,
    session: SandboxSession,
    backend,
    reuse_instance_id: str | None = None,
) -> None:
    from app.services.sandbox_scheduler import evaluate_capacity

    ok, reason, _ = evaluate_capacity(db, settings, actor_id,
        exclude_session_id=session.id, workspace_id=session.workspace_id,
        runtime_kind=session.runtime_kind, reuse_instance_id=reuse_instance_id)
    if not ok:
        raise AppError(429, "sandbox_user_concurrency_limit", reason or "Sandbox capacity is busy")


def _enforce_retained_workspace_capacity(
    db: Session, settings: Settings, actor_id: str
) -> None:
    retained = db.scalar(
        select(func.count(SandboxSession.id)).where(
            SandboxSession.owner_user_id == actor_id,
            SandboxSession.cleanup_status != "cleaned",
            SandboxSession.lifecycle_state != "EXPIRED",
        )
    ) or 0
    if retained >= settings.sandbox_retained_workspaces_per_user:
        raise AppError(
            429,
            "sandbox_workspace_quota_exceeded",
            "Retained sandbox workspace quota exceeded; clean an older session first",
        )


def web_fetch_egress_envelope(
    settings: Settings,
    workspace_id: str,
    allowed_domains: Iterable[str],
    *,
    allow_all: bool = False,
) -> dict[str, Any] | None:
    """Build the egress envelope for a fixed ``web_fetch`` runner container.

    Fetch egress is gated by the unified ``access.allowlist`` alone (allow-all
    mode included). The generic per-workspace reviewed policy
    (``_egress_envelope``) is NOT consulted here, so fetch approvals never
    widen generic Agent egress. A non-empty derived policy is persisted to its
    own file and the container joins the egress network with that policy's
    digest. Returns ``None`` (the container stays offline) when egress is
    disabled or the allowlist cannot produce a valid policy.
    """
    if not settings.sandbox_egress_enabled:
        return None
    from app.services.sandbox_network_policy import (
        EgressPolicyInvalid,
        load_workspace_fetch_policy_file,
        refresh_workspace_fetch_policy_file,
    )

    try:
        refresh_workspace_fetch_policy_file(
            settings.sandbox_egress_policy_dir,
            workspace_id,
            allowed_domains,
            allow_all_public=allow_all,
            max_requests=int(getattr(settings, "sandbox_web_fetch_max_requests", 1000) or 1000),
            max_bytes=int(getattr(settings, "sandbox_web_fetch_total_bytes", 1024 * 1024 * 1024) or 1024 * 1024 * 1024),
            max_concurrency=max(1, int(getattr(settings, "sandbox_web_fetch_pool_size", 4) or 4)),
        )
    except EgressPolicyInvalid:
        logger.exception("Web fetch egress policy could not be derived; fetch stays offline")
        return None
    # The digest must come from the on-disk policy that the egress proxy
    # actually loads: the idempotent refresh skips the write when the file is
    # still valid and unchanged, so re-deriving here could yield a *different*
    # digest (issued_at/expires_at rotate) and hand the runner a digest the
    # proxy has not registered. Read the persisted policy instead.
    policy = load_workspace_fetch_policy_file(
        settings.sandbox_egress_policy_dir, workspace_id
    )
    if policy is None:
        logger.error(
            "Web fetch egress policy is missing or invalid after refresh; "
            "fetch stays offline for workspace %s",
            workspace_id,
        )
        return None
    return {
        "policy_digest": policy.digest,
        "capability": policy.capability.value,
        "network": settings.sandbox_egress_network,
        "proxy_url": settings.sandbox_egress_proxy_url,
    }


def _effective_network_policy(
    envelope: dict[str, Any] | None,
) -> dict[str, Any]:
    """Durable effective network metadata for a sandbox session.

    Reflects what the runtime actually got: without a valid reviewed policy the
    envelope is ``None`` and the container stays fully offline. When egress was
    attached we record the reviewed policy digest only — never proxy
    credentials or raw allow-lists.
    """
    if not envelope:
        return {"capability": "OFFLINE", "mode": "OFFLINE", "allowed_hosts": []}
    capability = str(envelope.get("capability") or "RESTRICTED_EGRESS")
    return {
        "capability": capability,
        "mode": capability,
        "policy_digest": str(envelope.get("policy_digest") or ""),
        "allowed_hosts": [],
    }


def sandbox_backend_report(db: Session) -> dict[str, Any]:
    """Mixed-backend drain report (admin/ops view).

    Counts every non-cleaned sandbox session by owning backend id and lifecycle
    state, plus legacy MCP runner records and sandboxd resource refs. This is
    the single source of truth for deciding whether legacy Docker resources can
    be cut off (see docs/sandboxd-migration-todo.md TODO-029/031).
    """
    from app.domain.extension_models import MCPRunnerSession

    sessions = list(
        db.scalars(
            select(SandboxSession).where(SandboxSession.cleanup_status != "cleaned")
        ).all()
    )
    by_backend: dict[str, dict[str, int]] = {}
    legacy = 0
    sandboxd = 0
    for session in sessions:
        backend_id = session.backend_id or "unknown"
        bucket = by_backend.setdefault(backend_id, {"total": 0, "states": {}})
        bucket["total"] += 1
        state = session.lifecycle_state or "UNKNOWN"
        bucket["states"][state] = bucket["states"].get(state, 0) + 1
        if backend_id == "docker":
            legacy += 1
        elif backend_id == "sandboxd":
            sandboxd += 1
    mcp_legacy = int(
        db.scalar(
            select(func.count()).select_from(MCPRunnerSession).where(
                MCPRunnerSession.backend_id == "docker",
                MCPRunnerSession.status != "terminated",
            )
        )
        or 0
    )
    legacy_sessions_with_ref = sum(
        1
        for session in sessions
        if (session.backend_id or "docker") == "docker" and session.backend_session_ref
    )
    sandboxd_with_resource_ref = sum(
        1
        for session in sessions
        if session.backend_id == "sandboxd" and session.backend_resource_ref
    )
    return {
        "by_backend": by_backend,
        "legacy_docker_sessions_total": legacy,
        "legacy_docker_sessions_with_container_ref": legacy_sessions_with_ref,
        "legacy_mcp_runner_records": mcp_legacy,
        "sandboxd_sessions_total": sandboxd,
        "sandboxd_sessions_with_resource_ref": sandboxd_with_resource_ref,
        "drain_ready": legacy == 0 and legacy_sessions_with_ref == 0 and mcp_legacy == 0,
    }


def agent_sandbox_readiness(settings: Settings, *, authorized: bool) -> dict[str, Any]:
    """Return the single readiness contract used by Agent UI and execution."""

    backend = get_sandbox_backend_registry().default(settings)
    if not authorized:
        return {
            "available": False,
            "code": "sandbox_permission_required",
            "message": "当前账号缺少智能体沙箱使用权限（需要 workspace.write）。",
            "authorized": False,
            "sandbox_enabled": settings.sandbox_enabled,
            "agent_enabled": settings.sandbox_agent_enabled,
            "backend_id": backend.backend_id,
            "platform": backend.platform,
            "capabilities": [],
            "remediation_steps": ["请由工作区管理员授予工作区写入权限后重试。"],
        }
    if not settings.sandbox_agent_enabled:
        return {
            "available": False,
            "code": "sandbox_agent_disabled",
            "message": "部署配置已关闭智能体沙箱执行。",
            "authorized": True,
            "sandbox_enabled": settings.sandbox_enabled,
            "agent_enabled": False,
            "backend_id": backend.backend_id,
            "platform": backend.platform,
            "capabilities": [],
            "remediation_steps": [
                "启用 LEARNGRAPH_SANDBOX_AGENT_ENABLED 后重启后端服务。"
            ],
        }
    capability = backend.probe()
    if not capability.available:
        bootstrap = get_bootstrap_service().status(settings)
        return {
            "available": False,
            "code": "sandbox_backend_unavailable",
            "message": capability.reason or "智能体沙箱运行时不可用。",
            "authorized": True,
            "sandbox_enabled": settings.sandbox_enabled,
            "agent_enabled": True,
            "backend_id": capability.backend_id,
            "platform": capability.platform,
            "capabilities": list(capability.capabilities),
            "remediation_steps": list(bootstrap.get("remediation_steps") or []),
        }
    return {
        "available": True,
        "code": None,
        "message": "智能体沙箱运行时已就绪。",
        "authorized": True,
        "sandbox_enabled": settings.sandbox_enabled,
        "agent_enabled": True,
        "backend_id": capability.backend_id,
        "platform": capability.platform,
        "capabilities": list(capability.capabilities),
        "remediation_steps": [],
    }


class SandboxTaskService:
    def __init__(
        self,
        db: Session,
        workspace_id: str,
        actor_id: str,
        settings: Settings,
        *,
        workspace: Workspace | None = None,
        principal: Principal | None = None,
        backend: SandboxBackendPort | None = None,
    ) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = settings
        self.workspace = workspace
        self.principal = principal
        self.audit = AuditRepository(db, workspace_id)
        self.storage = object_storage_provider(db, workspace_id, settings)
        self.backend = backend or get_sandbox_backend_registry().default(settings)

    def _egress_envelope(self) -> dict[str, Any] | None:
        """Build the reviewed outbound-egress reference for a sandbox runtime.

        Egress is an explicit, per-workspace reviewed policy; without a valid
        policy the envelope is ``None`` and the container stays fully offline.
        """
        if not self.settings.sandbox_egress_enabled:
            return None
        from app.services.egress_approvals import EgressApprovalService
        from app.services.sandbox_network_policy import load_workspace_policy_file

        try:
            EgressApprovalService(
                self.db, self.workspace_id, self.settings
            ).ensure_agent_egress_policy()
        except Exception:
            logger.exception(
                "agent egress policy refresh failed for sandbox task workspace %s",
                self.workspace_id,
            )
        policy = load_workspace_policy_file(
            self.settings.sandbox_egress_policy_dir, self.workspace_id
        )
        if policy is None:
            return None
        return {
            "policy_digest": policy.digest,
            "capability": policy.capability.value,
            "network": self.settings.sandbox_egress_network,
            "proxy_url": self.settings.sandbox_egress_proxy_url,
        }

    def profile(self) -> dict:
        """Single unified runtime profile.

        One image serves every session (browser, ffmpeg and the frontend
        toolchain always included), so the deployment exposes one honest
        profile instead of the legacy python-node / python-node-browser pair.
        """

        backend = get_sandbox_backend_registry().default(self.settings)
        capability = backend.probe()
        resolved = resolve_sandbox_image(self.settings) or ""
        return {
            "backend_id": f"{capability.backend_id}:unified",
            "runtime_kind": "unified",
            "platform": capability.platform,
            "available": capability.available,
            "capabilities": list(capability.capabilities),
            "reason": capability.reason,
            "image_pinned": _runtime_image_pinned(backend, self.settings, resolved),
        }

    def list_sessions(
        self,
        chat_session_id: str | None = None,
        *,
        include_all: bool = False,
        include_cleaned: bool = False,
    ) -> list[SandboxSession]:
        if include_all and not (self.principal and self.principal.is_system_admin):
            raise AppError(403, "system_admin_required", "System administrator permission is required")
        query = select(SandboxSession).where(
            SandboxSession.workspace_id == self.workspace_id,
        )
        if not include_all:
            query = query.where(SandboxSession.owner_user_id == self.actor_id)
        if not include_cleaned:
            query = query.where(SandboxSession.cleanup_status != "cleaned")
        if chat_session_id:
            self._require_chat_session(chat_session_id)
            query = query.where(SandboxSession.chat_session_id == chat_session_id)
        return list(self.db.scalars(query.order_by(SandboxSession.created_at.desc())).all())

    def get_session(self, session_id: str, *, include_all: bool = False) -> SandboxSession:
        if include_all and not (self.principal and self.principal.is_system_admin):
            raise AppError(403, "system_admin_required", "System administrator permission is required")
        conditions = [
            SandboxSession.id == session_id,
            SandboxSession.workspace_id == self.workspace_id,
        ]
        if not include_all:
            conditions.append(SandboxSession.owner_user_id == self.actor_id)
        session = self.db.scalar(select(SandboxSession).where(*conditions))
        if session is None:
            raise AppError(404, "sandbox_session_not_found", "Sandbox session was not found")
        return session

    def get_task(self, task_id: str) -> SandboxTask:
        task = self.db.scalar(
            select(SandboxTask).where(
                SandboxTask.id == task_id,
                SandboxTask.workspace_id == self.workspace_id,
                SandboxTask.owner_user_id == self.actor_id,
            )
        )
        if task is None:
            raise AppError(404, "sandbox_task_not_found", "Sandbox task was not found")
        return task

    def list_tasks(self, chat_session_id: str | None = None) -> list[SandboxTask]:
        """Return the caller's persisted sandbox task history for this workspace."""
        query = select(SandboxTask).where(
            SandboxTask.workspace_id == self.workspace_id,
            SandboxTask.owner_user_id == self.actor_id,
        )
        if chat_session_id:
            self._require_chat_session(chat_session_id)
            query = query.where(SandboxTask.chat_session_id == chat_session_id)
        return list(self.db.scalars(query.order_by(SandboxTask.created_at.desc())).all())

    def executions(self, task_id: str) -> list[SandboxExecution]:
        self.get_task(task_id)
        return list(
            self.db.scalars(
                select(SandboxExecution).where(
                    SandboxExecution.workspace_id == self.workspace_id,
                    SandboxExecution.task_id == task_id,
                ).order_by(SandboxExecution.attempt_no)
            ).all()
        )

    def _require_chat_session(self, session_id: str) -> ChatSession:
        record = self.db.scalar(
            select(ChatSession).where(
                ChatSession.id == session_id,
                ChatSession.workspace_id == self.workspace_id,
            )
        )
        if record is None:
            raise AppError(404, "session_not_found", "Chat session was not found in this workspace")
        if self.workspace is not None and self.principal is not None:
            if self.workspace.id != self.workspace_id or not AuthorizationService(
                self.db, self.principal
            ).can_access_resource(self.workspace, "session", session_id, "write"):
                raise AppError(404, "session_not_found", "Chat session was not found in this workspace")
        return record

    def _require_file(self, file_id: str) -> FileRecord:
        record = self.db.scalar(
            select(FileRecord).where(
                FileRecord.id == file_id,
                FileRecord.workspace_id == self.workspace_id,
            )
        )
        if record is None:
            raise AppError(404, "file_not_found", "File was not found in this workspace")
        return record

    def _new_session(self, chat_session_id: str, file: FileRecord) -> SandboxSession:
        with _sandbox_capacity_lock, _sandbox_capacity_file_lock(self.settings):
            _enforce_retained_workspace_capacity(
                self.db, self.settings, self.actor_id
            )
            return self._new_session_locked(chat_session_id, file)

    def _new_session_locked(
        self, chat_session_id: str, file: FileRecord
    ) -> SandboxSession:
        manifest_hash = hashlib.sha256(
            f"sandbox-policy-v1:{self.workspace_id}:{chat_session_id}:{file.id}:{file.sha256}".encode()
        ).hexdigest()
        now = utc_now()
        workspace_expires_at, absolute_expires_at = _session_expirations(
            self.settings, now
        )
        session = SandboxSession(
            workspace_id=self.workspace_id,
            owner_user_id=self.actor_id,
            chat_session_id=chat_session_id,
            backend_id=self.backend.backend_id,
            manifest_hash=manifest_hash,
            runtime_kind="python-node",
            lifecycle_state="CREATED",
            status="created",
            resource_limits={
                "wall_time_seconds": self.settings.sandbox_wall_time_seconds,
                "memory_bytes": self.settings.sandbox_memory_bytes,
                "pids_max": self.settings.sandbox_pids_max,
                "disk_bytes": self.settings.sandbox_disk_bytes,
                "output_bytes": self.settings.sandbox_output_bytes,
            },
            network_policy={"capability": "OFFLINE", "mode": "OFFLINE", "allowed_hosts": []},
            last_used_at=now,
            expires_at=workspace_expires_at,
            workspace_expires_at=workspace_expires_at,
            absolute_expires_at=absolute_expires_at,
        )
        self.db.add(session)
        self.db.flush()
        session.workspace_relative_path = _initialize_workspace(
            self.settings, self.actor_id, session.id
        )
        session.lifecycle_state = "COLD"
        # Publish the durable workspace identity before cross-process runtime
        # reservation refreshes this row.
        self.db.commit()
        self.db.refresh(session)
        return session

    def _resolve_session(
        self,
        requested_id: str | None,
        chat_session_id: str,
        file: FileRecord,
    ) -> SandboxSession:
        if requested_id is None:
            return self._new_session(chat_session_id, file)
        session = self.get_session(requested_id)
        if session.chat_session_id != chat_session_id:
            raise AppError(
                409,
                "sandbox_session_scope_mismatch",
                "A sandbox session cannot be reused by a different chat session",
            )
        if session.status != "ready" or not session.backend_session_ref:
            raise AppError(409, "sandbox_session_not_ready", "Sandbox session is not reusable")
        expires_at = session.expires_at
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if expires_at <= utc_now():
            raise AppError(409, "sandbox_session_expired", "Sandbox session has expired")
        return session

    def extract_legacy_doc(self, file: FileRecord) -> dict[str, Any]:
        """Extract legacy Word text through the fixed network-disabled runner."""

        capability = self.backend.probe()
        if not capability.available or "legacy_doc_extract" not in capability.capabilities:
            raise SandboxBackendUnavailable(
                capability.reason or "The isolated antiword parser is unavailable"
            )
        sandbox_session_id = f"doc-{new_id()}"
        workspace_relative_path = _initialize_workspace(
            self.settings, self.actor_id, sandbox_session_id
        )
        handle: SandboxSessionHandle | None = None
        try:
            handle = self.backend.create(
                SandboxCreateSpec(
                    session_id=sandbox_session_id,
                    image_ref=resolve_sandbox_image(self.settings) or "",
                    memory_bytes=self.settings.sandbox_memory_bytes,
                    memory_swap_bytes=self.settings.sandbox_memory_swap_bytes,
                    cpu_count=self.settings.sandbox_cpu_count,
                    pids_max=self.settings.sandbox_pids_max,
                    disk_bytes=self.settings.sandbox_disk_bytes,
                    workspace_path=str(
                        _sandbox_workspace_path(self.settings, workspace_relative_path)
                    ),
                    runtime_kind="python-node",
                    workspace_key=workspace_relative_path,
                )
            )
            raw = self.storage.read_bytes(
                file.object_key,
                limit_bytes=self.settings.max_document_parse_bytes,
            )
            input_path = f"input/{file.id}.bin"
            output_path = f"output/{sandbox_session_id}.json"
            self.backend.write(handle, input_path, raw)
            result = self.backend.exec_fixed(
                handle,
                (
                    "python",
                    "/opt/learngraph/runner.py",
                    "--task",
                    "extract_legacy_doc",
                    "--input",
                    input_path,
                    "--output",
                    output_path,
                ),
                timeout_seconds=self.settings.sandbox_wall_time_seconds,
                output_limit=self.settings.sandbox_output_bytes,
            )
            if result.truncated:
                raise SandboxOutputLimitExceeded(
                    "Sandbox output exceeded the configured host-side limit"
                )
            if result.timed_out:
                raise SandboxBackendError("The isolated antiword parser timed out")
            if result.exit_code != 0:
                detail = result.stderr.decode("utf-8", errors="replace").strip()[:2_000]
                raise SandboxBackendError(
                    f"The isolated antiword parser failed: {detail or result.exit_code}"
                )
            artifact = json.loads(
                self.backend.read(
                    handle,
                    output_path,
                    self.settings.sandbox_output_bytes,
                )
            )
            if (
                not isinstance(artifact, dict)
                or artifact.get("schema_version") != "1.0"
                or artifact.get("sha256") != file.sha256
                or not isinstance(artifact.get("text"), str)
                or not artifact["text"].strip()
            ):
                raise SandboxBackendError(
                    "The isolated antiword parser returned an invalid artifact"
                )
            return artifact
        finally:
            if handle is not None:
                try:
                    self.backend.delete(handle)
                except Exception:
                    logger.exception(
                        "Failed to clean isolated document parser %s",
                        sandbox_session_id,
                    )
            shutil.rmtree(
                _sandbox_workspace_path(self.settings, workspace_relative_path),
                ignore_errors=True,
            )

    def office_pdf_preview(self, file: FileRecord) -> bytes:
        """Run the fixed Office PDF converter offline and always remove its runtime."""
        capability = self.backend.probe()
        if not capability.available or "office_pdf_preview" not in capability.capabilities:
            raise SandboxBackendUnavailable("Office preview requires the updated sandbox image with LibreOffice")
        sandbox_id = f"preview-{new_id()}"
        workspace_key = _initialize_workspace(self.settings, self.actor_id, sandbox_id)
        handle: SandboxSessionHandle | None = None
        try:
            handle = self.backend.create(SandboxCreateSpec(
                session_id=sandbox_id,
                image_ref=resolve_sandbox_image(self.settings) or "",
                memory_bytes=self.settings.sandbox_memory_bytes,
                memory_swap_bytes=self.settings.sandbox_memory_swap_bytes,
                cpu_count=self.settings.sandbox_cpu_count,
                pids_max=self.settings.sandbox_pids_max,
                disk_bytes=self.settings.sandbox_disk_bytes,
                workspace_path=str(_sandbox_workspace_path(self.settings, workspace_key)),
                workspace_key=workspace_key,
                runtime_kind="python-node",
            ))
            source = f"input/source{Path(file.original_name).suffix.casefold()}"
            target = "output/preview.pdf"
            self.backend.write(handle, source, self.storage.read_bytes(
                file.object_key, limit_bytes=self.settings.max_document_parse_bytes,
            ))
            result = self.backend.exec_fixed(
                handle,
                ("python", "/opt/learngraph/runner.py", "--task", "office_pdf_preview", "--input", source, "--output", target),
                timeout_seconds=min(self.settings.sandbox_wall_time_seconds, 160),
                output_limit=min(self.settings.sandbox_output_bytes, 64 * 1024),
            )
            if result.exit_code or result.timed_out or result.truncated:
                if (
                    result.exit_code == 2
                    and b"invalid choice: 'office_pdf_preview'" in result.stderr
                ) or (
                    b"FileNotFoundError" in result.stderr
                    and b"/usr/bin/libreoffice" in result.stderr
                ):
                    raise SandboxBackendUnavailable("Office preview requires an updated sandbox runner with LibreOffice")
                raise SandboxBackendError("Office preview conversion failed; rebuild the sandbox image if LibreOffice is missing")
            payload = self.backend.read(handle, target, self.settings.max_document_parse_bytes)
            if not payload.startswith(b"%PDF-"):
                raise SandboxBackendError("Office converter returned an invalid PDF")
            return payload
        finally:
            if handle is not None:
                try:
                    self.backend.delete(handle)
                except Exception:
                    logger.exception("Failed to clean Office preview sandbox %s", sandbox_id)
            shutil.rmtree(_sandbox_workspace_path(self.settings, workspace_key), ignore_errors=True)

    def create_task(
        self,
        payload: SandboxTaskCreateRequest,
        *,
        idempotency_key: str | None,
    ) -> SandboxTask:
        self._require_chat_session(payload.chat_session_id)
        file = self._require_file(payload.file_id)
        key_hash = hashlib.sha256(idempotency_key.encode()).hexdigest() if idempotency_key else None
        if key_hash:
            existing = self.db.scalar(
                select(SandboxTask).where(
                    SandboxTask.workspace_id == self.workspace_id,
                    SandboxTask.owner_user_id == self.actor_id,
                    SandboxTask.idempotency_key_hash == key_hash,
                )
            )
            if existing is not None:
                if (
                    existing.chat_session_id != payload.chat_session_id
                    or existing.file_id != payload.file_id
                    or existing.task_type != payload.task_type
                ):
                    raise AppError(
                        409,
                        "idempotency_key_conflict",
                        "The sandbox idempotency key was already used for a different task",
                    )
                return existing
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id, file)
        task = SandboxTask(
            workspace_id=self.workspace_id,
            owner_user_id=self.actor_id,
            sandbox_session_id=session.id,
            chat_session_id=payload.chat_session_id,
            file_id=file.id,
            task_type=payload.task_type,
            output_format=payload.output_format,
            idempotency_key_hash=key_hash,
            status="created",
        )
        self.db.add(task)
        self.db.flush()
        argv = (
            "python",
            "/opt/learngraph/runner.py",
            "--task",
            payload.task_type,
            "--input",
            f"input/{file.id}.bin",
            "--output",
            f"output/{task.id}.json",
        )
        execution = SandboxExecution(
            workspace_id=self.workspace_id,
            sandbox_session_id=session.id,
            task_id=task.id,
            attempt_no=1,
            argv_digest=hashlib.sha256("\0".join(argv).encode()).hexdigest(),
            argv_redacted=["python", "/opt/learngraph/runner.py", "--task", payload.task_type],
            cwd_relative=".",
            status="created",
        )
        self.db.add(execution)
        self.db.commit()
        capability = self.backend.probe()
        if not capability.available:
            return self._fail_task(
                task,
                session,
                execution,
                "sandbox_backend_unavailable",
                capability.reason or "Sandbox backend is unavailable",
            )
        handle: SandboxSessionHandle | None = None
        try:
            if session.backend_session_ref:
                handle = self.backend.resume(session.id, session.backend_session_ref)
            else:
                with _sandbox_capacity_lock, _sandbox_capacity_file_lock(self.settings):
                    self.db.refresh(session)
                    if session.backend_session_ref:
                        handle = self.backend.resume(
                            session.id, session.backend_session_ref
                        )
                    else:
                        _enforce_sandbox_capacity(
                            self.db,
                            self.settings,
                            self.actor_id,
                            session,
                            self.backend,
                        )
                        session.lifecycle_state = "STARTING"
                        session.runtime_started_at = utc_now()
                        session.runtime_last_used_at = session.runtime_started_at
                        self.db.commit()
                        egress_envelope = self._egress_envelope()
                        try:
                            handle = self.backend.create(
                                SandboxCreateSpec(
                                session_id=session.id,
                                image_ref=resolve_sandbox_image(self.settings) or "",
                                memory_bytes=self.settings.sandbox_memory_bytes,
                                memory_swap_bytes=self.settings.sandbox_memory_swap_bytes,
                                cpu_count=self.settings.sandbox_cpu_count,
                                pids_max=self.settings.sandbox_pids_max,
                                disk_bytes=self.settings.sandbox_disk_bytes,
                                workspace_path=str(
                                    _sandbox_workspace_path(
                                        self.settings, session.workspace_relative_path
                                    )
                                ),
                                runtime_kind=session.runtime_kind,
                                egress=egress_envelope,
                                workspace_key=session.workspace_relative_path or session.id,
                                )
                            )
                            session.backend_session_ref = handle.backend_ref
                            session.network_policy = _effective_network_policy(egress_envelope)
                            self.db.commit()
                        except Exception:
                            session.lifecycle_state = "COLD"
                            session.backend_session_ref = None
                            self.db.commit()
                            raise
            session.status = "running"
            session.lifecycle_state = "RUNNING"
            task.status = "running"
            execution.status = "running"
            self.db.commit()
            raw = self.storage.read_bytes(file.object_key, limit_bytes=self.settings.max_document_parse_bytes)
            self.backend.write(handle, f"input/{file.id}.bin", raw)
            result = self.backend.exec_fixed(
                handle,
                argv,
                timeout_seconds=self.settings.sandbox_wall_time_seconds,
                output_limit=self.settings.sandbox_output_bytes,
            )
            execution.exit_code = result.exit_code
            execution.timed_out = result.timed_out
            execution.latency_ms = result.latency_ms
            execution.truncated = result.truncated
            execution.stdout_summary = result.stdout.decode("utf-8", errors="replace")[:2_000]
            execution.stderr_summary = result.stderr.decode("utf-8", errors="replace")[:2_000]
            if result.truncated:
                raise SandboxOutputLimitExceeded(
                    "Sandbox output exceeded the configured host-side limit"
                )
            if result.timed_out:
                return self._fail_task(task, session, execution, "sandbox_timeout", "Sandbox task timed out")
            if result.exit_code != 0:
                return self._fail_task(task, session, execution, "sandbox_runner_failed", "Sandbox runner failed")
            artifact_bytes = self.backend.read(
                handle,
                f"output/{task.id}.json",
                self.settings.sandbox_output_bytes,
            )
            artifact = json.loads(artifact_bytes)
            if not isinstance(artifact, dict) or artifact.get("schema_version") != "1.0":
                raise SandboxBackendError("Sandbox output failed schema validation")
            if artifact.get("sha256") != file.sha256:
                raise SandboxBackendError("Sandbox output does not match the authorized input hash")
            task.artifact_json = artifact
            task.status = "completed"
            execution.status = "completed"
            session.status = "ready"
            session.last_used_at = utc_now()
            session.runtime_last_used_at = session.last_used_at
            session.lifecycle_state = "WARM_IDLE"
            self.audit.record(
                actor_id=self.actor_id,
                action="sandbox.task.completed",
                resource_type="sandbox_task",
                resource_id=task.id,
                details={
                    "sandbox_session_id": session.id,
                    "chat_session_id": session.chat_session_id,
                    "file_id": file.id,
                    "task_type": task.task_type,
                    "network_mode": "none",
                },
            )
            self.db.commit()
            self.db.refresh(task)
            return task
        except (SandboxBackendUnavailable, SandboxBackendError, ValueError, json.JSONDecodeError) as exc:
            return self._fail_task(
                task,
                session,
                execution,
                "sandbox_execution_failed",
                "Sandbox execution failed; inspect the execution record for the error class",
                type(exc).__name__,
            )

    def _fail_task(
        self,
        task: SandboxTask,
        session: SandboxSession,
        execution: SandboxExecution,
        error_class: str,
        message: str,
        internal_class: str | None = None,
    ) -> SandboxTask:
        task.status = "failed"
        task.error_class = error_class
        task.error_message = message
        execution.status = "failed"
        execution.error_class = internal_class or error_class
        session.status = "failed"
        session.runtime_last_used_at = utc_now()
        if error_class == "sandbox_timeout":
            if session.backend_session_ref:
                try:
                    self.backend.delete(
                        SandboxSessionHandle(
                            session.id, session.backend_session_ref
                        )
                    )
                    session.backend_session_ref = None
                except SandboxBackendError:
                    logger.exception("Failed to remove timed-out fixed-task container")
            session.lifecycle_state = "COLD"
        else:
            session.lifecycle_state = (
                "WARM_IDLE" if session.backend_session_ref else "COLD"
            )
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.task.failed",
            resource_type="sandbox_task",
            resource_id=task.id,
            outcome="failed",
            details={"error_class": error_class, "sandbox_session_id": session.id},
        )
        self.db.commit()
        self.db.refresh(task)
        return task

    def cancel(self, task_id: str) -> SandboxTask:
        task = self.get_task(task_id)
        if task.status in {"completed", "failed", "cancelled"}:
            return task
        session = self.get_session(task.sandbox_session_id)
        if session.backend_session_ref:
            try:
                self.backend.stop(SandboxSessionHandle(session.id, session.backend_session_ref))
            except SandboxBackendError as exc:
                raise AppError(502, "sandbox_cancel_failed", "Sandbox cancellation failed") from exc
        task.status = "cancelled"
        session.status = "stopped"
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.task.cancelled",
            resource_type="sandbox_task",
            resource_id=task.id,
        )
        self.db.commit()
        self.db.refresh(task)
        return task

    def _shared_instance_for_session(
        self, session: SandboxSession
    ) -> SandboxInstance | None:
        """Return the pooled instance that owns this session's backend ref.

        SandboxTaskService creates per-session containers even when Agent
        instance pooling is enabled. The setting alone therefore cannot tell
        whether this session points at a shared instance.
        """
        if (
            (session.backend_id or "docker") != "sandboxd"
            or not session.backend_session_ref
        ):
            return None
        return self.db.scalar(
            select(SandboxInstance).where(
                SandboxInstance.backend_resource_ref == session.backend_session_ref
            )
        )

    def cleanup(self, session_id: str, *, include_all: bool = False) -> SandboxSession:
        session = self.get_session(session_id, include_all=include_all)
        if session.cleanup_status == "cleaned":
            return session
        session.cleanup_status = "running"
        self.db.commit()
        if session.backend_session_ref:
            if self._shared_instance_for_session(session) is None:
                try:
                    get_sandbox_backend_registry().for_backend_id(
                        session.backend_id, self.settings, session.runtime_kind
                    ).delete(
                        SandboxSessionHandle(session.id, session.backend_session_ref)
                    )
                except SandboxBackendError as exc:
                    session.cleanup_status = "cleanup_blocked"
                    session.cleanup_error_class = type(exc).__name__
                    self.db.commit()
                    raise AppError(502, "sandbox_cleanup_failed", "Sandbox cleanup failed and is pending retry") from exc
            # A pooled Agent session only borrows the instance. Its running
            # command owns the active-execution lease, which is released by
            # SandboxAgentWorkspaceService when that command exits.
        if session.workspace_relative_path:
            workspace_path = _sandbox_workspace_path(
                self.settings, session.workspace_relative_path
            )
            if workspace_path.exists():
                shutil.rmtree(workspace_path)
        session.status = "deleted"
        session.lifecycle_state = "EXPIRED"
        session.cleanup_status = "cleaned"
        session.backend_session_ref = None
        session.cleanup_error_class = None
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.session.cleaned",
            resource_type="sandbox_session",
            resource_id=session.id,
        )
        self.db.commit()
        self.db.refresh(session)
        return session


AGENT_SANDBOX_POLICY_REVISION = "sandbox-agent-v2-runtime-profiles"
_AGENT_SECRET_OUTPUT = re.compile(
    r"(?i)(?:\b(?:as_sk|sk)_[a-z0-9_-]{8,}\b|"
    r"\b(?:authorization|api[_-]?key|token|password)\s*[:=]\s*[^\s,;]+)"
)
_AGENT_SECRET_ARGUMENT_FLAGS = frozenset(
    {
        "--api-key",
        "--apikey",
        "--token",
        "--password",
        "--secret",
        "-p",
    }
)


def _redact_agent_text(value: str, *, limit: int = 2_000) -> str:
    """Keep useful command diagnostics without persisting likely credentials."""

    clipped = value[:limit]
    return _AGENT_SECRET_OUTPUT.sub("[REDACTED]", clipped)


def _redacted_agent_argv(argv: tuple[str, ...]) -> list[str]:
    result: list[str] = []
    redact_next = False
    for item in argv:
        if redact_next:
            result.append("[REDACTED]")
            redact_next = False
            continue
        lowered = item.casefold()
        if lowered in _AGENT_SECRET_ARGUMENT_FLAGS:
            result.append(item)
            redact_next = True
            continue
        if any(marker in lowered for marker in ("api_key=", "apikey=", "token=", "password=")):
            result.append("[REDACTED]")
            continue
        result.append(_redact_agent_text(item, limit=512))
    return result


class SandboxAgentWorkspaceService(SandboxToolkitMixin):
    """Persisted, shell-free Agent workspace operations over a hardened backend.

    The service deliberately owns only the execution boundary.  Agent planning
    and business-domain tools stay in Chat/MCP services.  A caller must make a
    separate authorization decision before using ``execute_agent_tool``; HTTP
    routes enforce ``workspace.manage`` directly.

    The extended tool set (bash / todo / patch / git / search / fetch /
    subagent / skills / notebook) lives in :class:`SandboxToolkitMixin`.
    """

    def __init__(
        self,
        db: Session,
        workspace_id: str,
        actor_id: str,
        settings: Settings,
        *,
        workspace: Workspace | None = None,
        principal: Principal | None = None,
        backend: SandboxBackendPort | None = None,
    ) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = settings
        self.workspace = workspace
        self.principal = principal
        self.audit = AuditRepository(db, workspace_id)
        self.backend = backend or get_sandbox_backend_registry().default(settings)
        self.workspace_files = SessionWorkspaceService(db, workspace_id, actor_id, settings)
        self.authz = SandboxAuthorizationService(db, workspace_id, actor_id)
        self._verified_pooled_handles: dict[tuple[str, str, str], SandboxSessionHandle] = {}

    def _egress_envelope(self) -> dict[str, Any] | None:
        """Build the reviewed outbound-egress reference for an Agent sandbox.

        Without a valid per-workspace reviewed policy the envelope is ``None``
        and the container stays fully offline.
        """
        if not self.settings.sandbox_egress_enabled:
            return None
        from app.services.egress_approvals import EgressApprovalService
        from app.services.sandbox_network_policy import load_workspace_policy_file

        try:
            EgressApprovalService(
                self.db, self.workspace_id, self.settings
            ).ensure_agent_egress_policy()
        except Exception:
            logger.exception(
                "agent egress policy refresh failed for agent workspace %s",
                self.workspace_id,
            )
        policy = load_workspace_policy_file(
            self.settings.sandbox_egress_policy_dir, self.workspace_id
        )
        if policy is None:
            return None
        return {
            "policy_digest": policy.digest,
            "capability": policy.capability.value,
            "network": self.settings.sandbox_egress_network,
            "proxy_url": self.settings.sandbox_egress_proxy_url,
        }

    def _require_chat_session(self, session_id: str) -> ChatSession:
        record = self.db.scalar(
            select(ChatSession).where(
                ChatSession.id == session_id,
                ChatSession.workspace_id == self.workspace_id,
            )
        )
        if record is None:
            raise AppError(404, "session_not_found", "Chat session was not found in this workspace")
        if self.workspace is not None and self.principal is not None:
            if self.workspace.id != self.workspace_id or not AuthorizationService(
                self.db, self.principal
            ).can_access_resource(self.workspace, "session", session_id, "write"):
                raise AppError(404, "session_not_found", "Chat session was not found in this workspace")
        return record

    def _get_session(self, sandbox_session_id: str) -> SandboxSession:
        session = self.db.scalar(
            select(SandboxSession).where(
                SandboxSession.id == sandbox_session_id,
                SandboxSession.workspace_id == self.workspace_id,
                SandboxSession.owner_user_id == self.actor_id,
            )
        )
        if session is None:
            raise AppError(404, "sandbox_session_not_found", "Sandbox session was not found")
        if session.policy_revision != AGENT_SANDBOX_POLICY_REVISION:
            raise AppError(
                409,
                "sandbox_agent_session_required",
                "The selected sandbox session is not an Agent workspace session",
            )
        return session

    def get_command(self, command_id: str) -> SandboxAgentCommand:
        command = self.db.scalar(
            select(SandboxAgentCommand).where(
                SandboxAgentCommand.id == command_id,
                SandboxAgentCommand.workspace_id == self.workspace_id,
                SandboxAgentCommand.owner_user_id == self.actor_id,
            )
        )
        if command is None:
            raise AppError(404, "sandbox_agent_command_not_found", "Sandbox Agent command was not found")
        return command

    def list_commands(self, chat_session_id: str | None = None) -> list[SandboxAgentCommand]:
        statement = select(SandboxAgentCommand).where(
            SandboxAgentCommand.workspace_id == self.workspace_id,
            SandboxAgentCommand.owner_user_id == self.actor_id,
        )
        if chat_session_id is not None:
            self._require_chat_session(chat_session_id)
            statement = statement.where(SandboxAgentCommand.chat_session_id == chat_session_id)
        return list(self.db.scalars(statement.order_by(SandboxAgentCommand.created_at.desc())).all())

    def _new_session(
        self, chat_session_id: str, runtime_kind: str = "python-node"
    ) -> SandboxSession:
        with _sandbox_capacity_lock, _sandbox_capacity_file_lock(self.settings):
            _enforce_retained_workspace_capacity(
                self.db, self.settings, self.actor_id
            )
            return self._new_session_locked(chat_session_id, runtime_kind)

    def _new_session_locked(
        self, chat_session_id: str, runtime_kind: str
    ) -> SandboxSession:
        now = utc_now()
        workspace_expires_at, absolute_expires_at = _session_expirations(
            self.settings, now
        )
        manifest_hash = hashlib.sha256(
            f"{AGENT_SANDBOX_POLICY_REVISION}:{self.workspace_id}:{chat_session_id}:{self.actor_id}".encode()
        ).hexdigest()
        session = SandboxSession(
            workspace_id=self.workspace_id,
            owner_user_id=self.actor_id,
            chat_session_id=chat_session_id,
            backend_id=self.backend.backend_id,
            manifest_hash=manifest_hash,
            policy_revision=AGENT_SANDBOX_POLICY_REVISION,
            runtime_kind=runtime_kind,
            lifecycle_state="CREATED",
            status="created",
            resource_limits={
                "wall_time_seconds": self.settings.sandbox_wall_time_seconds,
                "memory_bytes": self.settings.sandbox_memory_bytes,
                "pids_max": self.settings.sandbox_pids_max,
                "disk_bytes": self.settings.sandbox_disk_bytes,
                "output_bytes": self.settings.sandbox_output_bytes,
                "agent_file_bytes": self.settings.sandbox_agent_file_bytes,
            },
            network_policy={"capability": "OFFLINE", "mode": "OFFLINE", "allowed_hosts": []},
            last_used_at=now,
            expires_at=workspace_expires_at,
            workspace_expires_at=workspace_expires_at,
            absolute_expires_at=absolute_expires_at,
        )
        self.db.add(session)
        self.db.flush()
        session.workspace_relative_path = _initialize_workspace(
            self.settings, self.actor_id, session.id
        )
        session.lifecycle_state = "COLD"
        # Publish the workspace identity before the runtime reservation path
        # refreshes this row under the deployment lock.
        self.db.commit()
        self.db.refresh(session)
        return session

    @staticmethod
    def _not_expired(session: SandboxSession) -> bool:
        expires_at = session.expires_at
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        return expires_at > utc_now()

    def _resolve_session(
        self,
        sandbox_session_id: str | None,
        chat_session_id: str,
        runtime_kind: str = "python-node",
    ) -> SandboxSession:
        self._require_chat_session(chat_session_id)
        from app.services.session_file_scope import resolve_session_file_scope

        scope = resolve_session_file_scope(self.db, self.workspace_id, chat_session_id)
        if sandbox_session_id is not None:
            session = self._get_session(sandbox_session_id)
            if session.chat_session_id not in scope.session_ids:
                raise AppError(
                    409,
                    "sandbox_session_scope_mismatch",
                    "A sandbox session cannot be reused outside its file directory",
                )
            if not self._not_expired(session):
                raise AppError(409, "sandbox_session_expired", "Sandbox session has expired")
            if session.cleanup_status == "cleaned" or session.status in {"deleted", "stopped"}:
                raise AppError(409, "sandbox_session_not_ready", "Sandbox session is not reusable")
            return session

        existing = self.db.scalar(
            select(SandboxSession)
            .where(
                SandboxSession.workspace_id == self.workspace_id,
                SandboxSession.owner_user_id == self.actor_id,
                SandboxSession.chat_session_id.in_(scope.session_ids),
                SandboxSession.policy_revision == AGENT_SANDBOX_POLICY_REVISION,
                SandboxSession.runtime_kind == runtime_kind,
                SandboxSession.status == "ready",
                SandboxSession.cleanup_status != "cleaned",
            )
            .order_by(SandboxSession.last_used_at.desc())
        )
        if existing is not None and self._not_expired(existing):
            return existing
        return self._new_session(chat_session_id, runtime_kind)

    def _runtime_backend(self, session: SandboxSession):
        return get_sandbox_backend_registry().for_backend_id(
            session.backend_id, self.settings, session.runtime_kind
        )

    def _ensure_runtime_capacity(self, session: SandboxSession, reuse_instance_id: str | None = None) -> None:
        _enforce_sandbox_capacity(
            self.db,
            self.settings,
            self.actor_id,
            session,
            self._runtime_backend(session),
            reuse_instance_id=reuse_instance_id,
        )

    # ── execution-pool instance reuse (design doc §3.1, §5) ─────────────

    def _chat_workspace_key(self, chat_session_id: str) -> str:
        """Stable, opaque project/family directory key inside a shared instance."""
        from app.services.session_file_scope import resolve_session_file_scope

        scope = resolve_session_file_scope(self.db, self.workspace_id, chat_session_id)
        digest = hashlib.sha256(
            f"{self.workspace_id}:{scope.key}".encode("utf-8")
        ).hexdigest()
        return digest[:20]

    def _pooling_enabled(self, session: SandboxSession) -> bool:
        return bool(
            self.settings.sandbox_instance_pooling_enabled
            and (session.backend_id or "docker") == "sandboxd"
        )

    def _container_prefix(self, chat_session_id: str) -> str:
        return f"sessions/{self._chat_workspace_key(chat_session_id)}"

    def _container_path(self, chat_session_id: str, path: str) -> str:
        return f"{self._container_prefix(chat_session_id)}/{path.lstrip('/')}"

    def _acquire_instance(self, runtime_kind: str) -> SandboxInstance:
        # Only selection and insertion are serialized. Docker startup runs outside this lock.
        with _sandbox_capacity_lock, _sandbox_capacity_file_lock(self.settings):
            if self.db.get_bind().dialect.name == 'postgresql':
                from app.domain.models import User
                self.db.execute(select(User.id).where(User.id == self.actor_id).with_for_update())
            return self._select_instance(runtime_kind, getattr(self, '_preferred_ref', None))

    def _select_instance(self, runtime_kind, preferred_ref):
        from app.services.sandbox_scheduler import instance_envelope
        active_states = ('PROVISIONING', 'READY', 'BUSY', 'SATURATED', 'SUSPENDING')
        scope = (SandboxInstance.workspace_id == self.workspace_id,
                 SandboxInstance.owner_user_id == self.actor_id,
                 SandboxInstance.runtime_profile == runtime_kind)
        if preferred_ref:
            pinned = self.db.scalar(select(SandboxInstance).where(*scope,
                SandboxInstance.backend_resource_ref == preferred_ref,
                SandboxInstance.state.not_in(('DESTROYED', 'ERROR'))))
            if pinned:
                if pinned.state in ('DRAINING', 'SUSPENDING') or pinned.active_executions >= pinned.max_parallel_execs:
                    raise AppError(429, 'sandbox_instance_saturated', 'Waiting for the workspace runtime')
                return pinned
        candidates = self.db.scalars(select(SandboxInstance).where(*scope,
            SandboxInstance.state.in_(('READY', 'BUSY', 'PROVISIONING', 'SUSPENDED')),
            SandboxInstance.active_executions < SandboxInstance.max_parallel_execs)
            .order_by((SandboxInstance.state == 'SUSPENDED').asc(),
                      SandboxInstance.active_executions.desc(), SandboxInstance.created_at))
        vector = getattr(self, '_job_vector', {})
        for candidate in candidates:
            held = list(self.db.scalars(select(SandboxReservation.resource_vector).where(
                SandboxReservation.instance_id == candidate.id, SandboxReservation.status == 'HELD')))
            if not vector or self._fits_instance(candidate, [*held, vector]):
                return candidate
        self._check_instance_quota(active_states)
        from app.services.sandbox_scheduler import effective_max_parallel, workspace_scheduling_policy
        instance = SandboxInstance(
            workspace_id=self.workspace_id,
            owner_user_id=self.actor_id,
            backend_id="sandboxd",
            runtime_profile=runtime_kind,
            state="PROVISIONING",
            resource_envelope=instance_envelope(self.settings, runtime_kind, getattr(self, '_job_vector', {})),
            idle_since=utc_now(),
            max_parallel_execs=effective_max_parallel(
                self.settings, workspace_scheduling_policy(self.db, self.workspace_id)
            ),
            active_executions=0,
        )
        self.db.add(instance)
        self.db.commit()
        self.db.refresh(instance)
        return instance

    def _check_instance_quota(self, active_states):
        from app.services.sandbox_scheduler import effective_max_instances, workspace_scheduling_policy
        policy = workspace_scheduling_policy(self.db, self.workspace_id)
        count = self.db.scalar(select(func.count(SandboxInstance.id)).where(
            SandboxInstance.owner_user_id == self.actor_id, SandboxInstance.state.in_(active_states)))
        if count >= effective_max_instances(self.settings, policy):
            raise AppError(429, 'sandbox_user_concurrency_limit', 'The active sandbox limit has been reached')

    def _fits_instance(self, instance, vectors):
        return (len(vectors) <= instance.max_parallel_execs
                and sum(v.get('cpu', 0) for v in vectors) <= self.settings.sandbox_cpu_count + 1e-8
                and sum(v.get('pids', 0) for v in vectors) <= self.settings.sandbox_pids_max
                and sum(v.get('memory_bytes', 0) for v in vectors) <= self.settings.sandbox_memory_bytes)

    def _release_instance(self, instance_id: str) -> None:
        instance = self.db.get(SandboxInstance, instance_id)
        if instance is None:
            return
        count = SandboxInstance.active_executions
        self.db.execute(update(SandboxInstance).where(SandboxInstance.id == instance_id).values(
            active_executions=case((count > 0, count - 1), else_=0),
            state=case((count <= 1, "READY"), else_="BUSY"),
            idle_since=case((count <= 1, utc_now()), else_=None),
            last_health_check_at=utc_now(),
        ).execution_options(synchronize_session=False))
        from app.services.sandbox_scheduler import wake_capacity_waiters

        wake_capacity_waiters(self.db, instance.owner_user_id)
        self.db.commit()
        self.db.refresh(instance)
        from app.services.sandbox_scheduler import notify_job_change
        notify_job_change()

    def _release_instance_for_session(self, session: SandboxSession) -> None:
        """Release the borrow taken by ``_borrow_instance`` (command runs).

        Pooled sessions point ``backend_session_ref`` at the shared instance's
        resource ref, so the borrow is located through that ref.
        """
        if not self._pooling_enabled(session) or not session.backend_session_ref:
            return
        instance = self.db.scalar(
            select(SandboxInstance).where(
                SandboxInstance.backend_resource_ref == session.backend_session_ref
            )
        )
        if instance is not None:
            self._release_instance(instance.id)

    def _borrow_instance(self, session: SandboxSession, command: SandboxAgentCommand | None = None) -> None:
        """Count one running command on the shared instance (parallelism)."""
        instance = self.db.scalar(
            select(SandboxInstance).where(
                SandboxInstance.backend_resource_ref == session.backend_session_ref
            )
        )
        if instance is None:
            return
        claimed = self.db.execute(update(SandboxInstance).where(
            SandboxInstance.id == instance.id,
            SandboxInstance.active_executions < SandboxInstance.max_parallel_execs,
            SandboxInstance.state.in_(("READY", "BUSY")),
        ).values(active_executions=SandboxInstance.active_executions + 1,
                 state="BUSY", idle_since=None).execution_options(synchronize_session=False))
        if claimed.rowcount != 1:
            self.db.rollback()
            raise AppError(429, "sandbox_instance_saturated", "All execution slots are busy")
        if command is not None:
            command.instance_id = instance.id
        self.db.commit()

    def _bind_capacity(self, instance, session):
        """Bind the pending job to its volume before any slow provisioning RPC."""
        job_id = getattr(self, '_scheduled_job_id', None)
        previous = instance.state
        from app.services.sandbox_thermal import record_use
        usage = record_use(instance, utc_now())
        if previous == 'SUSPENDED':
            self._ensure_runtime_capacity(session)
            if self.db.get_bind().dialect.name == 'postgresql':
                from app.domain.models import User
                self.db.execute(select(User.id).where(User.id == self.actor_id).with_for_update())
        # The conditional write locks the same row as the idle sweeper on both databases.
        locked = self.db.execute(update(SandboxInstance).where(
            SandboxInstance.id == instance.id, SandboxInstance.state == previous,
            SandboxInstance.active_executions < SandboxInstance.max_parallel_execs,
        ).values(idle_since=case((SandboxInstance.active_executions == 0, utc_now()), else_=None))
            .execution_options(synchronize_session=False))
        if not locked.rowcount:
            self.db.rollback()
            raise AppError(429, 'sandbox_instance_saturated', 'Instance changed during admission')
        self.db.refresh(instance)
        instance.observed_metrics = usage
        if previous == 'SUSPENDED':
            self._check_instance_quota(('PROVISIONING', 'READY', 'BUSY', 'SATURATED', 'SUSPENDING'))
            instance.state = 'PROVISIONING'
        held = list(self.db.scalars(select(SandboxReservation).where(
            SandboxReservation.instance_id == instance.id, SandboxReservation.status == 'HELD')))
        if job_id:
            reservation = self.db.scalar(select(SandboxReservation).where(
                SandboxReservation.job_id == job_id, SandboxReservation.status.in_(('PENDING', 'HELD')),
                SandboxReservation.expires_at > utc_now()).order_by(SandboxReservation.created_at.desc()))
            if not reservation:
                self.db.rollback()
                raise AppError(429, 'sandbox_instance_saturated', 'Reservation expired')
            reservation.status = 'HELD'
            reservation.instance_id = instance.id
            reservation.generation = instance.generation
            if reservation not in held:
                held.append(reservation)
        totals = {name: sum(row.resource_vector.get(name, 0) for row in held)
                  for name in ('cpu', 'pids', 'memory_bytes')}
        if not self._fits_instance(instance, [row.resource_vector for row in held]):
            self.db.rollback()
            raise AppError(429, 'sandbox_instance_saturated', 'Waiting for resources on the instance')
        self.db.commit()
        return totals

    def _grow_instance(self, instance, backend, handle, totals):
        from app.services.sandbox_scheduler import instance_envelope
        if not any(totals.values()):
            return
        current = instance.resource_envelope or {}
        target = instance_envelope(self.settings, instance.runtime_profile, totals)
        memory = current.get('memory_bytes', self.settings.sandbox_memory_bytes)
        cpu = current.get('cpu_request', self.settings.sandbox_cpu_count)
        if target['memory_bytes'] <= memory and target['cpu_request'] <= cpu:
            return
        if not callable(getattr(backend, 'grow', None)):
            return
        target['memory_bytes'] = max(target['memory_bytes'], memory)
        target['cpu_request'] = max(target['cpu_request'], cpu)
        backend.grow(handle, target['memory_bytes'], target['cpu_request'])
        instance.resource_envelope = {**current, **target}
        self.db.commit()

    def _ensure_pooled_backend_session(
        self, session: SandboxSession, backend
    ) -> SandboxSessionHandle:
        """Run a chat execution on the user's shared warm instance.

        Chat workspaces are isolated by a ``sessions/{chat_key}`` directory
        prefix inside the instance container (same-user chats are NOT security
        boundaries — the prefix prevents file pollution only).
        """
        job = self.db.get(SandboxJob, self._scheduled_job_id) if getattr(self, '_scheduled_job_id', None) else None
        self._job_vector = job.request_vector if job else {}
        self._preferred_ref = session.backend_session_ref
        instance = self._acquire_instance(session.runtime_kind)
        # Striped per-instance locks bound the number of lock files across restarts.
        stripe = hashlib.sha256(instance.id.encode()).hexdigest()[:3]
        self.db.commit()
        with InterProcessFileLock(_sandbox_workspace_root(self.settings) / '.locks' / stripe):
            self.db.refresh(instance)
            if instance.state not in ('PROVISIONING', 'READY', 'BUSY', 'SUSPENDED'):
                raise AppError(429, 'sandbox_instance_saturated', 'Instance is being reclaimed')
            sleeping = instance.state == 'SUSPENDED'
            totals = self._bind_capacity(instance, session)
            try:
                handle = self._attach_instance(instance, session, backend)
                self._grow_instance(instance, backend, handle, totals)
                return handle
            finally:
                if sleeping and instance.state == 'PROVISIONING':
                    instance.state = 'SUSPENDED'
                    self.db.commit()

    def _attach_instance(self, instance, session, backend):
        desired_egress = self._egress_envelope()
        desired_network_policy = _effective_network_policy(desired_egress)
        if instance.backend_resource_ref:
            try:
                recorded_network_policy = (instance.resource_envelope or {}).get(
                    "network_policy"
                )
                if recorded_network_policy == desired_network_policy:
                    cache_key = (
                        session.id,
                        instance.backend_resource_ref,
                        session.chat_session_id,
                    )
                    verified_cache = getattr(self, "_verified_pooled_handles", None)
                    if verified_cache is None:
                        verified_cache = {}
                        self._verified_pooled_handles = verified_cache
                    cached_handle = verified_cache.get(cache_key)
                    if (
                        cached_handle is not None and instance.state in ("READY", "BUSY")
                        and session.backend_session_ref == instance.backend_resource_ref
                    ):
                        return cached_handle
                    resume_started = time.monotonic()
                    prepare = getattr(backend, 'prepare_workspace', None)
                    if callable(prepare):
                        handle = prepare(instance.id, instance.backend_resource_ref, self._container_prefix(session.chat_session_id))
                    else:
                        handle = backend.resume(instance.id, instance.backend_resource_ref)
                    if instance.state == 'PROVISIONING':
                        instance.observed_metrics = {**(instance.observed_metrics or {}),
                            'resume_ms': round(1000 * (time.monotonic() - resume_started))}
                        instance.state = 'READY'
                        instance.idle_since = utc_now()
                    session.backend_session_ref = instance.backend_resource_ref
                    session.network_policy = desired_network_policy
                    self.db.commit()
                    if callable(prepare):
                        self._sync_chat_workspace_inputs(backend, handle, session.chat_session_id, pooled=True)
                    else:
                        self._ensure_chat_dir(backend, handle, session.chat_session_id, pooled=True)
                    verified_cache[cache_key] = handle
                    return handle
                # The workspace egress switch changed while this pooled
                # instance was warm. Its container network is immutable, so
                # discard it and create a new one with the current envelope.
                if instance.active_executions:
                    raise AppError(429, "sandbox_instance_saturated", "Waiting for running commands before rotating the runtime")
                backend.delete(
                    SandboxSessionHandle(instance.id, instance.backend_resource_ref)
                )
                self._detach_retired_instance_sessions(instance.backend_resource_ref)
                instance.backend_resource_ref = None
                instance.resource_envelope = {
                    **(instance.resource_envelope or {}),
                    "network_policy": desired_network_policy,
                }
                instance.state = "PROVISIONING"
                self.db.commit()
            except SandboxBackendUnavailable:
                raise
            except SandboxBackendError:
                self._detach_retired_instance_sessions(instance.backend_resource_ref)
                instance.backend_resource_ref = None
                instance.state = "PROVISIONING"
                # The capacity-lock path refreshes this row. Commit the retired
                # reference first so refresh cannot resurrect a missing runtime.
                self.db.commit()
        self.db.refresh(instance)
        if instance.backend_resource_ref:
            handle = backend.resume(instance.id, instance.backend_resource_ref)
        else:
            try:
                self._ensure_runtime_capacity(session, reuse_instance_id=instance.id)
            except AppError:
                instance.state = "ERROR"
                self.db.commit()
                raise
            capability = backend.probe()
            if not capability.available:
                instance.state = 'ERROR'
                self.db.commit()
                raise SandboxBackendUnavailable(
                    capability.reason or "Sandbox backend is unavailable"
                )
            image_ref = resolve_sandbox_image_for_runtime(
                self.settings, session.runtime_kind
            )
            instance.state = "PROVISIONING"
            self.db.commit()
            try:
                egress_envelope = desired_egress
                handle = backend.create(
                    SandboxCreateSpec(
                        session_id=instance.id,
                        image_ref=image_ref or "",
                        memory_bytes=instance.resource_envelope.get('memory_bytes', self.settings.sandbox_memory_bytes),
                        memory_swap_bytes=instance.resource_envelope.get('memory_bytes', self.settings.sandbox_memory_bytes)
                        + max(0, self.settings.sandbox_memory_swap_bytes - self.settings.sandbox_memory_bytes),
                        cpu_request=instance.resource_envelope.get('cpu_request'),
                        cpu_count=self.settings.sandbox_cpu_count,
                        pids_max=self.settings.sandbox_pids_max,
                        disk_bytes=self.settings.sandbox_disk_bytes,
                        workspace_path=str(
                            _sandbox_workspace_path(
                                self.settings, f"{self.actor_id}/{instance.id}"
                            )
                        ),
                        runtime_kind=session.runtime_kind,
                        egress=egress_envelope,
                        workspace_key=instance.id,
                    )
                )
                instance.backend_resource_ref = handle.backend_ref
                instance.resource_envelope = {
                    **(instance.resource_envelope or {}),
                    "network_policy": _effective_network_policy(egress_envelope),
                }
                instance.idle_since = utc_now()
                instance.state = "READY"
                instance.expires_at = utc_now() + timedelta(
                    seconds=self.settings.sandbox_workspace_absolute_ttl_seconds
                )
                self.db.commit()
            except Exception:
                instance.state = "ERROR"
                instance.cleanup_status = "cleanup_blocked"
                self.db.commit()
                raise
        session.backend_session_ref = handle.backend_ref
        session.network_policy = (instance.resource_envelope or {}).get(
            "network_policy", session.network_policy
        )
        session.lifecycle_state = "RUNNING"
        session.runtime_started_at = utc_now()
        session.runtime_last_used_at = utc_now()
        session.status = "ready"
        self.db.commit()
        self._ensure_chat_dir(backend, handle, session.chat_session_id, pooled=True)
        if instance.backend_resource_ref:
            verified_cache = getattr(self, "_verified_pooled_handles", None)
            if verified_cache is None:
                verified_cache = {}
                self._verified_pooled_handles = verified_cache
            verified_cache[
                (session.id, instance.backend_resource_ref, session.chat_session_id)
            ] = handle
        return handle

    def _detach_retired_instance_sessions(self, backend_ref: str | None) -> None:
        if backend_ref:
            self.db.execute(update(SandboxSession).where(
                SandboxSession.workspace_id == self.workspace_id,
                SandboxSession.owner_user_id == self.actor_id,
                SandboxSession.backend_session_ref == backend_ref,
            ).values(backend_session_ref=None, lifecycle_state="COLD")
                .execution_options(synchronize_session=False))

    def _ensure_chat_dir(
        self,
        backend,
        handle: SandboxSessionHandle,
        chat_session_id: str,
        *,
        pooled: bool,
    ) -> None:
        """Create chat dirs and restore durable inputs into the runtime.

        Chat attachments are authoritative in ``SessionWorkspaceService``. A
        previous best-effort seed can succeed in the database while the
        runtime is unavailable, so every cold start/resume must reconcile the
        durable ``inputs/`` entries back into the runtime container.
        """
        try:
            prefix = self._container_prefix(chat_session_id) if pooled else ""
            ensure=getattr(backend,'ensure_directories',None)
            if callable(ensure):
                ensure(handle,prefix or '.')
            else:
                for subdir in ("inputs", "work", "outputs"):
                    path = f"{prefix}/{subdir}/.keep" if prefix else f"{subdir}/.keep"
                    backend.write_agent_file(handle, path, b"")
        except (SandboxBackendUnavailable, SandboxBackendError):
            pass
        self._sync_chat_workspace_inputs(
            backend, handle, chat_session_id, pooled=pooled
        )

    def _sync_chat_workspace_inputs(
        self,
        backend,
        handle: SandboxSessionHandle,
        chat_session_id: str,
        *,
        pooled: bool,
    ) -> None:
        """Reconcile durable shared files into the active sandbox runtime.

        ``seed_chat_attachments`` intentionally tolerates a temporarily
        unavailable backend so the durable session entry can still be saved.
        Without this replay step, a later runtime start exposes only ``.keep``
        files and binary attachments such as PDFs remain unreadable forever.
        Existing files with the same size are left in place to avoid copying a
        large attachment on every command.
        """
        try:
            entries = [
                entry
                for entry in self.workspace_files.list_entries(chat_session_id)
                if not entry.mime_type.casefold().startswith("video/")
            ]
        except Exception:  # noqa: BLE001 - reconciliation must not block startup
            logger.exception(
                "Failed to enumerate durable sandbox inputs for chat session %s",
                chat_session_id,
            )
            return
        if not entries:
            return

        prefix = self._container_prefix(chat_session_id) if pooled else ""
        try:
            existing = {
                item.path: int(item.size_bytes)
                for item in backend.list_files(
                    handle, max(1000, len(entries) + 16)
                )
            }
        except (SandboxBackendUnavailable, SandboxBackendError):
            existing = {}

        for entry in entries:
            container_path = (
                f"{prefix}/{entry.path.lstrip('/')}"
                if prefix
                else entry.path
            )
            if existing.get(container_path) == int(entry.size_bytes or 0):
                continue
            # Commands may have modified working files without publishing
            # them yet. Only restore those paths when absent from runtime.
            if entry.role != "input" and container_path in existing:
                continue
            try:
                data = self.workspace_files.materialize_bytes(
                    chat_session_id, entry.path
                )
                backend.write(handle, container_path, data)
            except (SandboxBackendUnavailable, SandboxBackendError, AppError):
                logger.warning(
                    "Failed to restore sandbox input path %s for chat session %s",
                    entry.path,
                    chat_session_id,
                    exc_info=True,
                )

    def _touch_session(self, session: SandboxSession) -> None:
        now = utc_now()
        absolute_expires_at = session.absolute_expires_at
        if absolute_expires_at.tzinfo is None:
            absolute_expires_at = absolute_expires_at.replace(tzinfo=timezone.utc)
        session.last_used_at = now
        session.runtime_last_used_at = now
        session.workspace_expires_at = min(
            now
            + timedelta(seconds=self.settings.sandbox_workspace_idle_ttl_seconds),
            absolute_expires_at,
        )
        session.expires_at = session.workspace_expires_at

    # M3: throttled touch for read-only tools (read/grep/list). Writing
    # last_used_at on every read multiplies single-writer gate pressure
    # (one write per read); a 60s window keeps session-liveness tracking
    # intact while cutting that write frequency by ~60x, so serialized
    # reads commit a no-op on most calls.
    _TOUCH_THROTTLE_SECONDS = 60

    def _touch_session_throttled(
        self, session: SandboxSession, throttle_seconds: int | None = None
    ) -> bool:
        """Touch a session only if it was last touched more than the window ago.

        Returns True when a write actually happened. Read-only tools use this
        so their audit/commit stays cheap on the hot path; sandbox session
        cleanup still sees fresh last_used_at values on any real activity.
        """
        window = throttle_seconds or self._TOUCH_THROTTLE_SECONDS
        last = session.last_used_at
        if last is not None:
            if last.tzinfo is None:
                last = last.replace(tzinfo=timezone.utc)
            if (utc_now() - last).total_seconds() < window:
                return False
        self._touch_session(session)
        return True

    def _ensure_backend_session(self, session: SandboxSession) -> SandboxSessionHandle:
        if not self.settings.sandbox_agent_enabled:
            raise SandboxBackendUnavailable("Agent sandbox execution is disabled by deployment configuration")
        backend = self._runtime_backend(session)
        if self._pooling_enabled(session):
            return self._ensure_pooled_backend_session(session, backend)
        if session.backend_session_ref:
            try:
                handle = backend.resume(session.id, session.backend_session_ref)
                self._ensure_chat_dir(
                    backend, handle, session.chat_session_id, pooled=False
                )
                return handle
            except SandboxBackendUnavailable:
                raise
            except SandboxBackendError:
                session.backend_session_ref = None
                session.lifecycle_state = "COLD"
                self.db.commit()
        with _sandbox_capacity_lock, _sandbox_capacity_file_lock(self.settings):
            # This ORM object may have been loaded before another worker
            # completed the same cold start. Refresh under the process lock.
            self.db.refresh(session)
            if session.backend_session_ref:
                handle = backend.resume(session.id, session.backend_session_ref)
                self._ensure_chat_dir(
                    backend, handle, session.chat_session_id, pooled=False
                )
                return handle
            self._ensure_runtime_capacity(session)
            capability = backend.probe()
            if not capability.available:
                raise SandboxBackendUnavailable(
                    capability.reason or "Sandbox backend is unavailable"
                )
            image_ref = resolve_sandbox_image_for_runtime(
                self.settings, session.runtime_kind
            )
            # Persist STARTING before the slow Docker call. Other requests and
            # workers count the reservation instead of oversubscribing the host.
            session.lifecycle_state = "STARTING"
            session.runtime_started_at = utc_now()
            session.runtime_last_used_at = session.runtime_started_at
            self.db.commit()
            try:
                egress_envelope = self._egress_envelope()
                handle = backend.create(
                    SandboxCreateSpec(
                        session_id=session.id,
                        image_ref=image_ref or "",
                        memory_bytes=self.settings.sandbox_memory_bytes,
                        memory_swap_bytes=self.settings.sandbox_memory_swap_bytes,
                        cpu_count=self.settings.sandbox_cpu_count,
                        pids_max=self.settings.sandbox_pids_max,
                        disk_bytes=self.settings.sandbox_disk_bytes,
                        workspace_path=str(
                            _sandbox_workspace_path(
                                self.settings, session.workspace_relative_path
                            )
                        ),
                        runtime_kind=session.runtime_kind,
                        egress=egress_envelope,
                        workspace_key=session.workspace_relative_path or session.id,
                    )
                )
                session.backend_session_ref = handle.backend_ref
                session.network_policy = _effective_network_policy(egress_envelope)
                session.status = "ready"
                self.db.commit()
            except Exception:
                session.lifecycle_state = "COLD"
                session.backend_session_ref = None
                self.db.commit()
                raise
        self._ensure_chat_dir(
            backend, handle, session.chat_session_id, pooled=False
        )
        return handle

    def _mark_session_failed(self, session: SandboxSession) -> None:
        session.status = "failed"
        session.runtime_last_used_at = utc_now()
        session.lifecycle_state = (
            "WARM_IDLE" if session.backend_session_ref else "COLD"
        )

    def _discard_killed_runtime(self, session: SandboxSession) -> None:
        if self._pooling_enabled(session):
            # Shared warm instance: task-level termination happens inside the
            # daemon (process group only); the instance container must survive
            # a single task timeout so sibling chat tasks keep running.
            self._release_instance_for_session(session)
            return
        if session.backend_session_ref:
            try:
                self._runtime_backend(session).delete(
                    SandboxSessionHandle(session.id, session.backend_session_ref)
                )
                session.backend_session_ref = None
            except SandboxBackendError:
                logger.exception("Failed to remove killed Agent sandbox container")
        session.lifecycle_state = "COLD"

    def _record_policy_block(
        self,
        *,
        action: str,
        reason: str,
        argv: tuple[str, ...] | None = None,
        path: str | None = None,
    ) -> None:
        details: dict[str, Any] = {"reason": reason}
        if argv:
            details["argv_digest"] = hashlib.sha256("\0".join(argv).encode()).hexdigest()
        if path is not None:
            details["path_digest"] = hashlib.sha256(path.encode()).hexdigest()
        self.audit.record(
            actor_id=self.actor_id,
            action=action,
            resource_type="sandbox_agent_policy",
            resource_id=new_id(),
            outcome="blocked",
            details=details,
        )
        self.db.commit()

    def _validate_command(
        self, payload: SandboxAgentCommandRequest
    ) -> tuple[tuple[str, ...], dict[str, Any] | None]:
        raw = tuple(payload.argv or ())
        if raw and raw[0] in {"bash", "sh"} and not self.settings.sandbox_bash_enabled:
            raise AppError(503, "sandbox_bash_disabled", "Sandbox shell execution is disabled by configuration")
        if len(raw) == 3 and raw[0] in {"bash", "sh"} and len(raw[2]) > self.settings.sandbox_bash_max_chars:
            raise AppError(422, "sandbox_bash_too_long", "Sandbox shell command exceeds the configured length limit")
        try:
            argv = validate_agent_argv(
                raw,
                max_args=self.settings.sandbox_agent_command_args_max,
            )
            validate_agent_cwd(payload.cwd)
        except SandboxCapabilityMismatch as exc:
            self._record_policy_block(
                action="sandbox.agent.command.blocked",
                reason=str(exc),
                argv=raw,
            )
            raise AppError(422, "sandbox_command_blocked", str(exc)) from exc
        # Destructive argv is shape-validated above; authorization is separate.
        intent = self.authz.authorize_or_raise(
            chat_session_id=payload.chat_session_id, argv=argv
        )
        return argv, intent

    def create_session(self, payload: SandboxAgentSessionCreateRequest) -> SandboxSession:
        session = self._resolve_session(
            payload.sandbox_session_id,
            payload.chat_session_id,
            payload.runtime,
        )
        try:
            self._ensure_backend_session(session)
            self._touch_session(session)
            session.lifecycle_state = "WARM_IDLE"
            self.audit.record(
                actor_id=self.actor_id,
                action="sandbox.agent.session.ready",
                resource_type="sandbox_session",
                resource_id=session.id,
                details={"chat_session_id": session.chat_session_id, "backend_id": session.backend_id},
            )
            self.db.commit()
            self.db.refresh(session)
            return session
        except SandboxBackendUnavailable as exc:
            self._mark_session_failed(session)
            self.audit.record(
                actor_id=self.actor_id,
                action="sandbox.agent.session.unavailable",
                resource_type="sandbox_session",
                resource_id=session.id,
                outcome="failed",
                details={"error_class": "sandbox_backend_unavailable"},
            )
            self.db.commit()
            raise AppError(503, "sandbox_backend_unavailable", str(exc)) from exc
        except SandboxBackendError as exc:
            logger.exception("Sandbox session startup failed")
            self._mark_session_failed(session)
            self.db.commit()
            raise AppError(502, "sandbox_execution_failed", "Sandbox session startup failed") from exc

    def _claim_command_lease(
        self, session: SandboxSession, command: SandboxAgentCommand
    ) -> tuple[str, int]:
        now = utc_now()
        token_hash = hashlib.sha256(secrets.token_bytes(32)).hexdigest()
        lease_expires_at = now + timedelta(
            seconds=self.settings.sandbox_wall_time_seconds + 30
        )
        claimed = self.db.execute(
            update(SandboxSession)
            .where(
                SandboxSession.id == session.id,
                SandboxSession.active_command_id.is_(None),
            )
            .values(
                active_command_id=command.id,
                lease_token_hash=token_hash,
                lease_expires_at=lease_expires_at,
                heartbeat_at=now,
                command_generation=SandboxSession.command_generation + 1,
                status="running",
                lifecycle_state="RUNNING",
            )
        )
        if claimed.rowcount != 1:
            self.db.rollback()
            raise AppError(
                409,
                "sandbox_session_busy",
                "Another command is already running in this sandbox session",
                {"sandbox_session_id": session.id},
            )
        self.db.commit()
        self.db.refresh(session)
        return token_hash, session.command_generation

    def _release_command_lease(
        self,
        session: SandboxSession,
        command: SandboxAgentCommand,
        token_hash: str,
        generation: int,
    ) -> None:
        released = self.db.execute(
            update(SandboxSession)
            .where(
                SandboxSession.id == session.id,
                SandboxSession.active_command_id == command.id,
                SandboxSession.lease_token_hash == token_hash,
                SandboxSession.command_generation == generation,
            )
            .values(
                active_command_id=None,
                lease_token_hash=None,
                lease_expires_at=None,
                heartbeat_at=utc_now(),
            )
        )
        if released.rowcount != 1:
            self.db.rollback()
            raise AppError(
                409,
                "sandbox_command_lease_lost",
                "Sandbox command lease ownership changed before completion",
            )

    def execute_command(
        self,
        payload: SandboxAgentCommandRequest,
        *,
        idempotency_key: str | None,
        timeout_seconds: int | None = None,
        job_id: str | None = None,
    ) -> SandboxAgentCommand:
        argv, _ = self._validate_command(payload)
        argv_digest = hashlib.sha256("\0".join(argv).encode()).hexdigest()
        key_hash = hashlib.sha256(idempotency_key.encode()).hexdigest() if idempotency_key else None
        if key_hash:
            existing = self.db.scalar(
                select(SandboxAgentCommand).where(
                    SandboxAgentCommand.workspace_id == self.workspace_id,
                    SandboxAgentCommand.owner_user_id == self.actor_id,
                    SandboxAgentCommand.idempotency_key_hash == key_hash,
                )
            )
            if existing is not None:
                if (
                    existing.chat_session_id != payload.chat_session_id
                    or existing.argv_digest != argv_digest
                    or existing.cwd_relative != payload.cwd
                ):
                    raise AppError(
                        409,
                        "idempotency_key_conflict",
                        "The sandbox idempotency key was already used for a different command",
                    )
                return existing
        session = self._resolve_session(
            payload.sandbox_session_id,
            payload.chat_session_id,
            payload.runtime,
        )
        intent = self.authz.classify_argv(argv)
        destructive_paths = tuple(intent.get("paths") or ()) if intent else ()
        if destructive_paths:
            intent_digest = destructive_intent_digest(
                chat_session_id=payload.chat_session_id,
                sandbox_session_id=session.id,
                argv=argv,
                paths=destructive_paths,
            )
            destructive_prefixes = self.authz.consume_delete_prefixes(
                chat_session_id=payload.chat_session_id,
                sandbox_session_id=session.id,
                paths=destructive_paths,
                command_intent_digest=intent_digest,
            )
        else:
            destructive_prefixes = ()
        command = SandboxAgentCommand(
            workspace_id=self.workspace_id,
            owner_user_id=self.actor_id,
            sandbox_session_id=session.id,
            chat_session_id=payload.chat_session_id,
            idempotency_key_hash=key_hash,
            argv_digest=argv_digest,
            argv_redacted=_redacted_agent_argv(argv),
            cwd_relative=payload.cwd,
            status="created",
            job_id=job_id,
        )
        self.db.add(command)
        self.db.flush()
        lease_token_hash, command_generation = self._claim_command_lease(session, command)
        borrowed_instance = False
        durable_dispatched = False
        try:
            prepare_started = time.monotonic()
            handle = self._ensure_backend_session(session)
            prepare_ms = round(1000 * (time.monotonic() - prepare_started))
            if self._pooling_enabled(session):
                prefix = self._container_prefix(payload.chat_session_id)
                cwd_relative = (
                    prefix if payload.cwd in ("", ".") else f"{prefix}/{payload.cwd}"
                )
                destructive_prefixes = tuple(
                    f"{prefix}/{item}" for item in destructive_prefixes
                )
            else:
                cwd_relative = payload.cwd
            backend = self._runtime_backend(session)
            if callable(getattr(backend, 'start_agent_execution', None)):
                command.resource_usage = {'execution_id':'ex_' + command.id.replace('-',''),
                    'prepare_ms': prepare_ms,
                    'backend_ref':handle.backend_ref,'owner_session_id':handle.session_id,
                    'cwd':cwd_relative,'timeout_seconds':min(timeout_seconds or payload.timeout_seconds or self.settings.sandbox_wall_time_seconds,
                        self.settings.sandbox_wall_time_seconds)}
                command.status = 'running'
                if self._pooling_enabled(session):
                    self._borrow_instance(session, command)
                    borrowed_instance = True
                else:
                    self.db.commit()
                # From this commit onward the reconciler owns the slot until
                # the original native execution reaches a durable terminal state.
                durable_dispatched = True
                initial_result = None
                try:
                    cancel_requested=bool(self.db.scalar(select(SandboxJob.cancel_requested).where(SandboxJob.id==job_id))) if job_id else False
                    self.db.commit()
                    initial_result = backend.start_agent_execution(handle, command.resource_usage['execution_id'], argv,
                        cwd=cwd_relative,timeout_seconds=command.resource_usage['timeout_seconds'],
                        output_limit=self.settings.sandbox_output_bytes,cancel_requested=cancel_requested)
                except SandboxBackendError:
                    pass  # Ambiguous dispatch: recover the same stable execution id.
                return self._wait_durable_command(command, initial_result)
            if self._pooling_enabled(session):
                self._borrow_instance(session)
                borrowed_instance = True
            command.status = 'running'
            self.db.commit()
            result = self._runtime_backend(session).exec_agent(
                handle,
                argv,
                cwd_relative=cwd_relative,
                timeout_seconds=min(timeout_seconds or payload.timeout_seconds or self.settings.sandbox_wall_time_seconds, self.settings.sandbox_wall_time_seconds),
                output_limit=self.settings.sandbox_output_bytes,
                destructive_path_prefixes=destructive_prefixes,
            )
            command.exit_code = result.exit_code
            command.timed_out = result.timed_out
            command.latency_ms = result.latency_ms
            command.truncated = result.truncated
            command.resource_usage = {
                "output_bytes": len(result.stdout) + len(result.stderr),
                "network_mode": "none",
            }
            command.stdout_summary = _redact_agent_text(
                result.stdout.decode("utf-8", errors="replace"), limit=self.settings.sandbox_output_bytes,
            )
            command.stderr_summary = _redact_agent_text(
                result.stderr.decode("utf-8", errors="replace"), limit=self.settings.sandbox_output_bytes,
            )
            if result.truncated:
                raise SandboxOutputLimitExceeded(
                    "Sandbox output exceeded the configured host-side limit"
                )
            if result.timed_out:
                command.status = "failed"
                command.error_class = "sandbox_timeout"
                command.error_message = "Sandbox Agent command timed out"
                self._mark_session_failed(session)
            elif result.exit_code != 0:
                command.status = "failed"
                command.error_class = "sandbox_command_failed"
                command.error_message = "Sandbox Agent command exited with a non-zero status"
                session.status = "ready"
            else:
                command.status = "completed"
                session.status = "ready"
            self._touch_session(session)
            if result.timed_out:
                self._discard_killed_runtime(session)
            else:
                session.lifecycle_state = "WARM_IDLE"
            self.audit.record(
                actor_id=self.actor_id,
                action=(
                    "sandbox.agent.command.completed"
                    if command.status == "completed"
                    else "sandbox.agent.command.failed"
                ),
                resource_type="sandbox_agent_command",
                resource_id=command.id,
                outcome="success" if command.status == "completed" else "failed",
                details={
                    "sandbox_session_id": session.id,
                    "argv_digest": argv_digest,
                    "exit_code": command.exit_code,
                    "timed_out": command.timed_out,
                },
            )
            self._release_command_lease(
                session,
                command,
                lease_token_hash,
                command_generation,
            )
            self.db.commit()
            self.db.refresh(command)
            return command
        except AppError as exc:
            from app.services.sandbox_scheduler import CAPACITY_CODES
            if exc.code in {
                "sandbox_auth_required",
                "sandbox_grant_already_consumed",
                "sandbox_session_busy",
                "sandbox_command_lease_lost",
            }:
                exc.details.setdefault("sandbox_session_id", session.id)
            if session.active_command_id == command.id:
                self._release_command_lease(
                    session,
                    command,
                    lease_token_hash,
                    command_generation,
                )
                self.db.commit()
            if exc.code in CAPACITY_CODES:
                # No process was launched. Keep the durable job, not a cached
                # half-created command that would prevent its retry executing.
                self.db.delete(command)
                if not session.backend_session_ref:
                    session.lifecycle_state = "COLD"
                self.db.commit()
            raise
        except SandboxBackendUnavailable as exc:
            if durable_dispatched:
                return command
            return self._fail_command(
                command,
                session,
                "sandbox_backend_unavailable",
                "Sandbox backend is unavailable",
                type(exc).__name__,
            )
        except SandboxCapabilityMismatch as exc:
            return self._fail_command(
                command,
                session,
                "sandbox_command_blocked",
                "Sandbox command was blocked by policy",
                type(exc).__name__,
            )
        except SandboxWorkspaceQuotaExceeded as exc:
            return self._fail_command(
                command,
                session,
                "sandbox_workspace_quota_exceeded",
                "Sandbox workspace aggregate disk quota was exceeded",
                type(exc).__name__,
            )
        except SandboxDestructiveAuthorizationRequired as exc:
            return self._fail_command(
                command,
                session,
                "sandbox_auth_required",
                "Sandbox code attempted a workspace deletion that requires authorization",
                type(exc).__name__,
            )
        except SandboxOutputLimitExceeded as exc:
            return self._fail_command(
                command,
                session,
                "sandbox_output_limit_exceeded",
                "Sandbox Agent command exceeded the output limit",
                type(exc).__name__,
            )
        except SandboxBackendError as exc:
            return self._fail_command(
                command,
                session,
                "sandbox_execution_failed",
                "Sandbox Agent command execution failed",
                type(exc).__name__,
            )
        finally:
            if borrowed_instance and not durable_dispatched:
                self._release_instance_for_session(session)

    def _wait_durable_command(self, command, initial_result=None):
        deadline = time.monotonic() + self.settings.sandbox_wall_time_seconds + 30
        poll_interval = 0.25
        while time.monotonic() < deadline:
            try:
                started = time.monotonic()
                received = initial_result is not None
                self.reconcile_command(command, initial_result=initial_result, wait_ms=350)
            except SandboxBackendError:
                self.db.rollback()
            initial_result = None
            self.db.refresh(command)
            if command.status not in {'created','running'}:
                return command
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            self.db.commit()
            # Long polls already waited for an event. Pace older daemons returning immediately.
            if not received and time.monotonic() - started < .1:
                time.sleep(min(poll_interval, remaining))
                poll_interval = min(.5, poll_interval * 1.5)
        return command  # Periodic reconciliation continues without model polling.

    def reconcile_command(self, command, *, initial_result=None, wait_ms=0):
        """Join the original execution; terminal CAS releases its slot exactly once."""
        meta = dict(command.resource_usage or {})
        if not meta.get('execution_id') or command.status != 'running':
            return
        session = self.db.get(SandboxSession,command.sandbox_session_id)
        backend = self._runtime_backend(session)
        handle = SandboxSessionHandle(meta['owner_session_id'],meta['backend_ref'])
        self.db.commit()
        try:
            result = initial_result
            if result is None:
                from app.providers.remote.sandboxd_backend import SandboxdBackend
                if wait_ms and isinstance(backend, SandboxdBackend):
                    result = backend.execution_result(handle, meta['execution_id'], wait_ms=wait_ms)
                else:
                    result = backend.execution_result(handle, meta['execution_id'])
            job = self.db.get(SandboxJob,command.job_id) if command.job_id else None
            if job is not None:
                self.db.refresh(job)
            self.db.commit()
            if job and job.cancel_requested and result and result.get('status') in {'running', 'cancelling'}:
                backend.cancel_execution(handle,meta['execution_id'])
            if result is None or result.get('launch_pending'):
                if job is None:
                    return
                request = SandboxAgentCommandRequest.model_validate(job.payload_json)
                result = backend.start_agent_execution(handle,meta['execution_id'],tuple(request.argv),
                    cwd=meta['cwd'],timeout_seconds=meta['timeout_seconds'],output_limit=self.settings.sandbox_output_bytes,
                    cancel_requested=job.cancel_requested)
        except SandboxExecutionLost:
            self.db.refresh(command)
            job = self.db.get(SandboxJob,command.job_id) if command.job_id else None
            result = {'status': 'lost'}
        if result.get('status') in {'running','cancelling'}:
            stdout_tail = result.get('stdout_tail') or ''
            stderr_tail = result.get('stderr_tail') or ''
            if isinstance(stdout_tail, str) and isinstance(stderr_tail, str) and (stdout_tail or stderr_tail):
                from app.services.sandbox_live_output import (
                    combine_live_shell_output,
                    emit_live_output,
                )

                redacted_out = _redact_agent_text(stdout_tail, limit=8192)
                redacted_err = _redact_agent_text(stderr_tail, limit=8192)
                combined, is_truncated = combine_live_shell_output(
                    redacted_out,
                    redacted_err,
                    truncated=bool(result.get('live_output_truncated')),
                )
                if combined:
                    emit_live_output(
                        {
                            'execution_id': meta.get('execution_id'),
                            'command_id': command.id,
                            'output': combined,
                            'truncated': is_truncated,
                            'latency_ms': int(result.get('latency_ms') or 0),
                        }
                    )
            self.db.commit()
            return
        claimed = self.db.execute(update(SandboxAgentCommand).where(
            SandboxAgentCommand.id == command.id, SandboxAgentCommand.status == 'running'
        ).values(status='finalizing').execution_options(synchronize_session=False))
        if claimed.rowcount != 1:
            self.db.rollback(); self.db.refresh(command); return
        self.db.refresh(command)
        failed = result['status'] != 'succeeded'
        lost = result['status'] == 'lost'
        command.status = 'failed' if failed else 'completed'
        command.exit_code = result.get('exit_code')
        command.timed_out = bool(result.get('timed_out'))
        command.truncated = bool(result.get('truncated'))
        command.latency_ms = result.get('latency_ms',0)
        command.stdout_summary = _redact_agent_text(result.get('stdout',''),limit=self.settings.sandbox_output_bytes)
        command.stderr_summary = _redact_agent_text(result.get('stderr',''),limit=self.settings.sandbox_output_bytes)
        command.error_class = ('sandbox_execution_lost' if lost else
            'sandbox_cancelled' if result['status']=='cancelled' else
            'sandbox_timeout' if command.timed_out else 'sandbox_output_limit_exceeded' if command.truncated else
            'sandbox_command_failed') if failed else None
        command.error_message = 'The original sandbox was removed' if lost else command.error_class
        if command.instance_id:
            count = SandboxInstance.active_executions
            instance_update = update(SandboxInstance).where(SandboxInstance.id == command.instance_id)
            instance_state = case((count<=1,'READY'),else_='BUSY')
            if lost:
                instance_update = instance_update.where(SandboxInstance.backend_resource_ref == handle.backend_ref)
                instance_state = case(
                    (SandboxInstance.state.in_(['READY', 'BUSY', 'SATURATED']), 'ERROR'),
                    else_=SandboxInstance.state,
                )
            self.db.execute(instance_update.values(
                active_executions=case((count>0,count-1),else_=0),
                state=instance_state,idle_since=case((count <= 1, utc_now()), else_=None)))
        session_update = update(SandboxSession).where(
            SandboxSession.id==session.id, SandboxSession.active_command_id==command.id)
        session_values = dict(active_command_id=None, lease_token_hash=None, lease_expires_at=None)
        if lost:
            removed_binding = SandboxSession.backend_session_ref == handle.backend_ref
            session_values.update(
                backend_session_ref=case((removed_binding, None), else_=SandboxSession.backend_session_ref),
                lifecycle_state=case(
                    (removed_binding & SandboxSession.lifecycle_state.not_in(['EXPIRED', 'CLEANING']), 'COLD'),
                    else_=SandboxSession.lifecycle_state,
                ),
            )
        else:
            now = utc_now()
            workspace_idle, _ = _session_expirations(self.settings, now)
            abs_exp = session.absolute_expires_at if session is not None else None
            if abs_exp is not None and getattr(abs_exp, "tzinfo", None) is None:
                abs_exp = abs_exp.replace(tzinfo=timezone.utc)
            next_expires = min(workspace_idle, abs_exp) if abs_exp is not None else workspace_idle
            session_values.update(
                status='ready',
                lifecycle_state='WARM_IDLE',
                last_used_at=now,
                runtime_last_used_at=now,
                expires_at=next_expires,
                workspace_expires_at=next_expires,
            )
        self.db.execute(session_update.values(**session_values))
        if job:
            job.status = 'CANCELLED' if result['status']=='cancelled' or job.cancel_requested else 'FAILED' if failed else 'SUCCEEDED'
            job.reason = command.error_class
            job.error_class = command.error_class
            job.finished_at = utc_now()
            self.db.execute(update(SandboxReservation).where(SandboxReservation.job_id==job.id,
                SandboxReservation.status=='HELD').values(status='RELEASED',released_at=utc_now()))
        from app.services.sandbox_scheduler import wake_capacity_waiters

        wake_capacity_waiters(self.db, command.owner_user_id)
        self.db.commit()
        self.db.refresh(command)
        from app.services.sandbox_scheduler import notify_job_change
        notify_job_change()

    def _fail_command(
        self,
        command: SandboxAgentCommand,
        session: SandboxSession,
        error_class: str,
        message: str,
        internal_class: str,
        *,
        lease_token_hash: str | None = None,
        command_generation: int | None = None,
    ) -> SandboxAgentCommand:
        command.status = "failed"
        command.error_class = error_class
        command.error_message = message
        self._mark_session_failed(session)
        if error_class in {
            "sandbox_timeout",
            "sandbox_output_limit_exceeded",
            "sandbox_workspace_quota_exceeded",
        }:
            self._discard_killed_runtime(session)
        if lease_token_hash is None:
            lease_token_hash = session.lease_token_hash
        if command_generation is None and session.active_command_id == command.id:
            command_generation = session.command_generation
        if lease_token_hash is not None and command_generation is not None:
            self._release_command_lease(
                session,
                command,
                lease_token_hash,
                command_generation,
            )
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.command.failed",
            resource_type="sandbox_agent_command",
            resource_id=command.id,
            outcome="failed",
            details={
                "sandbox_session_id": session.id,
                "error_class": error_class,
                "internal_class": internal_class,
            },
        )
        self.db.commit()
        self.db.refresh(command)
        return command

    def _resolve_file_session(self, sandbox_session_id: str | None, chat_session_id: str) -> tuple[SandboxSession, SandboxSessionHandle]:
        session = self._resolve_session(sandbox_session_id, chat_session_id)
        try:
            handle = self._ensure_backend_session(session)
            return session, handle
        except SandboxBackendUnavailable as exc:
            self._mark_session_failed(session)
            self.db.commit()
            raise AppError(503, "sandbox_backend_unavailable", str(exc)) from exc
        except SandboxBackendError as exc:
            self._mark_session_failed(session)
            self.db.commit()
            raise AppError(502, "sandbox_execution_failed", "Sandbox workspace is unavailable") from exc

    def environment_info(self, payload: SandboxAgentEnvironmentRequest) -> dict[str, Any]:
        self._require_chat_session(payload.chat_session_id)
        manifest_path = Path(__file__).resolve().parents[2] / "sandbox" / "environment-manifest.json"
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise AppError(503, "sandbox_environment_unavailable", "Sandbox environment manifest is unavailable") from exc
        if not isinstance(manifest, dict) or manifest.get("schema_version") != "1.0":
            raise AppError(503, "sandbox_environment_unavailable", "Sandbox environment manifest is invalid")
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        backend = self._runtime_backend(session)
        return {
            **manifest,
            "sandbox_session_id": session.id,
            "file_limit_bytes": self.settings.sandbox_agent_file_bytes,
            "workspace_limit_bytes": self.settings.sandbox_disk_bytes,
            "output_limit_bytes": self.settings.sandbox_output_bytes,
            "network": session.network_policy.get("capability")
            or session.network_policy.get("mode", "OFFLINE"),
            "image_pinned": _runtime_image_pinned(
                backend,
                self.settings,
                resolve_sandbox_image(self.settings) or "",
                session.runtime_kind,
            ),
        }

    def publish_image(self, payload: SandboxAgentImagePublishRequest) -> dict[str, Any]:
        path = validate_agent_workspace_path(payload.path)
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        data = self._read_workspace_bytes(payload.chat_session_id, path, session)
        mime_type = mimetypes.guess_type(path)[0] or ""
        allowed = {"image/png", "image/jpeg", "image/webp", "image/gif"}
        if mime_type not in allowed or not data:
            raise AppError(415, "sandbox_image_type_unsupported", "Only PNG, JPEG, WebP, and GIF sandbox images can be published")
        try:
            from PIL import Image
            from io import BytesIO

            with Image.open(BytesIO(data)) as image:
                image.verify()
            with Image.open(BytesIO(data)) as image:
                width, height = image.size
        except Exception as exc:
            raise AppError(422, "sandbox_image_invalid", "Sandbox image bytes are invalid") from exc
        if width < 1 or height < 1 or width * height > 40_000_000:
            raise AppError(422, "sandbox_image_dimensions_invalid", "Sandbox image dimensions exceed the preview limit")
        published = self.workspace_files.publish_path(
            chat_session_id=payload.chat_session_id,
            path=path,
            data=data,
            sandbox_session_id=session.id,
            title=payload.title,
        )
        artifact = published.get("part")
        if isinstance(artifact, dict):
            artifact_data = artifact.get("data")
            if isinstance(artifact_data, dict):
                artifact_data.update({"width": width, "height": height, "alt": payload.alt})
        published.update({"width": width, "height": height, "alt": payload.alt})
        return published

    def read_image(
        self,
        *,
        chat_session_id: str,
        path: str,
        sandbox_session_id: str | None = None,
    ) -> dict[str, Any]:
        """Read a sandbox image for private model visual inspection without publishing it."""
        import base64
        from io import BytesIO
        from pathlib import PurePosixPath
        from PIL import Image, ImageOps

        clean_path = validate_agent_workspace_path(path)
        session = self._resolve_session(sandbox_session_id, chat_session_id)
        data = self._read_workspace_bytes(chat_session_id, clean_path, session)
        mime_type = mimetypes.guess_type(clean_path)[0] or ""
        allowed = {"image/png", "image/jpeg", "image/webp", "image/gif"}
        if mime_type not in allowed or not data:
            raise AppError(
                415,
                "sandbox_image_type_unsupported",
                "Only PNG, JPEG, WebP, and GIF sandbox images can be inspected",
            )
        try:
            with Image.open(BytesIO(data)) as image:
                image.verify()
            with Image.open(BytesIO(data)) as image:
                width, height = image.size
                if width < 1 or height < 1 or width * height > 40_000_000:
                    raise AppError(
                        422,
                        "sandbox_image_dimensions_invalid",
                        "Sandbox image dimensions exceed the inspection limit",
                    )
                if len(data) > 2 * 1024 * 1024 and mime_type != "image/gif":
                    transposed = ImageOps.exif_transpose(image)
                    transposed.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
                    buf = BytesIO()
                    transposed.convert("RGB").save(buf, format="JPEG", quality=85, optimize=True)
                    if len(buf.getvalue()) < len(data):
                        data = buf.getvalue()
                        mime_type = "image/jpeg"
        except AppError:
            raise
        except Exception as exc:
            raise AppError(422, "sandbox_image_invalid", "Sandbox image bytes are invalid") from exc
        encoded = base64.b64encode(data).decode("ascii")
        return {
            "sandbox_session_id": session.id,
            "path": clean_path,
            "mime_type": mime_type,
            "width": width,
            "height": height,
            "size_bytes": len(data),
            "image_attached": True,
            "note": (
                "The image is attached to the conversation right after this tool "
                "result for private visual inspection (not published to the user)."
            ),
            "model_image_parts": [
                {
                    "type": "input_image",
                    "image_url": f"data:{mime_type};base64,{encoded}",
                    "detail": "auto",
                    "original_name": PurePosixPath(clean_path).name,
                }
            ],
        }

    def write_file(self, payload: SandboxAgentFileWriteRequest, *, streamed_file=None) -> dict[str, Any]:
        try:
            path = validate_agent_workspace_path(payload.path)
        except SandboxCapabilityMismatch as exc:
            self._record_policy_block(
                action="sandbox.agent.file_write.blocked",
                reason=str(exc),
                path=payload.path,
            )
            raise AppError(422, "sandbox_path_blocked", str(exc)) from exc
        data = payload.content.encode("utf-8")
        if len(data) > self.settings.sandbox_agent_file_bytes:
            self._record_policy_block(
                action="sandbox.agent.file_write.blocked",
                reason="Sandbox Agent file exceeds the configured byte limit",
                path=payload.path,
            )
            raise AppError(422, "sandbox_file_too_large", "Sandbox Agent file exceeds the configured byte limit")
        if streamed_file is not None:
            session, stream_chunks = streamed_file.materialize(payload)
            handle = None
        else:
            session, handle = self._resolve_file_session(payload.sandbox_session_id, payload.chat_session_id)
        try:
            container_path = (
                self._container_path(payload.chat_session_id, path)
                if self._pooling_enabled(session)
                else path
            )
            if streamed_file is None:
                self._runtime_backend(session).write_agent_file(handle, container_path, data)
        except SandboxWorkspaceQuotaExceeded as exc:
            self.db.commit()
            raise AppError(
                413,
                "sandbox_workspace_quota_exceeded",
                "Sandbox workspace aggregate disk quota was exceeded",
            ) from exc
        except SandboxBackendError as exc:
            self._mark_session_failed(session)
            self.db.commit()
            raise AppError(502, "sandbox_execution_failed", "Sandbox file write failed") from exc
        # Capture pre-image before mutating workspace_files so turn checkpoints
        # can safely preview and rewind changes.
        from app.services.sandbox_checkpoints import (
            SandboxCheckpointService,
            current_checkpoint_turn_id,
        )

        checkpoint_turn_id = current_checkpoint_turn_id()
        checkpoint_svc = (
            SandboxCheckpointService(self.db, self.workspace_id, self.actor_id, self.settings)
            if checkpoint_turn_id
            else None
        )
        existed_before, pre_sha, pre_size = (
            checkpoint_svc.capture_before_state(payload.chat_session_id, path)
            if checkpoint_svc is not None
            else (False, None, 0)
        )
        # Dual-write into the content-addressed session workspace (two-layer store).
        role = "output" if path.startswith("outputs/") else "work"
        workspace_view = self.workspace_files.put_bytes(
            chat_session_id=payload.chat_session_id,
            path=path,
            data=data,
            role=role,
            sandbox_session_id=session.id,
            source="agent_write",
            publish_file=path.startswith("outputs/"),
        )
        if checkpoint_svc is not None and checkpoint_turn_id:
            checkpoint_svc.record_mutation(
                chat_session_id=payload.chat_session_id,
                turn_id=checkpoint_turn_id,
                path=path,
                existed_before=existed_before,
                pre_blob_sha256=pre_sha,
                pre_size_bytes=pre_size,
                post_blob_sha256=workspace_view.get("blob_sha256"),
                post_size_bytes=len(data),
            )
        session.status = "ready"
        self._touch_session(session)
        session.lifecycle_state = "WARM_IDLE"
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.file_written",
            resource_type="sandbox_session",
            resource_id=session.id,
            details={
                "path": path,
                "size_bytes": len(data),
                "blob_sha256": workspace_view.get("blob_sha256"),
                "file_id": workspace_view.get("file_id"),
            },
        )
        self.db.commit()
        result = {
            "sandbox_session_id": session.id,
            "path": path,
            "size_bytes": len(data),
            "sha256": workspace_view.get("blob_sha256"),
            "blob_sha256": workspace_view.get("blob_sha256"),
            "file_id": workspace_view.get("file_id"),
            "role": workspace_view.get("role"),
        }
        if streamed_file is not None:
            result.update(streamed=True, stream_chunks=stream_chunks)
        if workspace_view.get("file_id"):
            result["artifact"] = {
                "type": "sandbox_artifact",
                "status": "completed",
                "data": {
                    "kind": "file",
                    "title": path.rsplit("/", 1)[-1],
                    "path": path,
                    "file_id": workspace_view.get("file_id"),
                    "size_bytes": len(data),
                    "sha256": workspace_view.get("blob_sha256"),
                    "mime_type": workspace_view.get("mime_type"),
                    "sandbox_session_id": session.id,
                    "chat_session_id": payload.chat_session_id,
                },
            }
        return result

    def _read_text_for_mutation(
        self, *, chat_session_id: str, path: str, sandbox_session_id: str | None
    ) -> tuple[str, str]:
        # Edits need the complete source, even when agent-facing reads are
        # paginated. A response page must never become the replacement file.
        session = self._resolve_session(sandbox_session_id, chat_session_id)
        _path, data, content = self._load_text_file(chat_session_id, path, session)
        return content, hashlib.sha256(data).hexdigest()

    def append_file(self, payload: SandboxAgentFileAppendRequest) -> dict[str, Any]:
        path = validate_agent_workspace_path(payload.path)
        try:
            current, digest = self._read_text_for_mutation(
                chat_session_id=payload.chat_session_id,
                path=path,
                sandbox_session_id=payload.sandbox_session_id,
            )
        except AppError as exc:
            if exc.code != "sandbox_file_unavailable":
                raise
            current, digest = "", hashlib.sha256(b"").hexdigest()
        if payload.expected_sha256 and payload.expected_sha256 != digest:
            raise AppError(409, "sandbox_file_changed", "Sandbox file changed; read it again before appending")
        return self.write_file(
            SandboxAgentFileWriteRequest(
                chat_session_id=payload.chat_session_id,
                path=path,
                content=current + payload.content,
                sandbox_session_id=payload.sandbox_session_id,
            )
        )

    def edit_file(self, payload: SandboxAgentFileEditRequest) -> dict[str, Any]:
        path = validate_agent_workspace_path(payload.path)
        current, digest = self._read_text_for_mutation(
            chat_session_id=payload.chat_session_id,
            path=path,
            sandbox_session_id=payload.sandbox_session_id,
        )
        if payload.expected_sha256 != digest:
            raise AppError(409, "sandbox_file_changed", "Sandbox file changed; read it again before editing")
        count = current.count(payload.old_string)
        if payload.replace_all:
            if count == 0:
                raise AppError(
                    422,
                    "sandbox_edit_match_invalid",
                    "old_string was not found in the sandbox file",
                )
            if count > 100:
                raise AppError(
                    422,
                    "sandbox_edit_too_many_matches",
                    "replace_all matched more than 100 occurrences; use sandbox_exec for bulk rewrites",
                )
            content = current.replace(payload.old_string, payload.new_string)
        else:
            if count != 1:
                raise AppError(
                    422,
                    "sandbox_edit_match_invalid",
                    "old_string must occur exactly once in the sandbox file",
                )
            content = current.replace(payload.old_string, payload.new_string, 1)
        result = self.write_file(
            SandboxAgentFileWriteRequest(
                chat_session_id=payload.chat_session_id,
                path=path,
                content=content,
                sandbox_session_id=payload.sandbox_session_id,
            )
        )
        result["replaced_count"] = count
        return result

    def read_file(self, payload: SandboxAgentFileReadRequest) -> dict[str, Any]:
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        requested = [item.path for item in payload.items] if payload.items else (payload.paths or ([payload.path] if payload.path else None))
        if not requested:
            raise AppError(422, "invalid_tool_arguments", "path or paths is required")
        if len(requested) > 16:
            raise AppError(422, "sandbox_too_many_paths", "paths supports at most 16 entries")
        results: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []
        remaining = payload.max_total_chars
        for index, path in enumerate(requested):
            try:
                selected = payload
                if payload.items:
                    options = payload.items[index].model_dump(exclude_none=True)
                    selected = payload.model_copy(update={**options, "paths": None, "items": None})
                if len(requested) > 1:
                    selected = selected.model_copy(update={"max_chars": min(selected.max_chars or 16384, max(1, remaining // (len(requested) - index)))})
                result = self._read_one_file(selected, path, session)
                remaining -= len(result["content"])
                results.append(result)
            except AppError as exc:
                # Single-path calls keep the legacy contract: raise the error
                # instead of folding it into an errors list. Batch calls
                # collect per-file errors so one bad path does not fail the
                # whole read.
                if len(requested) == 1:
                    raise
                errors.append({"path": path, "error_code": exc.code, "message": exc.message})
        # One throttled touch + audit + commit per batch (not per file): keeps
        # the single-writer gate pressure proportional to tool calls, not reads.
        self._touch_session_throttled(session)
        session.lifecycle_state = "WARM_IDLE"
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.file_read",
            resource_type="sandbox_session",
            resource_id=session.id,
            details={
                "paths": requested,
                "file_count": len(results),
                "error_count": len(errors),
            },
        )
        self.db.commit()
        if len(results) == 1 and not errors:
            return results[0]
        return {
            "sandbox_session_id": session.id,
            "files": results,
            "errors": errors,
            "truncated": bool(any(item.get("truncated") for item in results)),
        }

    def _read_one_file(
        self,
        payload: SandboxAgentFileReadRequest,
        path: str,
        session: Any,
    ) -> dict[str, Any]:
        """Read one workspace file (shared by single-path and batch reads)."""
        path, data, content = self._load_text_file(payload.chat_session_id, path, session)
        from app.services.harness_contracts import text_page

        page = text_page(
            content, key=f"file:{self.workspace_id}:{self.actor_id}:{payload.chat_session_id}:{path}",
            max_chars=payload.max_chars or 16384, cursor=payload.cursor,
            start_line=payload.start_line, end_line=payload.end_line,
        )
        return {"sandbox_session_id": session.id, "path": path, "size_bytes": len(data), **page}

    def _load_text_file(
        self, chat_session_id: str, path: str, session: Any
    ) -> tuple[str, bytes, str]:
        """Load a complete scoped text file within the configured byte limit."""
        try:
            path = validate_agent_workspace_path(path)
        except SandboxCapabilityMismatch as exc:
            self._record_policy_block(
                action="sandbox.agent.file_read.blocked",
                reason=str(exc),
                path=path,
            )
            raise AppError(422, "sandbox_path_blocked", str(exc)) from exc
        data = self._read_workspace_bytes(chat_session_id, path, session)
        try:
            content = data.decode("utf-8", errors="strict")
        except UnicodeDecodeError as exc:
            raise AppError(422, "sandbox_file_not_text", "Sandbox Agent file is not UTF-8 text") from exc
        if len(data) > self.settings.sandbox_agent_file_bytes:
            raise AppError(422, "sandbox_file_too_large", "Sandbox Agent file exceeds the configured byte limit")
        return path, data, content

    def _read_workspace_bytes(self, chat_session_id: str, path: str, session: Any,
                              limit_bytes: int | None = None) -> bytes:
        """Inputs/outputs are snapshots; active work is always read from execution's view.

        Never resurrect a stale checkpoint when a live workspace deleted or
        changed a file. Offline authored files remain readable before startup.
        """
        path = validate_agent_workspace_path(path)
        limit = limit_bytes or self.settings.sandbox_agent_file_bytes
        live_work = not path.startswith(("inputs/", "outputs/")) and bool(getattr(session, "backend_session_ref", None))
        if live_work:
            try:
                handle = self._ensure_backend_session(session)
                container_path = self._container_path(chat_session_id, path) if self._pooling_enabled(session) else path
                return self._runtime_backend(session).read(handle, container_path, limit)
            except SandboxBackendUnavailable as exc:
                raise AppError(503, "sandbox_backend_unavailable", "Active workspace is unavailable; refusing a stale file checkpoint") from exc
            except SandboxBackendError as exc:
                raise AppError(422, "sandbox_file_unavailable", "File is unavailable in the active workspace") from exc
        try:
            data = self.workspace_files.materialize_bytes(chat_session_id, path)
        except AppError:
            try:
                handle = self._ensure_backend_session(session)
                container_path = self._container_path(chat_session_id, path) if self._pooling_enabled(session) else path
                data = self._runtime_backend(session).read(handle, container_path, limit)
            except SandboxBackendUnavailable as exc:
                raise AppError(503, "sandbox_backend_unavailable", str(exc)) from exc
            except SandboxBackendError as exc:
                raise AppError(422, "sandbox_file_unavailable", "Sandbox Agent file cannot be read") from exc
        if len(data) > limit:
            raise AppError(422, "sandbox_file_too_large", "File exceeds the read limit")
        return data

    def list_files(self, payload: SandboxAgentFileListRequest) -> dict[str, Any]:
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        # Always surface the durable session workspace tree (chat attachments,
        # agent writes, published outputs). Docker listing is best-effort.
        logical = self.workspace_files.list_entries(payload.chat_session_id)
        by_path: dict[str, dict[str, Any]] = {
            entry.path: {
                "path": entry.path,
                "size_bytes": int(entry.size_bytes or 0),
                "mime_type": entry.mime_type,
                "sha256": entry.blob_sha256,
                "role": entry.role,
                "file_id": entry.file_id,
                "source": entry.source,
                "mtime": entry.updated_at.isoformat() if entry.updated_at else None,
            }
            for entry in logical
        }
        try:
            handle = self._ensure_backend_session(session)
            prefix = (
                self._container_prefix(payload.chat_session_id)
                if self._pooling_enabled(session)
                else None
            )
            if session.backend_session_ref:
                by_path = {p: item for p, item in by_path.items() if p.startswith(("inputs/", "outputs/"))}
            for item in self._runtime_backend(session).list_files(
                handle, limit_entries=10001
            ):
                container_path = item.path
                if prefix and container_path.startswith(prefix + "/"):
                    container_path = container_path[len(prefix) + 1 :]
                elif prefix and container_path == prefix:
                    continue
                elif prefix:
                    continue
                if any(part.startswith(".lg-stream-") for part in container_path.split("/")):
                    continue
                existing = by_path.get(container_path)
                if existing is None:
                    by_path[container_path] = {
                        "path": container_path,
                        "size_bytes": item.size_bytes,
                        "role": "work",
                        "file_id": None,
                        "source": "container",
                        "mtime": None,
                    }
                else:
                    existing["size_bytes"] = item.size_bytes or existing["size_bytes"]
        except (SandboxBackendUnavailable, SandboxBackendError) as exc:
            # Logical workspace alone is enough for list; agent can still read
            # materializable inputs without a live Docker handle.
            if session.backend_session_ref:
                raise AppError(503, "sandbox_backend_unavailable", "Active workspace cannot be listed; refusing a stale file view") from exc
        pattern = payload.pattern
        if pattern:
            filtered = {
                path: item for path, item in by_path.items() if fnmatch.fnmatch(path, pattern)
            }
            by_path = filtered
        limit = payload.max_results or 200
        files = sorted(by_path.values(), key=lambda item: item["path"])[:limit]
        self._touch_session_throttled(session)
        session.lifecycle_state = "WARM_IDLE"
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.files_listed",
            resource_type="sandbox_session",
            resource_id=session.id,
            details={
                "file_count": len(files),
                "pattern": pattern,
                "limit": limit,
            },
        )
        self.db.commit()
        return {
            "sandbox_session_id": session.id,
            "path": ".",
            "size_bytes": 0,
            "files": files,
            "truncated": len(by_path) > limit,
        }

    # Bounded content search over the same workspace view used by execution.
    GREP_MAX_FILE_BYTES = 4 * 1024 * 1024
    GREP_MAX_TOTAL_BYTES = 64 * 1024 * 1024
    GREP_MAX_LINE_CHARS = 500

    def grep_files(self, payload: SandboxAgentFileGrepRequest) -> dict[str, Any]:
        self._require_chat_session(payload.chat_session_id)
        try:
            flags = 0 if payload.case_sensitive else re.IGNORECASE
            matcher = re.compile(payload.pattern, flags)
        except re.error as exc:
            raise AppError(
                422,
                "sandbox_grep_invalid_pattern",
                f"grep pattern is not a valid regular expression: {exc}",
            ) from exc
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        path_filter = payload.path
        ctx = payload.context_lines
        max_matches = payload.max_matches

        matches: list[dict[str, Any]] = []
        file_counts: list[dict[str, Any]] = []
        contents: list[dict[str, str]] = []
        searched = 0
        skipped_binary = 0
        skipped_large = 0
        skipped_container_only = 0
        truncated = False
        total_scanned = 0
        content_budget = payload.content_max_chars or 8_000

        from types import SimpleNamespace

        indexed_view = self.list_files(SandboxAgentFileListRequest(
            chat_session_id=payload.chat_session_id, sandbox_session_id=session.id,
            pattern=path_filter, max_results=1000,
        ))
        indexed = indexed_view["files"]
        index_truncated = bool(indexed_view.get("truncated"))
        for item in indexed:
            entry = SimpleNamespace(**item)
            if path_filter and not fnmatch.fnmatch(entry.path, path_filter):
                continue
            if int(entry.size_bytes or 0) > self.GREP_MAX_FILE_BYTES:
                skipped_large += 1
                continue
            try:
                data = self._read_workspace_bytes(payload.chat_session_id, entry.path, session, self.GREP_MAX_FILE_BYTES)
            except AppError:
                # exec-generated files live only inside the container; the
                # durable logical store cannot materialize them host-side.
                skipped_container_only += 1
                continue
            total_scanned += len(data)
            try:
                text = data.decode("utf-8", errors="strict")
            except UnicodeDecodeError:
                skipped_binary += 1
                continue
            searched += 1
            lines = text.splitlines(keepends=True)
            line_count = len(lines)
            file_match_count = 0
            hit_texts: list[str] = []
            index = 0
            while index < line_count:
                if not matcher.search(lines[index]):
                    index += 1
                    continue
                file_match_count += 1
                window_lo = max(0, index - ctx)
                window_hi = min(line_count - 1, index + ctx)
                context_rows: list[dict[str, Any]] = []
                for row in range(window_lo, window_hi + 1):
                    row_text = lines[row].rstrip("\n").rstrip("\r")
                    if len(row_text) > self.GREP_MAX_LINE_CHARS:
                        row_text = row_text[: self.GREP_MAX_LINE_CHARS] + "…"
                    if row != index:
                        context_rows.append({"line_number": row + 1, "text": row_text})
                matched_text = lines[index].rstrip("\n").rstrip("\r")
                if len(matched_text) > self.GREP_MAX_LINE_CHARS:
                    matched_text = matched_text[: self.GREP_MAX_LINE_CHARS] + "…"
                matches.append(
                    {
                        "path": entry.path,
                        "line_number": index + 1,
                        "text": matched_text,
                        "context": context_rows,
                    }
                )
                if payload.include_content:
                    hit_texts.append(matched_text)
                if len(matches) >= max_matches:
                    truncated = True
                    break
                index = window_hi + 1
            if file_match_count:
                file_counts.append({"path": entry.path, "matches": file_match_count})
            if payload.include_content and hit_texts:
                snippet = "\n".join(hit_texts)
                if len(snippet) > content_budget:
                    snippet = snippet[:content_budget] + "…"
                contents.append({"path": entry.path, "content": snippet})
                content_budget -= len(snippet)
                if content_budget <= 0:
                    truncated = True
                    break
            if truncated or total_scanned >= self.GREP_MAX_TOTAL_BYTES:
                if not truncated:
                    truncated = True
                break

        self._touch_session_throttled(session)
        session.lifecycle_state = "WARM_IDLE"
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.files_grep",
            resource_type="sandbox_session",
            resource_id=session.id,
            details={
                "pattern": payload.pattern,
                "searched_files": searched,
                "match_files": len(file_counts),
                "matches": len(matches),
                "truncated": truncated or index_truncated,
            },
        )
        self.db.commit()
        return {
            "sandbox_session_id": session.id,
            "pattern": payload.pattern,
            "case_sensitive": payload.case_sensitive,
            "searched_files": searched,
            "skipped_binary": skipped_binary,
            "skipped_large": skipped_large,
            "skipped_container_only": skipped_container_only,
            "matches": matches,
            "file_counts": file_counts,
            "contents": contents,
            "truncated": truncated or index_truncated,
        }

    def run_pipeline(self, payload: SandboxAgentPipelineRequest) -> dict[str, Any]:
        """Declarative deterministic orchestration over the durable workspace.

        Host-side list -> filter -> read -> dedup -> aggregate pipeline.
        Offline and deterministic (no container, no arbitrary code, no egress);
        one audit + commit for the whole pipeline (coarse-grained ledger per
        the deterministic-orchestration design). Items flow stage to stage.
        """
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        items = self.list_files(SandboxAgentFileListRequest(
            chat_session_id=payload.chat_session_id, sandbox_session_id=session.id, max_results=1000,
        ))["files"]
        applied: list[str] = []
        for index, stage in enumerate(payload.stages):
            if not isinstance(stage, dict):
                raise AppError(
                    422, "invalid_tool_arguments", f"pipeline stage {index} must be an object"
                )
            op = str(stage.get("op") or "").strip()
            if op == "list":
                pattern = stage.get("pattern")
                if isinstance(pattern, str) and pattern:
                    items = [item for item in items if fnmatch.fnmatch(item["path"], pattern)]
                limit = stage.get("max_results")
                if isinstance(limit, int) and not isinstance(limit, bool):
                    items = items[: max(1, min(limit, 1000))]
                applied.append("list")
            elif op == "filter":
                path_glob = stage.get("path_glob")
                if isinstance(path_glob, str) and path_glob:
                    items = [item for item in items if fnmatch.fnmatch(item["path"], path_glob)]
                max_size = stage.get("max_size_bytes")
                if isinstance(max_size, int) and not isinstance(max_size, bool):
                    items = [item for item in items if item["size_bytes"] <= max_size]
                applied.append("filter")
            elif op == "read":
                raw_limit = stage.get("limit")
                raw_chars = stage.get("max_chars")
                count = max(
                    1,
                    min(
                        int(raw_limit) if isinstance(raw_limit, int) and not isinstance(raw_limit, bool) else 10,
                        50,
                    ),
                )
                chars = max(
                    1,
                    min(
                        int(raw_chars) if isinstance(raw_chars, int) and not isinstance(raw_chars, bool) else 4_000,
                        100_000,
                    ),
                )
                for item in items[:count]:
                    try:
                        read_payload = SandboxAgentFileReadRequest(
                            chat_session_id=payload.chat_session_id,
                            path=item["path"],
                            max_chars=chars,
                            sandbox_session_id=session.id,
                        )
                        view = self._read_one_file(read_payload, item["path"], session)
                        item["content"] = view["content"]
                        item["read_truncated"] = bool(view.get("truncated"))
                    except AppError as exc:
                        item["read_error"] = exc.code
                applied.append("read:%d" % count)
            elif op == "dedup":
                seen: set[str] = set()
                deduped: list[dict[str, Any]] = []
                for item in items:
                    if item["path"] in seen:
                        continue
                    seen.add(item["path"])
                    deduped.append(item)
                items = deduped
                applied.append("dedup")
            elif op == "aggregate":
                applied.append("aggregate")
            else:
                raise AppError(
                    422,
                    "sandbox_pipeline_unknown_stage",
                    "Unknown pipeline stage op: %s" % (op or "(empty)"),
                )
        summary = {
            "file_count": len(items),
            "total_size_bytes": sum(int(item.get("size_bytes") or 0) for item in items),
            "read_count": sum(1 for item in items if item.get("content") is not None),
            "stages_applied": applied,
        }
        self._touch_session_throttled(session)
        session.lifecycle_state = "WARM_IDLE"
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.pipeline",
            resource_type="sandbox_session",
            resource_id=session.id,
            details={
                "stages": applied,
                "file_count": len(items),
                "read_count": summary["read_count"],
            },
        )
        self.db.commit()
        return {
            "sandbox_session_id": session.id,
            "items": items,
            "summary": summary,
            "truncated": False,
        }

    def delete_file(self, payload: SandboxAgentFileDeleteRequest) -> dict[str, Any]:
        path = validate_agent_workspace_path(payload.path)
        # Grant API parity: destructive authorizations are limited to the
        # session work/ tree (see SandboxAuthorizationService.grant).
        if not (path == "work" or path.startswith("work/")):
            self._record_policy_block(
                action="sandbox.agent.file_delete.blocked",
                reason="sandbox_delete_file is limited to the session work/ tree",
                path=path,
            )
            raise AppError(
                422,
                "sandbox_path_blocked",
                "sandbox_delete_file is limited to the session work/ tree; use sandbox_exec for other paths",
            )
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        # Reuse the exact single-use grant flow used by destructive argv: the
        # chat authorization dialog grants the intent digest, then the retry
        # consumes it atomically here.
        argv = ("sandbox_delete_file", path)
        intent_digest = destructive_intent_digest(
            chat_session_id=payload.chat_session_id,
            sandbox_session_id=session.id,
            argv=argv,
            paths=(path,),
        )
        self.authz.consume_delete_prefixes(
            chat_session_id=payload.chat_session_id,
            sandbox_session_id=session.id,
            paths=(path,),
            command_intent_digest=intent_digest,
        )
        was_live = bool(session.backend_session_ref)
        try:
            handle = self._ensure_backend_session(session)
            container_path = (
                self._container_path(payload.chat_session_id, path)
                if self._pooling_enabled(session)
                else path
            )
            self._runtime_backend(session).delete_agent_file(handle, container_path)
        except (SandboxBackendUnavailable, SandboxBackendError) as exc:
            if was_live:
                raise AppError(503, "sandbox_backend_unavailable", "Active workspace file could not be deleted") from exc
        from app.services.sandbox_checkpoints import (
            SandboxCheckpointService,
            current_checkpoint_turn_id,
        )

        checkpoint_turn_id = current_checkpoint_turn_id()
        checkpoint_svc = (
            SandboxCheckpointService(self.db, self.workspace_id, self.actor_id, self.settings)
            if checkpoint_turn_id
            else None
        )
        existed_before, pre_sha, pre_size = (
            checkpoint_svc.capture_before_state(payload.chat_session_id, path)
            if checkpoint_svc is not None
            else (False, None, 0)
        )
        try:
            self.workspace_files.delete_entry(payload.chat_session_id, path)
        except AppError as exc:
            if exc.code != "session_workspace_entry_not_found":
                raise
        if checkpoint_svc is not None and checkpoint_turn_id and existed_before:
            checkpoint_svc.record_mutation(
                chat_session_id=payload.chat_session_id,
                turn_id=checkpoint_turn_id,
                path=path,
                existed_before=True,
                pre_blob_sha256=pre_sha,
                pre_size_bytes=pre_size,
                post_blob_sha256=None,
                post_size_bytes=0,
            )
        session.status = "ready"
        self._touch_session(session)
        session.lifecycle_state = "WARM_IDLE"
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.file_deleted",
            resource_type="sandbox_session",
            resource_id=session.id,
            details={"path": path},
        )
        self.db.commit()
        return {
            "sandbox_session_id": session.id,
            "path": path,
            "deleted": True,
        }

    def video_info(self, payload: SandboxAgentVideoInfoRequest) -> dict[str, Any]:
        """Return safe metadata for an Agent video reference without materializing it."""

        try:
            path = validate_agent_workspace_path(payload.path)
        except SandboxCapabilityMismatch as exc:
            raise AppError(422, "sandbox_path_blocked", str(exc)) from exc
        if not path.startswith("inputs/"):
            raise AppError(
                403,
                "sandbox_video_input_required",
                "Video inspection is limited to registered session inputs",
            )
        entry = self.workspace_files.get_entry(payload.chat_session_id, path)
        mime_type = (entry.mime_type or "").casefold().split(";", 1)[0].strip()
        if not mime_type.startswith("video/"):
            raise AppError(415, "video_required", "Only registered video inputs can be inspected")
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.video_info",
            resource_type="session_workspace_entry",
            resource_id=entry.id,
            details={"path": path, "file_id": entry.file_id, "size_bytes": entry.size_bytes},
        )
        self.db.commit()
        return {
            "path": path,
            "file_id": entry.file_id,
            "mime_type": mime_type,
            "size_bytes": entry.size_bytes,
            "sha256": entry.blob_sha256,
            "materialized": False,
            "guidance": (
                "Use sandbox_exec with ffprobe/ffmpeg only after materializing a local copy if "
                "byte-level processing is required. For semantic understanding, use the configured "
                "video analysis provider when available."
            ),
        }

    def transcribe_workspace_audio(
        self, payload: SandboxAgentTranscribeRequest
    ) -> dict[str, Any]:
        """Host-side ASR bridge: the sandbox stays offline and secret-free.

        The workspace bind mount doubles as the data channel — audio bytes are
        read host-side (logical store first, then the bind mount), the user's
        configured ASR Provider runs on the host with host credentials, and
        the transcript is written back through the standard quota-checked
        write path.  No network or secret ever enters the container.
        """

        try:
            path = validate_agent_workspace_path(payload.path)
        except SandboxCapabilityMismatch as exc:
            self._record_policy_block(
                action="sandbox.agent.transcribe.blocked",
                reason=str(exc),
                path=payload.path,
            )
            raise AppError(422, "sandbox_path_blocked", str(exc)) from exc
        if Path(path).suffix.casefold() not in AUDIO_EXTENSIONS:
            raise AppError(
                415,
                "audio_required",
                "Only audio workspace files can be transcribed; use "
                "learngraph_tasks.audio_transcode in the sandbox first for other formats",
            )
        filename = path.rsplit("/", 1)[-1]
        stem = filename.rsplit(".", 1)[0] or "transcript"
        try:
            output_path = validate_agent_workspace_path(
                payload.output_path or f"work/transcripts/{stem}.txt"
            )
        except SandboxCapabilityMismatch as exc:
            raise AppError(422, "sandbox_path_blocked", str(exc)) from exc
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        data = self._read_workspace_bytes(payload.chat_session_id, path, session)
        if len(data) > self.settings.max_upload_bytes:
            raise AppError(
                413, "sandbox_file_too_large", "Workspace audio exceeds the upload limit"
            )
        provider = transcription_provider_for_workspace(
            self.db,
            self.workspace_id,
            self.settings,
            purpose="stored",
        )
        if provider is None:
            raise AppError(
                503,
                "transcription_provider_unavailable",
                "No enabled remote ASR Provider is configured for this workspace",
            )
        billing = BillingService(self.db, self.workspace_id, self.actor_id)
        quote = billing.preflight_model_call(
            provider_id=provider.provider_id,
            model_id=provider.model_id,
            feature="audio_transcription",
            estimated_input_tokens=0,
            estimated_output_tokens=0,
            remote_capability=True,
        )
        mime_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.transcription.started",
            resource_type="sandbox_session",
            resource_id=session.id,
            details={
                "path": path,
                "size_bytes": len(data),
                "provider_id": provider.provider_id,
                "model_id": provider.model_id,
            },
        )
        self.db.commit()
        started = time.monotonic()
        try:
            result = provider.transcribe(
                filename=filename,
                mime_type=mime_type,
                content=data,
                language=payload.language,
            )
        except TranscriptionProviderError as exc:
            self.audit.record(
                actor_id=self.actor_id,
                action="sandbox.agent.transcription.failed",
                resource_type="sandbox_session",
                resource_id=session.id,
                outcome="failed",
                details={"path": path, "provider_id": provider.provider_id},
            )
            self.db.commit()
            raise AppError(502, "transcription_provider_failed", str(exc)) from exc
        latency_ms = int((time.monotonic() - started) * 1000)
        billing.record_usage(
            quote,
            input_tokens=int(result.usage.get("input_tokens") or 0),
            output_tokens=int(result.usage.get("output_tokens") or 0),
            attempt=1,
            latency_ms=latency_ms,
            usage_reported=bool(result.usage), usage_units=result.usage,
        )
        self.db.commit()
        transcript = result.text or ""
        # The durable artifact goes through the standard agent write path and
        # must respect its byte cap; truncation is rare and flagged.
        limit_bytes = min(1_048_576, self.settings.sandbox_agent_file_bytes)
        transcript_truncated = False
        stored = transcript
        while stored and len(stored.encode("utf-8")) > limit_bytes:
            transcript_truncated = True
            stored = stored[: max(1, len(stored) - max(1, len(stored) // 10))]
        write_result = self.write_file(
            SandboxAgentFileWriteRequest(
                chat_session_id=payload.chat_session_id,
                path=output_path,
                content=stored,
                sandbox_session_id=session.id,
            )
        )
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.agent.transcription.completed",
            resource_type="sandbox_session",
            resource_id=session.id,
            details={
                "path": path,
                "output_path": output_path,
                "provider_id": provider.provider_id,
                "request_id": result.request_id,
                "latency_ms": latency_ms,
            },
        )
        self.db.commit()
        inline_limit = 16_000
        return {
            "sandbox_session_id": session.id,
            "path": path,
            "output_path": output_path,
            "language": result.language or payload.language,
            "duration_seconds": result.duration_seconds,
            "provider_id": provider.provider_id,
            "model_id": provider.model_id,
            "transcript_truncated": transcript_truncated,
            "text": stored[:inline_limit],
            "text_truncated_inline": len(stored) > inline_limit,
            "artifact": write_result.get("artifact"),
        }

    def _read_workspace_bytes_from_host(
        self, session: SandboxSession, path: str
    ) -> bytes | None:
        """Read bind-mount bytes host-side with symlink-escape containment.

        This bypasses the container archive size limit for large media while
        never following a sandbox-created symlink outside the managed
        workspace root. It is a legacy Docker-backend path: sandboxd sessions
        have no host mount and must never read through this function.
        """

        if session.backend_id == "sandboxd":
            return None
        if not session.workspace_relative_path:
            return None
        try:
            host_root = _sandbox_workspace_path(
                self.settings, session.workspace_relative_path
            )
        except SandboxBackendError:
            return None
        root_real = Path(os.path.realpath(host_root))
        candidate = Path(os.path.realpath(host_root / path))
        if candidate == root_real or root_real not in candidate.parents:
            self._record_policy_block(
                action="sandbox.agent.transcribe.blocked",
                reason="Workspace media path escaped the managed workspace root",
                path=path,
            )
            return None
        try:
            if not candidate.is_file():
                return None
            if candidate.stat().st_size > self.settings.max_upload_bytes:
                raise AppError(
                    413,
                    "sandbox_file_too_large",
                    "Workspace audio exceeds the upload limit",
                )
            return candidate.read_bytes()
        except OSError:
            return None

    def seed_chat_attachments(
        self,
        *,
        chat_session_id: str,
        files: list[FileRecord],
        include_images: bool = False,
    ) -> list[dict[str, Any]]:
        """Materialize chat attachments into session workspace inputs/.

        Does not require Docker for the durable logical tree. When a backend
        session can be opened, also best-effort write read-only input files
        into the container so list/read tools see them immediately.
        """

        self._require_chat_session(chat_session_id)
        seeded: list[dict[str, Any]] = []
        handle = None
        session = None
        for file in files:
            if file.storage_status != "stored":
                continue
            if not include_images and self._is_image_like(file):
                # Multimodal images stay on the structured chat path; do not
                # force them into the code workspace unless explicitly
                # requested (e.g. read_session_file target='workspace').
                continue
            view = self.workspace_files.link_file_record(
                chat_session_id=chat_session_id,
                file=file,
                role="input",
                source="chat_attachment",
            )
            seeded.append(view)
            if self._is_video_like(file) and not include_images:
                # Video is retained as a persistent storage reference. Copying a
                # multi-gigabyte input into the Docker bind mount is opt-in for
                # a future materialization tool, not a side effect of sending.
                continue
            if self._is_video_like(file) and file.size_bytes > self.settings.sandbox_disk_bytes:
                raise AppError(
                    413,
                    "video_attachment_too_large",
                    "Video attachments must fit within the configured Agent sandbox workspace limit",
                    {"file_id": file.id, "max_bytes": self.settings.sandbox_disk_bytes},
                )
            # Best-effort Docker dual-write of small/non-video input bytes.
            try:
                if handle is None:
                    session = self._resolve_session(None, chat_session_id)
                    handle = self._ensure_backend_session(session)
                data = self.workspace_files.materialize_bytes(
                    chat_session_id, str(view["path"])
                )
                container_path = (
                    self._container_path(chat_session_id, str(view["path"]))
                    if session is not None and self._pooling_enabled(session)
                    else str(view["path"])
                )
                # backend.write uses mode 0o444 — appropriate for inputs/.
                self._runtime_backend(session).write(
                    handle, container_path, data
                )
                if session is not None:
                    view_path = str(view["path"])
                    # Keep entry sandbox_session_id current when container is live.
                    entry = self.workspace_files.get_entry(chat_session_id, view_path)
                    entry.sandbox_session_id = session.id
                    entry.updated_at = utc_now()
            except (SandboxBackendUnavailable, SandboxBackendError, AppError, KeyError):
                pass
        if session is not None:
            self._touch_session(session)
        return seeded

    @staticmethod
    def _is_image_like(file: FileRecord) -> bool:
        return file.mime_type.casefold().split(";", 1)[0].strip().startswith("image/")

    @staticmethod
    def _is_video_like(file: FileRecord) -> bool:
        return file.mime_type.casefold().split(";", 1)[0].strip().startswith("video/")

    @staticmethod
    def agent_tool_definitions() -> list[dict[str, Any]]:
        """OpenAI-compatible function schemas for the Chat agent dispatcher.

        ``chat_session_id`` is server supplied by ``execute_agent_tool`` and
        cannot be selected by the model.  Tool callers should persist and pass
        back the returned ``sandbox_session_id`` to maintain one workspace.
        """

        session_property = {
            "type": "string",
            "description": (
                "OMIT this field on the first call: the workspace session is created or "
                "reused automatically and every sandbox tool result returns its "
                "sandbox_session_id. On later calls pass back exactly that returned ID. "
                "Never send an empty string or an invented value such as 'new'."
            ),
        }
        return [
            {
                "type": "function", "function": {
                    "name": "sandbox_read_result",
                    "description": "Read or search the complete result of an earlier tool call in this chat. Use result_ref from a truncated result; select stdout/stderr with field and continue using next_cursor.",
                    "parameters": {"type": "object", "properties": {
                        "result_ref": {"type": "string"}, "field": {"type": "string"},
                        "cursor": {"type": "string"}, "pattern": {"type": "string", "description": "Optional literal text to find."},
                        "max_chars": {"type": "integer", "minimum": 1, "maximum": 16000, "default": 16000},
                    }, "required": ["result_ref"], "additionalProperties": False},
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_env_info",
                    "description": "Return the declared safe sandbox runtime, browser path, installed toolchain and current resource limits. This does not execute an arbitrary command.",
                    "parameters": {
                        "type": "object",
                        "properties": {"sandbox_session_id": session_property},
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_video_info",
                    "description": "Inspect a video registered under inputs/ without loading its bytes into the model context. Use this first for duration, streams, resolution, codecs, and size before deciding whether ffmpeg extraction or a semantic video-analysis tool is needed.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "description": "Registered inputs/ video path."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_write_file",
                    "description": "Write UTF-8 source or data into the isolated Agent workspace.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "description": "Relative workspace path."},
                            "content": {"type": "string", "description": "Complete UTF-8 file content. Use sandbox_append_file for later chunks and sandbox_edit_file for a unique local change."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path", "content"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_append_file",
                    "description": "Append a UTF-8 chunk to a workspace file. Optionally provide the SHA-256 returned by sandbox_read_file to detect concurrent changes.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string"},
                            "content": {"type": "string"},
                            "expected_sha256": {"type": "string", "pattern": "^[0-9a-f]{64}$", "description": "Optional SHA-256 hash of the expected file version; omit to automatically use the version observed by the last sandbox_read_file."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path", "content"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_edit_file",
                    "description": "Atomically replace one unique UTF-8 string in a workspace file. Read the file first; the runtime automatically supplies the last observed version. You may optionally pass expected_sha256 explicitly. Set replace_all=true only when the same change must be applied to every occurrence (capped at 100 replacements).",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string"},
                            "old_string": {"type": "string"},
                            "new_string": {"type": "string"},
                            "expected_sha256": {"type": "string", "pattern": "^[0-9a-f]{64}$", "description": "Optional SHA-256 hash of the expected file version; omit to automatically use the version observed by the last sandbox_read_file."},
                            "replace_all": {"type": "boolean", "description": "Replace every occurrence instead of requiring exactly one match (safety cap 100)."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path", "old_string", "new_string"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_read_file",
                    "strict": False,
                    "description": "Read UTF-8 files from the isolated Agent workspace. Provide exactly one of path (one file), paths (several files), or items (several files or ranges with per-item options). Use the top-level cursor only with path. Use start_line/end_line for a 1-based inclusive line range, and max_chars to bound the returned text per file. The response reports total_lines/total_bytes for paging. Reads and searches see live files changed by sandbox_exec.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "items": {"type": "array", "minItems": 1, "maxItems": 16, "description": "Read multiple paths or ranges in one call, each with its own line range/cursor.", "items": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer", "minimum": 1}, "end_line": {"type": "integer", "minimum": 1}, "cursor": {"type": "string"}, "max_chars": {"type": "integer", "minimum": 1}}, "required": ["path"], "additionalProperties": False}},
                            "max_total_chars": {"type": "integer", "minimum": 256, "maximum": 64000, "default": 16000, "description": "Total text budget across a batch; each file retains its continuation cursor."},
                            "path": {"type": "string", "minLength": 1, "maxLength": 255, "description": "Single file. Do not combine with paths or items."},
                            "cursor": {"type": "string", "minLength": 1, "maxLength": 2048, "description": "Continue a single path using its next_cursor. For items, set each cursor within its item."},
                            "paths": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 255}, "minItems": 1, "maxItems": 16, "uniqueItems": True, "description": "Batch read. Do not combine with path or items."},
                            "start_line": {"type": "integer", "minimum": 1, "description": "First line to return (1-based)."},
                            "end_line": {"type": "integer", "minimum": 1, "description": "Last line to return (inclusive); values beyond the file are clamped."},
                            "max_chars": {"type": "integer", "minimum": 1, "maximum": 1048576, "default": 16384, "description": "Character limit per page. Continue truncated reads with next_cursor."},
                            "sandbox_session_id": session_property,
                        },
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_list_files",
                    "description": "List regular files in the isolated Agent workspace. Pass pattern (glob, e.g. work/**/*.py) to filter and max_results to bound the response.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "pattern": {"type": "string", "description": "Optional glob filter over workspace paths."},
                            "max_results": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Optional result cap (default 200)."},
                            "sandbox_session_id": session_property,
                        },
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_grep",
                    "description": "Search workspace file contents with a regular expression and return matching lines with optional context. Set include_content=true to also get a per-file hit snippet so you can judge a match without a follow-up read_file call. Use this instead of sandbox_exec for locating symbols, error strings, or patterns before editing — it runs host-side without starting a container command. Searches the active session workspace (chat attachments, files written by sandbox tools, and live files created or modified by sandbox_exec inside the container).",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "pattern": {"type": "string", "description": "Regular expression to search for."},
                            "path": {"type": "string", "description": "Optional glob filter over workspace paths (e.g. work/**/*.py)."},
                            "case_sensitive": {"type": "boolean", "description": "Match case-sensitively (default false)."},
                            "context_lines": {"type": "integer", "minimum": 0, "maximum": 5, "description": "Lines of context before/after each match (default 0)."},
                            "max_matches": {"type": "integer", "minimum": 1, "maximum": 500, "description": "Maximum matching lines to return (default 50; truncated=true when the cap is hit)."},
                            "include_content": {"type": "boolean", "description": "Return per-file hit snippets (contents) with the results (default false)."},
                            "content_max_chars": {"type": "integer", "minimum": 1, "maximum": 200000, "description": "Total character budget for snippets (default 8000)."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["pattern"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_pipeline",
                    "description": "Declarative deterministic orchestration over the durable session workspace in ONE tool call. stages = [{\"op\":\"list\",\"pattern\":\"work/**/*.py\",\"max_results\":200}, {\"op\":\"filter\",\"path_glob\":\"*.py\"} or {\"op\":\"filter\",\"max_size_bytes\":1048576}, {\"op\":\"read\",\"limit\":10,\"max_chars\":4000}, {\"op\":\"dedup\"}, {\"op\":\"aggregate\"}]. Items flow stage to stage. Use this when a task is a mechanical batch over files (list all work/**/*.py, read the first N, summarize) — it avoids repeated sandbox_read_file / sandbox_grep round trips and records ONE audit entry for the whole pipeline. Offline and deterministic; does not run arbitrary code.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "stages": {"type": "array", "items": {"type": "object"}, "description": "Ordered pipeline stages (1..10)."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["stages"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_delete_file",
                    "description": "Permanently delete ONE regular file under the session work/ tree (e.g. work/tmp.txt). Raises sandbox_auth_required first and the chat UI asks the user to authorize this single-use delete before it proceeds. Cannot delete inputs/, outputs/, or host files; for directories or batch deletion use sandbox_exec (same authorization flow).",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "description": "Relative workspace path under work/."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_exec",
                    "strict": False,
                    "description": "Execute a shell command or an existing Python/Node script in the isolated workspace. Use command for inline code, pipes, file inspection and batch work; argv for a saved script. Choose exactly one. By default the server waits through busy capacity and returns final stdout/stderr in THIS call; do not poll or resubmit. Only set yield_time_ms for explicit background execution; then sandbox_get_job waits for the final result by default. Large output includes result_ref for sandbox_read_result. Runtime and sandbox session are selected automatically.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "command": {"type": "string", "description": "Shell script, including inline Python/Node via heredoc."},
                            "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 600},
                            "yield_time_ms": {"type": "integer", "minimum": 0, "maximum": 10000},
                            "max_output_tokens": {"type": "integer", "minimum": 256, "maximum": 16000, "default": 4000},
                            "argv": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": 'For example: ["python", "main.py"] or ["node", "main.js"].',
                            },
                            "cwd": {"type": "string", "enum": ["."], "default": "."},
                            "runtime": {
                                "type": "string",
                                "enum": ["python-node", "python-node-browser"],
                                "default": "python-node",
                                "description": (
                                    "Deprecated: both values run the same unified image; "
                                    "browser, ffmpeg and the toolchain are always available."
                                ),
                            },
                            "sandbox_session_id": session_property,
                        },
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_get_job",
                    "description": (
                        "Wait for the final result of an explicitly backgrounded sandbox job. "
                        "Omit wait_seconds to wait through queueing and execution in one call. "
                        "Use wait_seconds=0 only for an intentional immediate snapshot. Status values: "
                        "QUEUED / STARTING / RUNNING / SUCCEEDED / FAILED / CANCELLED / "
                        "EXPIRED. When queued, wait before retrying instead of "
                        "re-submitting the command."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "output_cursor": {"type": "object", "properties": {"stdout": {"type": "integer", "minimum": 0}, "stderr": {"type": "integer", "minimum": 0}}, "additionalProperties": False, "description": "Use next_output_cursor from the same job to receive only new output."},
                            "wait_seconds": {"type": "number", "minimum": 0, "maximum": 3600, "description": "Omit to wait until completion or the server queue deadline. Set 0 only for a nonblocking snapshot."},
                            "max_output_tokens": {"type": "integer", "minimum": 256, "maximum": 16000, "default": 4000},
                            "job_id": {
                                "type": "string",
                                "description": "The job_id returned by sandbox_exec.",
                            },
                        },
                        "required": ["job_id"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_cancel_job",
                    "description": (
                        "Cancel a queued or running sandbox job by job_id. Queued jobs "
                        "are cancelled immediately; running jobs are terminated after "
                        "the execution supervisor stops the process tree."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "job_id": {
                                "type": "string",
                                "description": "The job_id returned by sandbox_exec.",
                            },
                        },
                        "required": ["job_id"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_validate_web_app",
                    "description": (
                        "Validate a multi-file HTML/React/Vue teaching app after a successful build. "
                        "Use output_root (usually dist) and entry_path (usually dist/index.html) before "
                        "publishing. The server checks safe paths, relative assets, MIME/size limits and "
                        "returns a validation_id required by sandbox_publish_web_app."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "output_root": {"type": "string"},
                            "entry_path": {"type": "string"},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["output_root", "entry_path"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_validate_interaction_contract",
                    "description": (
                        "Validate a bidirectional subapp interaction contract stored as a JSON file "
                        "in the sandbox workspace (convention: lerarngraph.subapp.json). The contract "
                        "shape is {event_schema, state_schema, agent_triggers?, analytics?}. "
                        "Prefer this over inlining the contract into sandbox_publish_web_app: it "
                        "returns precise JSON Pointer errors and a stable checksum, and it cannot be "
                        "truncated by tool-argument JSON escaping. event_schema/state_schema must be "
                        "closed object schemas (top-level additionalProperties:false, depth<=16, "
                        "nodes<=1000, <=64KiB) without executable content, external $ref, or "
                        "caller-supplied patterns; event_schema must NOT include a 'type' field "
                        "(the host routes event type separately)."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Workspace-relative path to the contract JSON file, e.g. work/app/learngraph.subapp.json",
                            },
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_publish_web_app",
                    "description": (
                        "Publish a validated multi-file teaching app as a durable interactive subapp. "
                        "Requires a successful validation_id from sandbox_validate_web_app; do not use "
                        "this for ordinary downloadable files. "
                        "Pass an optional interaction_contract to make the app a bidirectional "
                        "sub-application: the user interacts in an isolated iframe, their actions "
                        "reach you via subapp_observe, and you update the UI via subapp_patch_state. "
                        "When interaction_contract is omitted the app is published as a static "
                        "preview bundle (single-file downloads go through sandbox_publish_file)."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "validation_id": {"type": "string"},
                            "title": {"type": "string"},
                            "contract_path": {
                                "type": "string",
                                "description": (
                                    "Optional workspace-relative path to a validated "
                                    "lerarngraph.subapp.json contract (run "
                                    "sandbox_validate_interaction_contract first). "
                                    "Pass either contract_path or interaction_contract, "
                                    "never both."
                                ),
                            },
                            "preferred_height": {"type": "integer", "minimum": 160, "maximum": 900},
                            "interaction_contract": {
                                "type": "object",
                                "description": (
                                    "Optional bidirectional contract. Shape: "
                                    "{event_schema: <JSON Schema>, state_schema: <JSON Schema>, "
                                    "agent_triggers: [{event_type, mode: 'explicit'}], "
                                    "analytics: {enabled, track, summary_events, privacy}}. "
                                    "event_schema describes user actions emitted by the app (e.g. "
                                    "{question_id, selected}) — do NOT include a 'type' field, the "
                                    "host routes the event type separately. state_schema describes "
                                    "the complete state you write via subapp_patch_state (e.g. "
                                    "{view, answers}). agent_triggers lists the explicit event "
                                    "types that may invoke the Agent (only 'explicit' mode, never "
                                    "high-frequency telemetry). analytics.enabled turns on generic "
                                    "behavior capture; track lists semantic event names to capture "
                                    "in full, summary_events lists high-frequency events to "
                                    "aggregate, privacy is session|workspace|none. Both schemas "
                                    "must be closed object schemas (top-level additionalProperties:"
                                    "false, depth<=16, nodes<=1000, <=64KiB) and must not declare "
                                    "executable content, callbacks, external $ref, or "
                                    "caller-supplied patterns."
                                ),
                                "properties": {
                                    "event_schema": {"type": "object"},
                                    "state_schema": {"type": "object"},
                                    "agent_triggers": {
                                        "type": "array",
                                        "maxItems": 16,
                                        "items": {
                                            "type": "object",
                                            "properties": {
                                                "event_type": {
                                                    "type": "string",
                                                    "pattern": "^[a-z][a-z0-9_.-]{0,119}$",
                                                },
                                                "mode": {
                                                    "type": "string",
                                                    "enum": ["explicit"],
                                                },
                                            },
                                            "required": ["event_type"],
                                            "additionalProperties": False,
                                        },
                                    },
                                    "analytics": {
                                        "type": "object",
                                        "properties": {
                                            "enabled": {"type": "boolean"},
                                            "track": {
                                                "type": "array",
                                                "maxItems": 64,
                                                "items": {
                                                    "type": "string",
                                                    "pattern": "^[a-z][a-z0-9_.-]{0,119}$",
                                                },
                                            },
                                            "summary_events": {
                                                "type": "array",
                                                "maxItems": 16,
                                                "items": {
                                                    "type": "string",
                                                    "pattern": "^[a-z][a-z0-9_.-]{0,119}$",
                                                },
                                            },
                                            "privacy": {
                                                "type": "string",
                                                "enum": ["session", "workspace", "none"],
                                            },
                                        },
                                        "additionalProperties": False,
                                    },
                                },
                                "required": ["event_schema", "state_schema"],
                                "additionalProperties": False,
                            },
                            "sandbox_session_id": session_property,
                        },
                        "required": ["validation_id", "title"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_transcribe_audio",
                    "description": (
                        "Transcribe a workspace audio file with the user's configured ASR "
                        "Provider. The call runs on the host (the sandbox itself stays "
                        "offline and never sees credentials); the transcript is written back "
                        "into the workspace and returned. For exotic formats, first run "
                        "learngraph_tasks.audio_transcode in the sandbox (e.g. to 16 kHz mono mp3)."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Relative workspace audio path, e.g. inputs/lecture.mp3.",
                            },
                            "output_path": {
                                "type": "string",
                                "description": "Optional transcript path; defaults to work/transcripts/<name>.txt.",
                            },
                            "language": {
                                "type": "string",
                                "description": "Optional language hint such as zh or en.",
                            },
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_publish_image",
                    "description": "Validate and publish a final user-facing PNG, JPEG, WebP, or GIF already generated in the sandbox. For internal visual inspection (contact sheets, frame checks), use sandbox_read_image instead.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string"},
                            "title": {"type": "string"},
                            "alt": {"type": "string"},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_read_image",
                    "description": (
                        "Privately inspect a PNG, JPEG, WebP, or GIF image in the sandbox "
                        "workspace without publishing it to the user chat. Use this for "
                        "contact sheets, frame previews, and visual verification."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "description": "Relative workspace path to the image."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_publish_file",
                    "description": (
                        "Publish ANY workspace file - including binary deliverables such as "
                        "PPTX, ZIP, PDF, XLSX or DOCX - into session outputs/, register it in the "
                        "unified file zone, and return a downloadable sandbox_artifact for the chat UI. "
                        "Usually pass only path and let the backend read the file from the workspace "
                        "or container; content is only for small UTF-8 text files."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            'verification_id':{'type':'string','description':'Required for HTML. Use frontend_verify on the exact file.'},
                            "expected_sha256": {"type":"string", "pattern":"^[0-9a-fA-F]{64}$",
                                "description":"Digest of the exact tested bytes; refuses changed files."},
                            "path": {
                                "type": "string",
                                "description": "Relative workspace path to publish (copied under outputs/). Binary files are fine; you do not need to read them first.",
                            },
                            "content": {
                                "type": "string",
                                "description": "Optional inline UTF-8 text. Omit for binary or already-existing files - the backend reads the file from the workspace/container.",
                            },
                            "title": {"type": "string"},
                            "display_mode": {
                                "type": "string",
                                "enum": ["inline", "artifact"],
                                "description": "Optional presentation mode: 'inline' embeds visual content directly into answer prose; 'artifact' (default) renders a standalone file viewer card.",
                            },
                            "sandbox_session_id": session_property,
                        },
                        "required": ["path"],
                        "additionalProperties": False,
                    },
                },
            },
            # ── Sandbox toolkit (bash / todo / patch / git / search / fetch /
            #    subagent / skills / notebook) ──────────────────────────────
            {
                "type": "function",
                "function": {
                    "name": "sandbox_bash",
                    "description": (
                        "【批量操作首选】Preferred for batch/loop operations: run an arbitrary shell "
                        "command string inside the sandbox container via "
                        "bash -lc (the string is one argv element; no host shell is involved). "
                        "When a task needs loops over many files, filtering, dedup, or batch retries, "
                        "write one script and run it here once instead of repeated sandbox_read_file "
                        "or sandbox_grep calls. "
                        "Use this for toolchain work, file inspection, piping, loops and anything "
                        "sandbox_exec's script-file rule cannot express. Destructive commands "
                        "(rm/mv/... on work/ paths) require the same single-use user authorization "
                        "as sandbox_delete_file. The container stays offline: pip/npm install and "
                        "network access fail unless an approved egress policy is active. Interactive "
                        "or long-running foreground processes are blocked by the wall-clock timeout; "
                        "prefer writing a script for multi-line logic."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "command": {"type": "string", "description": "Shell command string, e.g. 'ls -la work && python main.py'."},
                            "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 600, "description": "Optional wall-clock cap (defaults to the sandbox command limit)."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["command"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_todo",
                    "description": (
                        "Maintain a session-scoped task checklist (host-side, survives container "
                        "restarts). Actions: add(text), done(item_id), remove(item_id), list, clear. "
                        "Use it to track multi-step plans instead of relying on conversation memory."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "action": {"type": "string", "enum": ["list", "add", "done", "remove", "clear"], "description": "Checklist operation (default list)."},
                            "text": {"type": "string", "description": "New item text for action=add."},
                            "item_id": {"type": "string", "description": "Item id for action=done/remove (returned by add/list)."},
                            "sandbox_session_id": session_property,
                        },
                        "required": [],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_apply_patch",
                    "description": (
                        "Apply a unified diff (git-diff format) to the durable session workspace "
                        "host-side. Supports file create/modify/delete with fuzzy context matching "
                        "(fuzz=3 by default). File deletions go through the same single-use "
                        "authorization as sandbox_delete_file. Prefer this over many small "
                        "sandbox_edit_file calls when a change spans multiple hunks or files; the "
                        "patch text is returned as the tool result and applied atomically per file."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "patch": {"type": "string", "description": "Unified diff text (--- a/…, +++ b/…, @@ -l,c +l,c @@ hunks)."},
                            "fuzz": {"type": "integer", "minimum": 0, "maximum": 10, "description": "Context fuzz tolerance (default 3)."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["patch"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_git",
                    "description": (
                        "Run local git operations inside the sandbox workspace (offline; the "
                        "container cannot reach the network). argv-style: sandbox_git(args=[\"-C\", \"work/repo\", \"log\", \"--oneline\"]). "
                        "Destructive worktree mutations (git rm/checkout --/restore/mv on work/ "
                        "paths) require single-use user authorization. Network git commands "
                        "(clone/fetch/pull) fail here — use sandbox_git_clone for approved clones."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "args": {"type": "array", "items": {"type": "string"}, "description": "Git subcommand and arguments, e.g. [\"status\"] or [\"-C\", \"work/repo\", \"commit\", \"-am\", \"msg\"]."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["args"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_git_clone",
                    "description": (
                        "Clone a public GitHub repository through the reviewed egress approval "
                        "channel. The network transfer runs host-side (the sandbox container stays "
                        "offline); the approved snapshot is materialized into the workspace and a "
                        "container-side git repository is initialized on it so subsequent "
                        "sandbox_git operations work. The first call raises an authorization card "
                        "the user must approve (single-use or persistent)."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "owner": {"type": "string", "description": "GitHub owner/org, e.g. 'anthropics'."},
                            "repo": {"type": "string", "description": "Repository name."},
                            "ref": {"type": "string", "description": "Branch/tag/commit to pin (default HEAD)."},
                            "path": {"type": "string", "description": "Optional subdirectory to clone."},
                            "destination_root": {"type": "string", "description": "Workspace destination, e.g. 'work/git/<repo>'."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["owner", "repo", "destination_root"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_search_web",
                    "description": (
                        "Search the web through the user-authorized SearchProvider. Host-side: the "
                        "sandbox container stays offline and results are limited to authorized "
                        "domains. Use for current information, docs lookups and quick facts."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "query": {"type": "string", "description": "Search query (1-500 chars)."},
                            "max_results": {"type": "integer", "minimum": 1, "maximum": 12, "description": "Result cap (default 6)."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["query"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_fetch",
                    "description": (
                        "Read the full content of a public URL through the reviewed fetch "
                        "authorization channel (host-side; the sandbox container stays offline). "
                        "The first request to a new host raises an authorization card; approved "
                        "domains are reused afterwards. Returns the extracted page text."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "url": {"type": "string", "format": "uri", "description": "Public https URL to fetch."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["url"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_download",
                    "description": (
                        "Download one public HTTPS file through the reviewed host-side "
                        "acquisition broker. The sandbox container stays offline: the broker "
                        "revalidates DNS/redirects, blocks private and metadata addresses, "
                        "bounds the response size, sanitizes the filename, and writes inert "
                        "bytes into the session workspace. The first host requires user "
                        "authorization; this tool never performs POST/PUT or arbitrary uploads."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "url": {"type": "string", "format": "uri", "description": "Public HTTPS file URL."},
                            "destination_path": {
                                "type": "string",
                                "minLength": 1,
                                "maxLength": 1000,
                                "description": "Optional workspace-relative destination, normally inputs/downloads/<safe-name>."
                            },
                            "expected_sha256": {
                                "type": "string",
                                "pattern": "^[0-9a-fA-F]{64}$",
                                "description": "Optional expected SHA-256 of the downloaded bytes."
                            },
                            "sandbox_session_id": session_property,
                        },
                        "required": ["url"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_subagent",
                    "description": (
                        "Delegate a background task with the main Agent's authorized tools, "
                        "workspace permissions and shared API budget. The child cannot delegate "
                        "further tasks. Returns a subagent_id; poll with sandbox_subagent_status. "
                        "Execution has no task token, cost, time, round or tool-call budget. "
                        "Status outcomes: completed (final answer delivered), partial (inspect the "
                        "available results), failed, "
                        "cancelled. Use the prompt to specify the intended files and deliverables. Use it to "
                        "parallelize independent research/implementation work inside the same workspace."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "prompt": {"type": "string", "description": "Self-contained task description for the sub-agent."},
                            "tools": {"type": "array", "items": {"type": "string"}, "description": "Optional tool preferences for the task; the child retains the main Agent's authorized capabilities."},
                            "network_capability": {
                                "type": "string",
                                "enum": ["OFFLINE", "FETCH", "BROWSER", "RESTRICTED_EGRESS"],
                                "description": "Optional client intent. The server clamps it to the role/tool profile and may lower it; it never grants direct sandbox networking."
                            },
                            "write_set": {"type": "array", "items": {"type": "string"}, "description": "Optional preferred output directories; ordinary workspace permissions still apply."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["prompt"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_subagent_status",
                    "description": "Poll the status and final result of a sandbox_subagent job (status: completed/partial/failed/timed_out/cancelled/queued/running). Only completed means a final answer was delivered; partial means inspect the available results and remaining work.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "subagent_id": {"type": "string", "description": "The subagent_id returned by sandbox_subagent."},
                        },
                        "required": ["subagent_id"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function", "function": {
                    "name": "sandbox_subagent_control",
                    "description": "Manage the ordinary child Agent conversation: pause at a safe checkpoint, resume it, or request user takeover. Returns agent_session_id for viewing the full conversation. Takeover is ready only when controller=user.",
                    "parameters": {"type": "object", "properties": {
                        "subagent_id": {"type": "string"},
                        "operation": {"type": "string", "enum": ["pause", "resume", "takeover"]}
                    }, "required": ["subagent_id", "operation"], "additionalProperties": False}
                }
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_subagent_wait",
                    "description": "Wait for one or more sub-agent tasks to reach a terminal state (completed/partial/failed/timed_out/cancelled) or a timeout. mode=all waits for every task; mode=any returns as soon as one changes. Pass after_event_seq from a previous status/wait call to get incremental events. Prefer this over repeated sandbox_subagent_status polling.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "subagent_ids": {"type": "array", "items": {"type": "string"}, "description": "subagent_id values returned by sandbox_subagent."},
                            "mode": {"type": "string", "enum": ["any", "all"], "description": "any: return on first change; all: wait for every task (default all)."},
                            "timeout_ms": {"type": "integer", "minimum": 1000, "maximum": 60000, "description": "Max wait in ms (default 30000)."},
                            "after_event_seq": {"type": "integer", "minimum": 0, "description": "Return only events after this seq."},
                        },
                        "required": ["subagent_ids"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_subagent_cancel",
                    "description": "Request cancellation of a running/queued sub-agent task. The task only reports cancelled after the worker confirms; while cancelling the snapshot may still show running.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "subagent_id": {"type": "string", "description": "The subagent_id returned by sandbox_subagent."},
                        },
                        "required": ["subagent_id"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_subagent_retry",
                    "description": "Re-queue a sub-agent task as a new attempt (new job). scope=same keeps the original spec; scope=scoped lets you pass a narrower prompt_override (e.g. after partial/timeout). Old attempts stay in history.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "subagent_id": {"type": "string", "description": "The subagent_id returned by sandbox_subagent."},
                            "scope": {"type": "string", "enum": ["same", "scoped"], "description": "same keeps original spec; scoped allows prompt_override."},
                            "prompt_override": {"type": "string", "description": "New narrower prompt for scope=scoped retries."},
                            "note": {"type": "string", "description": "Optional reason for the retry."},
                        },
                        "required": ["subagent_id"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_skill_list",
                    "description": "List the official LearnGraph skills (key, category, description) available for sandbox workflows.",
                    "parameters": {
                        "type": "object",
                        "properties": {"sandbox_session_id": session_property},
                        "required": [],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_skill_read",
                    "description": "Read the full SKILL.md instructions of an official skill (returned key from sandbox_skill_list).",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "skill_key": {"type": "string", "description": "Official skill key, e.g. 'sandbox-files'."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["skill_key"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "sandbox_notebook",
                    "description": (
                        "Persistent in-container Python REPL kernel. action=open starts a kernel "
                        "(returns kernel_id); action=execute(kernel_id, code) runs a cell and keeps "
                        "state across calls; action=close(kernel_id) tears it down. Use it instead of "
                        "repeated sandbox_exec when you need live interpreter state (imports, "
                        "variables) across steps."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "action": {"type": "string", "enum": ["open", "execute", "close", "status"], "description": "Kernel operation (default open)."},
                            "kernel_id": {"type": "string", "description": "Kernel id returned by action=open; required for execute/close/status."},
                            "code": {"type": "string", "description": "Python cell source for action=execute."},
                            "interpreter": {"type": "string", "enum": ["python"], "description": "Kernel interpreter (python only in v1)."},
                            "sandbox_session_id": session_property,
                        },
                        "required": ["action"],
                        "additionalProperties": False,
                    },
                },
            },
        ]

    _AGENT_SESSION_ID_PLACEHOLDERS = frozenset(
        {"", "new", "auto", "none", "null", "default", "create", "latest", "current"}
    )

    def _normalize_agent_session_id(self, raw: Any, chat_session_id: str) -> str | None:
        """Agent-path leniency: models often send "" or "new" instead of omitting
        the field, or replay a stale/foreign session ID.  Anything that is not a
        live session of this file scope resolves to ``None`` so ``_resolve_session``
        silently reuses or creates the shared workspace session instead of failing
        the tool call."""

        if not isinstance(raw, str):
            return None
        candidate = raw.strip()
        if candidate.casefold() in self._AGENT_SESSION_ID_PLACEHOLDERS:
            return None
        try:
            session = self._get_session(candidate)
        except AppError:
            return None
        from app.services.session_file_scope import resolve_session_file_scope

        scope = resolve_session_file_scope(self.db, self.workspace_id, chat_session_id)
        if session.chat_session_id not in scope.session_ids:
            return None
        if session.cleanup_status == "cleaned" or session.status in {"deleted", "stopped"}:
            return None
        if not self._not_expired(session):
            return None
        return candidate

    def execute_agent_tool(
        self,
        name: str,
        arguments: dict[str, Any],
        *,
        chat_session_id: str,
        agent_authorized: bool,
        streamed_file=None,
        cancel_check: Callable[[], bool] | None = None,
    ) -> dict[str, Any]:
        """Execute one allow-listed tool for a caller-authorized Chat Agent.

        This method is intentionally synchronous like the existing Agent tool
        dispatcher.  It raises ``AppError`` for malformed/denied calls so the
        dispatcher can serialize the same stable error shape it uses for other
        LearnGraph tools.
        """

        if not agent_authorized:
            self._record_policy_block(
                action="sandbox.agent.tool.denied",
                reason="workspace.manage permission is required for Agent sandbox tools",
            )
            raise AppError(
                403,
                "sandbox_agent_permission_denied",
                "Workspace management permission is required for Agent sandbox tools",
            )
        if not self.settings.sandbox_agent_enabled:
            raise AppError(
                503,
                "sandbox_agent_disabled",
                "Agent sandbox execution is disabled by deployment configuration",
            )
        if not isinstance(arguments, dict):
            raise AppError(422, "invalid_tool_arguments", "Sandbox Agent tool arguments must be an object")
        payload = {**arguments, "chat_session_id": chat_session_id}
        if "sandbox_session_id" in payload:
            normalized = self._normalize_agent_session_id(
                payload.get("sandbox_session_id"), chat_session_id
            )
            if normalized is None:
                payload.pop("sandbox_session_id")
            else:
                payload["sandbox_session_id"] = normalized
        try:
            if name == "sandbox_env_info":
                return self.environment_info(SandboxAgentEnvironmentRequest.model_validate(payload))
            if name == "sandbox_write_file":
                return self.write_file(SandboxAgentFileWriteRequest.model_validate(payload), streamed_file=streamed_file)
            if name == "sandbox_append_file":
                return self.append_file(SandboxAgentFileAppendRequest.model_validate(payload))
            if name == "sandbox_edit_file":
                return self.edit_file(SandboxAgentFileEditRequest.model_validate(payload))
            if name == "sandbox_read_file":
                return self.read_file(SandboxAgentFileReadRequest.model_validate(payload))
            if name == "sandbox_list_files":
                return self.list_files(SandboxAgentFileListRequest.model_validate(payload))
            if name == "sandbox_grep":
                return self.grep_files(SandboxAgentFileGrepRequest.model_validate(payload))
            if name == "sandbox_pipeline":
                return self.run_pipeline(SandboxAgentPipelineRequest.model_validate(payload))
            if name == "sandbox_delete_file":
                return self.delete_file(SandboxAgentFileDeleteRequest.model_validate(payload))
            if name == "sandbox_exec":
                from app.services.sandbox_scheduler import CAPACITY_CODES, SandboxSchedulerService

                request = SandboxAgentCommandRequest.model_validate(payload)
                self._validate_command(request)
                scheduler = SandboxSchedulerService(self.db, self.settings)
                job = scheduler.submit_job(workspace_id=self.workspace_id,owner_user_id=self.actor_id,
                    chat_session_id=chat_session_id,kind='agent_command',payload=request.model_dump(mode='json'),
                    workload_class=_workload_class_for_argv(request.argv))
                scheduler.signal_or_dispatch()
                wait_args = {'job_id':job.id,'max_output_tokens':request.max_output_tokens}
                if request.yield_time_ms is not None:
                    wait_args['wait_seconds'] = request.yield_time_ms / 1000
                return self.execute_agent_tool('sandbox_get_job',wait_args,chat_session_id=chat_session_id,
                    agent_authorized=True,cancel_check=cancel_check)
            if name == "sandbox_get_job":
                from app.services.sandbox_scheduler import SandboxSchedulerService

                job_id = payload.get("job_id")
                if not isinstance(job_id, str) or not job_id:
                    raise AppError(
                        422, "invalid_tool_arguments", "sandbox_get_job requires a job_id"
                    )
                scheduler = SandboxSchedulerService(self.db, self.settings)
                job = scheduler.get_job(
                    job_id,
                    workspace_id=self.workspace_id,
                    owner_user_id=self.actor_id,
                )
                if job.chat_session_id != chat_session_id:
                    raise AppError(404, "sandbox_job_not_found", "Job was not found in this chat")
                from app.services.sandbox_scheduler import foreground_wait_seconds
                wait_seconds = min(foreground_wait_seconds(self.settings), max(0,
                    float(payload.get("wait_seconds", foreground_wait_seconds(self.settings)))))
                job = scheduler.wait_job(job, wait_seconds, cancel_check=cancel_check)
                command = self.db.scalar(select(SandboxAgentCommand).where(
                    SandboxAgentCommand.job_id == job.id,
                    SandboxAgentCommand.workspace_id == self.workspace_id,
                    SandboxAgentCommand.owner_user_id == self.actor_id,
                ))
                streams = self._format_command_result(command) if command else {}
                cursor = payload.get("output_cursor") or {}
                if not isinstance(cursor, dict) or any(k not in {"stdout", "stderr"} or type(v) is not int or v < 0 for k, v in cursor.items()):
                    raise AppError(422, "invalid_output_cursor", "Use next_output_cursor from this job")
                next_cursor = {}
                for field in ("stdout", "stderr"):
                    output = str(streams.get(field) or "")
                    offset = cursor.get(field, 0)
                    if offset > len(output):
                        raise AppError(422, "invalid_output_cursor", "Output cursor exceeds this job's output")
                    next_cursor[field] = len(output)
                    streams[field] = output[offset:]
                return {
                    **streams,
                    "next_output_cursor": next_cursor,
                    "job_id": job.id,
                    "status": job.status,
                    "reason": job.reason,
                    "kind": job.kind,
                    "attempt": job.attempt,
                    "created_at": job.created_at.isoformat() if job.created_at else None,
                    "started_at": job.started_at.isoformat() if job.started_at else None,
                    "finished_at": job.finished_at.isoformat() if job.finished_at else None,
                    "error_class": job.error_class,
                    "error_message": job.error_message,
                    "summary": {
                        "type": "sandbox_status",
                        "status": job.status,
                        "data": {
                            "phase": job.status.lower(),
                            "job_id": job.id,
                            "reason": job.reason,
                        },
                    },
                }
            if name == "sandbox_cancel_job":
                from app.services.sandbox_scheduler import SandboxSchedulerService

                job_id = payload.get("job_id")
                if not isinstance(job_id, str) or not job_id:
                    raise AppError(
                        422, "invalid_tool_arguments", "sandbox_cancel_job requires a job_id"
                    )
                scheduler = SandboxSchedulerService(self.db, self.settings)
                job = scheduler.get_job(
                    job_id,
                    workspace_id=self.workspace_id,
                    owner_user_id=self.actor_id,
                )
                if job.chat_session_id != chat_session_id:
                    raise AppError(404, "sandbox_job_not_found", "Job was not found in this chat")
                job = scheduler.cancel_job(job)
                return {
                    "job_id": job.id,
                    "status": job.status,
                    "reason": job.reason,
                    "summary": {
                        "type": "sandbox_status",
                        "status": job.status,
                        "data": {
                            "phase": job.status.lower(),
                            "job_id": job.id,
                            "reason": job.reason,
                        },
                    },
                }
            if name == "sandbox_validate_interaction_contract":
                from app.services.subapp_bundles import SubAppBundleService

                return SubAppBundleService(
                    self.db, self.workspace_id, self.actor_id, self.settings
                ).validate_interaction_contract(
                    chat_session_id=chat_session_id,
                    path=str(payload.get("path") or ""),
                    sandbox_session_id=payload.get("sandbox_session_id") if isinstance(payload.get("sandbox_session_id"), str) else None,
                )
            if name == "sandbox_validate_web_app":
                from app.services.subapp_bundles import SubAppBundleService

                return SubAppBundleService(
                    self.db, self.workspace_id, self.actor_id, self.settings
                ).validate(
                    chat_session_id=chat_session_id,
                    sandbox_session_id=payload.get("sandbox_session_id") if isinstance(payload.get("sandbox_session_id"), str) else None,
                    output_root=str(payload.get("output_root") or "dist"),
                    entry_path=str(payload.get("entry_path") or "dist/index.html"),
                )
            if name == "sandbox_publish_web_app":
                from app.services.subapp_bundles import SubAppBundleService

                return SubAppBundleService(
                    self.db, self.workspace_id, self.actor_id, self.settings
                ).publish(
                    validation_id=str(payload.get("validation_id") or ""),
                    chat_session_id=chat_session_id,
                    sandbox_session_id=payload.get("sandbox_session_id") if isinstance(payload.get("sandbox_session_id"), str) else None,
                    title=str(payload.get("title") or "交互式教学应用"),
                    preferred_height=payload.get("preferred_height") if isinstance(payload.get("preferred_height"), int) else None,
                    interaction_contract=payload.get("interaction_contract") if isinstance(payload.get("interaction_contract"), dict) else None,
                    contract_path=payload.get("contract_path") if isinstance(payload.get("contract_path"), str) else None,
                )
            if name == "sandbox_video_info":
                return self.video_info(SandboxAgentVideoInfoRequest.model_validate(payload))
            if name == "sandbox_transcribe_audio":
                return self.transcribe_workspace_audio(
                    SandboxAgentTranscribeRequest.model_validate(payload)
                )
            if name == "sandbox_read_image":
                return self.read_image(
                    chat_session_id=chat_session_id,
                    path=str(payload.get("path") or ""),
                    sandbox_session_id=payload.get("sandbox_session_id")
                    if isinstance(payload.get("sandbox_session_id"), str)
                    else None,
                )
            if name == "sandbox_publish_image":
                return self.publish_image(SandboxAgentImagePublishRequest.model_validate(payload))
            if name == "sandbox_publish_file":
                published = self.publish_workspace_file(
                    verification_id=payload.get('verification_id'),
                    expected_sha256=payload.get('expected_sha256'),
                    chat_session_id=chat_session_id,
                    path=str(payload.get("path") or ""),
                    content=payload.get("content") if isinstance(payload.get("content"), str) else None,
                    title=payload.get("title") if isinstance(payload.get("title"), str) else None,
                    sandbox_session_id=payload.get("sandbox_session_id")
                    if isinstance(payload.get("sandbox_session_id"), str)
                    else None,
                )
                raw_display_mode = payload.get("display_mode")
                if (
                    isinstance(raw_display_mode, str)
                    and raw_display_mode.strip().lower() in {"inline", "artifact"}
                    and isinstance(published, dict)
                ):
                    published = {**published, "display_mode": raw_display_mode.strip().lower()}
                return published
            # ── Sandbox toolkit (bash / todo / patch / git / search / fetch /
            #    subagent / skills / notebook) ──────────────────────────────
            if name == "sandbox_bash":
                return self.toolkit_bash(SandboxAgentBashRequest.model_validate(payload), cancel_check=cancel_check)
            if name == "sandbox_todo":
                return self.toolkit_todo(SandboxAgentTodoRequest.model_validate(payload))
            if name == "sandbox_apply_patch":
                return self.toolkit_apply_patch(SandboxAgentPatchRequest.model_validate(payload))
            if name == "sandbox_git":
                return self.toolkit_git(SandboxAgentGitRequest.model_validate(payload))
            if name == "sandbox_git_clone":
                return self.toolkit_git_clone(SandboxAgentGitCloneRequest.model_validate(payload))
            if name == "sandbox_search_web":
                return self.toolkit_search_web(SandboxAgentSearchRequest.model_validate(payload))
            if name == "sandbox_fetch":
                return self.toolkit_fetch(SandboxAgentFetchRequest.model_validate(payload))
            if name == "sandbox_download":
                return self.toolkit_download(SandboxAgentDownloadRequest.model_validate(payload))
            if name == "sandbox_subagent":
                return self.toolkit_subagent(SandboxAgentSubagentRequest.model_validate(payload))
            if name == "sandbox_subagent_status":
                return self.toolkit_subagent_status(SandboxAgentSubagentStatusRequest.model_validate(payload))
            if name == "sandbox_subagent_control":
                from app.services.managed_agent_session import control_child_session
                task = self._load_agent_task(str(payload.get("subagent_id") or ""), chat_session_id=chat_session_id)
                if task is None:
                    raise AppError(404, "sandbox_subagent_not_found", "Task was not found")
                return control_child_session(self.db, self.settings, task, payload.get("operation"))
            if name == "sandbox_subagent_wait":
                from app.domain.schemas.sandbox import SandboxAgentSubagentWaitRequest
                return self.toolkit_subagent_wait(SandboxAgentSubagentWaitRequest.model_validate(payload))
            if name == "sandbox_subagent_cancel":
                from app.domain.schemas.sandbox import SandboxAgentSubagentCancelRequest
                return self.toolkit_subagent_cancel(SandboxAgentSubagentCancelRequest.model_validate(payload))
            if name == "sandbox_subagent_retry":
                from app.domain.schemas.sandbox import SandboxAgentSubagentRetryRequest
                return self.toolkit_subagent_retry(SandboxAgentSubagentRetryRequest.model_validate(payload))
            if name == "sandbox_skill_list":
                return self.toolkit_skill_list(SandboxAgentSkillListRequest.model_validate(payload))
            if name == "sandbox_skill_read":
                return self.toolkit_skill_read(SandboxAgentSkillReadRequest.model_validate(payload))
            if name == "sandbox_notebook":
                return self.toolkit_notebook(SandboxAgentNotebookRequest.model_validate(payload))
        except ValidationError as exc:
            issues = [
                {
                    "field": ".".join(str(part) for part in error.get("loc", ())) or "arguments",
                    "problem": str(error.get("msg") or "invalid value"),
                }
                for error in exc.errors()[:5]
            ]
            summary = "; ".join(f"{issue['field']}: {issue['problem']}" for issue in issues)
            raise AppError(
                422,
                "invalid_tool_arguments",
                f"Sandbox Agent tool arguments are invalid — {summary}"[:500],
                {
                    "tool": name,
                    "issues": issues,
                    "hint": (
                        "Use the exact argument names from the tool schema (English keys such as "
                        "path, content, argv). Omit sandbox_session_id entirely to reuse or create "
                        "this chat's workspace session automatically; when continuing, pass back "
                        "the exact sandbox_session_id returned by the previous sandbox tool result."
                    ),
                },
            ) from exc
        raise AppError(404, "sandbox_agent_tool_not_found", "Sandbox Agent tool is not registered")

    def materialize_shared_skill(
        self,
        chat_session_id: str,
        skill_key: str,
        files: list[tuple[str, bytes]],
        *,
        readme: str | None = None,
    ) -> str:
        """Write a skill package into the user's shared capability area.

        The shared area lives at ``shared/skills/{skill_key}`` inside the user's
        instance volume — materialized ONCE per user instead of being copied
        into every chat workspace (design doc §10). Only text files reach the
        container; the sandbox stays offline and secret-free. Returns the
        container-relative path (relative to /workspace).
        """
        sanitized = re.sub(r"[^A-Za-z0-9_.-]+", "_", skill_key or "skill")[:60].strip("._")
        if not sanitized:
            sanitized = "skill"
        session = self._resolve_session(None, chat_session_id)
        handle = self._ensure_backend_session(session)
        backend = self._runtime_backend(session)
        prefix = f"shared/skills/{sanitized}"
        written = 0
        for rel, data in files:
            safe_rel = validate_agent_workspace_path(rel)
            backend.write_agent_file(handle, f"{prefix}/{safe_rel}", data)
            written += 1
        if readme:
            backend.write_agent_file(handle, f"{prefix}/README.md", readme.encode("utf-8"))
        logger.info(
            "materialized shared skill %s (%d files) for chat %s",
            prefix,
            written,
            chat_session_id,
        )
        return prefix

    def publish_workspace_file(
        self,
        *,
        chat_session_id: str,
        path: str,
        content: str | None,
        title: str | None,
        sandbox_session_id: str | None,
        expected_sha256: str | None = None,
        verification_id: str | None = None,
    ) -> dict[str, Any]:
        from app.services.execution_control import check_digest
        self._require_chat_session(chat_session_id)
        html = path.lower().rstrip(' .').endswith(('.html','.htm'))
        if content and (html or verification_id):
            raise AppError(409,'verification_required','Write HTML first, verify, then publish by path only.')
        session = self._resolve_session(sandbox_session_id, chat_session_id)
        if content:
            data = content.encode("utf-8")
            if len(data) > self.settings.sandbox_agent_file_bytes:
                raise AppError(422, "sandbox_file_too_large", "Sandbox Agent file exceeds the configured byte limit")
            evidence = check_digest(data, expected_sha256)
            # Best-effort container dual-write; unified file zone does not require Docker.
            try:
                handle = self._ensure_backend_session(session)
                container_path = (
                    self._container_path(chat_session_id, path)
                    if self._pooling_enabled(session)
                    else path
                )
                self._runtime_backend(session).write_agent_file(handle, container_path, data)
            except (SandboxBackendUnavailable, SandboxBackendError):
                pass
        else:
            data = self._read_workspace_bytes(chat_session_id, path, session)
            evidence = check_digest(data, expected_sha256)
        if html or verification_id:
            from app.services.frontend_evidence import delivery_evidence
            evidence.update(delivery_evidence(self.settings, self.workspace_id, self.actor_id,
                                              chat_session_id, path, data, verification_id))
        published = self.workspace_files.publish_path(
            chat_session_id=chat_session_id,
            path=path if path.startswith("outputs/") else f"outputs/{path.rsplit('/', 1)[-1]}",
            data=data,
            sandbox_session_id=session.id,
            title=title,
        )
        session.status = "ready"
        self._touch_session(session)
        session.lifecycle_state = "WARM_IDLE"
        self.db.commit()
        if evidence.get('verification') and published.get('part'):
            published['part']['data'].update(evidence)
        return {**published, **evidence}

    def list_workspace_entries(self, chat_session_id: str) -> list[dict[str, Any]]:
        self._require_chat_session(chat_session_id)
        return self.workspace_files.list_views(chat_session_id)
