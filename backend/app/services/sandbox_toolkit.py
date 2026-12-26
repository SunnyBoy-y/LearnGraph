"""Sandbox toolkit mixin: bash / todo / patch / git / search / fetch /
subagent / skills / notebook tools for the Agent workspace service.

The mixin is composed into ``SandboxAgentWorkspaceService``; every method
returns an OpenAI-compatible tool result dict or raises ``AppError`` with the
stable error shape used by the Agent dispatcher.

Security invariants (see doc/sandbox-toolkit-design.md):
- the sandbox container stays offline; search/fetch/git-clone run host-side
  through the reviewed authorization pipeline;
- destructive workspace mutations go through the single-use grant flow;
- argv policy lives in ``app.providers.remote.sandbox.validate_agent_argv``.
"""

from __future__ import annotations

import hashlib
import logging
import time
from typing import Any

from sqlalchemy import func, select, update

from app.core.errors import AppError
from app.domain.models import (
    EXTERNAL_ACQUISITION_CAPABILITY,
    FetchAuthorizationRequest,
    SandboxKernel,
    SandboxTodo,
    UserWebFetchPolicy,
    WorkspaceSetting,
    new_id,
    utc_now,
)
from app.domain.schemas.sandbox import (
    SandboxAgentBashRequest,
    SandboxAgentCommandRequest,
    SandboxAgentFileDeleteRequest,
    SandboxAgentFileWriteRequest,
    SandboxAgentDownloadRequest,
    SandboxAgentFetchRequest,
    SandboxAgentGitCloneRequest,
    SandboxAgentGitRequest,
    SandboxAgentNotebookRequest,
    SandboxAgentPatchRequest,
    SandboxAgentSearchRequest,
    SandboxAgentSkillListRequest,
    SandboxAgentSkillReadRequest,
    SandboxAgentSubagentRequest,
    SandboxAgentSubagentCancelRequest,
    SandboxAgentSubagentRetryRequest,
    SandboxAgentSubagentStatusRequest,
    SandboxAgentSubagentWaitRequest,
    SandboxAgentTodoRequest,
)
from app.providers.remote.fetch import FetchProviderError, FetchProviderTimeout, UnsafeFetchURL, require_public_http_url
from app.providers.remote.sandbox import (
    SandboxBackendError,
    SandboxBackendUnavailable,
    SandboxCapabilityMismatch,
    validate_agent_workspace_path,
)
from app.providers.remote.search import SearchProviderError, SearchProviderQueryError, SearchProviderTimeout
from app.services.sandbox_diff import DiffApplyError, DiffParseError, apply_hunks, parse_unified_diff
from app.services.agent_execution_profiles import (
    AgentProfileError,
    resolve_agent_execution_profile,
    clamp_network_capability,
)

logger = logging.getLogger(__name__)


class SandboxToolkitMixin:
    """Tool implementations for the extended sandbox tool set."""

    # ── shared helpers ────────────────────────────────────────────────────────

    def _format_command_result(self, command: Any) -> dict[str, Any]:
        """Shape a persisted SandboxAgentCommand into the sandbox_exec-style
        tool result consumed by the Agent dispatcher."""
        return {
            "id": command.id,
            "job_id": getattr(command, "job_id", None),
            "sandbox_session_id": command.sandbox_session_id,
            "status": command.status,
            "exit_code": command.exit_code,
            "error_class": command.error_class,
            "stdout": command.stdout_summary,
            "stderr": command.stderr_summary,
            "timed_out": command.timed_out,
            "truncated": command.truncated,
            "summary": {
                "type": "sandbox_status",
                "status": command.status,
                "data": {
                    "phase": "completed" if command.status == "completed" else "failed",
                    "argv_redacted": command.argv_redacted,
                    "exit_code": command.exit_code,
                    "latency_ms": command.latency_ms,
                    "stdout_summary": (command.stdout_summary or "")[:400],
                    "stderr_summary": (command.stderr_summary or "")[:400],
                    "sandbox_session_id": command.sandbox_session_id,
                    "chat_session_id": command.chat_session_id,
                },
            },
        }

    def _run_exec_command(
        self,
        *,
        chat_session_id: str,
        argv: list[str],
        sandbox_session_id: str | None,
        timeout_seconds: int | None = None,
    ) -> dict[str, Any]:
        """Run an argv command through the standard command pipeline."""
        command = self.execute_command(
            SandboxAgentCommandRequest(
                chat_session_id=chat_session_id,
                argv=argv,
                cwd=".",
                sandbox_session_id=sandbox_session_id,
                runtime="python-node",
            ),
            idempotency_key=None,
            timeout_seconds=timeout_seconds,
        )
        return self._format_command_result(command)

    # ── sandbox_bash ─────────────────────────────────────────────────────────

    def toolkit_bash(self, payload: SandboxAgentBashRequest, *, cancel_check=None) -> dict[str, Any]:
        if not self.settings.sandbox_bash_enabled:
            raise AppError(503, "sandbox_bash_disabled", "Sandbox shell execution is disabled by configuration")
        command = payload.command
        if len(command) > self.settings.sandbox_bash_max_chars:
            raise AppError(422, "sandbox_bash_too_long", "Sandbox shell command exceeds the configured length limit")
        if "\x00" in command or "\r" in command:
            raise AppError(422, "sandbox_bash_invalid", "Sandbox shell command contains invalid control characters")
        timeout = payload.timeout_seconds
        if timeout is not None:
            timeout = max(1, min(timeout, self.settings.sandbox_wall_time_seconds))
        return self.execute_agent_tool("sandbox_exec", {
            "command": command, "sandbox_session_id": payload.sandbox_session_id,
            "timeout_seconds": timeout,
        }, chat_session_id=payload.chat_session_id, agent_authorized=True, cancel_check=cancel_check)

    # ── sandbox_todo ─────────────────────────────────────────────────────────

    def toolkit_todo(self, payload: SandboxAgentTodoRequest) -> dict[str, Any]:
        self._require_chat_session(payload.chat_session_id)
        session_id = payload.sandbox_session_id
        if session_id:
            session = self._get_session(session_id)
        else:
            session = None
        record = self.db.scalar(
            select(SandboxTodo).where(
                SandboxTodo.workspace_id == self.workspace_id,
                SandboxTodo.owner_user_id == self.actor_id,
                SandboxTodo.chat_session_id == payload.chat_session_id,
            )
        )
        if record is None:
            record = SandboxTodo(
                id=new_id(),
                workspace_id=self.workspace_id,
                owner_user_id=self.actor_id,
                chat_session_id=payload.chat_session_id,
                sandbox_session_id=session.id if session else None,
                items=[],
                revision=0,
            )
            self.db.add(record)
            self.db.flush()

        action = payload.action
        items = list(record.items or [])
        now = utc_now().isoformat()
        if action == "add":
            if not payload.text:
                raise AppError(422, "invalid_tool_arguments", "sandbox_todo add requires a text field")
            items.append(
                {
                    "id": new_id()[:12],
                    "text": payload.text[:500],
                    "status": "open",
                    "created_at": now,
                    "updated_at": now,
                }
            )
        elif action == "done":
            item = next((entry for entry in items if entry.get("id") == payload.item_id), None)
            if item is None:
                raise AppError(404, "sandbox_todo_item_not_found", "Todo item was not found")
            item["status"] = "done"
            item["updated_at"] = now
        elif action == "remove":
            before = len(items)
            items = [entry for entry in items if entry.get("id") != payload.item_id]
            if len(items) == before:
                raise AppError(404, "sandbox_todo_item_not_found", "Todo item was not found")
        elif action == "clear":
            items = []
        record.items = items
        record.revision += 1
        record.sandbox_session_id = session.id if session else record.sandbox_session_id
        record.updated_at = utc_now()
        self.db.commit()
        self.db.refresh(record)
        return {
            "sandbox_session_id": record.sandbox_session_id,
            "action": action,
            "revision": record.revision,
            "items": record.items,
            "open_count": sum(1 for entry in record.items if entry.get("status") != "done"),
        }

    # ── sandbox_apply_patch ──────────────────────────────────────────────────

    def toolkit_apply_patch(self, payload: SandboxAgentPatchRequest) -> dict[str, Any]:
        patch_bytes = len(payload.patch.encode("utf-8"))
        if patch_bytes > self.settings.sandbox_patch_max_bytes:
            raise AppError(422, "sandbox_patch_too_large", "Sandbox patch exceeds the configured byte limit")
        try:
            files = parse_unified_diff(payload.patch)
        except DiffParseError as exc:
            raise AppError(422, "sandbox_patch_parse_error", f"Patch could not be parsed: {exc}") from exc

        changed: list[dict[str, Any]] = []
        for file in files:
            old_path = "/dev/null" if file.is_create else file.old_path
            new_path = "/dev/null" if file.is_delete else file.new_path
            target = new_path if not file.is_delete else old_path
            try:
                target = validate_agent_workspace_path(target)
            except SandboxCapabilityMismatch as exc:
                raise AppError(422, "sandbox_path_blocked", str(exc)) from exc
            if file.is_delete:
                self.delete_file(
                    SandboxAgentFileDeleteRequest(
                        chat_session_id=payload.chat_session_id,
                        path=target,
                        sandbox_session_id=payload.sandbox_session_id,
                    )
                )
                changed.append({"path": target, "action": "delete"})
                continue
            if file.is_create:
                content = _render_create_content(file)
                self.write_file(
                    SandboxAgentFileWriteRequest(
                        chat_session_id=payload.chat_session_id,
                        path=target,
                        content=content,
                        sandbox_session_id=payload.sandbox_session_id,
                    )
                )
                changed.append({"path": target, "action": "create", "lines": file.hunks[0].new_count if file.hunks else 0})
                continue
            try:
                # Agent-facing reads are paginated. A patch must load the
                # complete mutation source or it can silently drop the tail.
                current, _digest = self._read_text_for_mutation(
                    chat_session_id=payload.chat_session_id, path=target,
                    sandbox_session_id=payload.sandbox_session_id,
                )
            except AppError as exc:
                if exc.code != "sandbox_file_unavailable":
                    raise
                raise AppError(
                    422,
                    "sandbox_patch_missing_file",
                    f"Patch targets a file that does not exist in the workspace: {target}",
                ) from exc
            try:
                updated = apply_hunks(current, file.hunks, fuzz=payload.fuzz)
            except DiffApplyError as exc:
                raise AppError(
                    422,
                    "sandbox_patch_apply_error",
                    f"Patch hunk does not match {target}: {exc}",
                ) from exc
            self.write_file(
                SandboxAgentFileWriteRequest(
                    chat_session_id=payload.chat_session_id,
                    path=target,
                    content=updated,
                    sandbox_session_id=payload.sandbox_session_id,
                )
            )
            changed.append({"path": target, "action": "modify"})
        return {
            "sandbox_session_id": payload.sandbox_session_id,
            "files_changed": changed,
            "summary": {"type": "sandbox_status", "status": "completed", "data": {"phase": "completed", "files_changed": changed}},
        }

    # ── sandbox_git ──────────────────────────────────────────────────────────

    def toolkit_git(self, payload: SandboxAgentGitRequest) -> dict[str, Any]:
        if not self.settings.sandbox_git_enabled:
            raise AppError(503, "sandbox_git_disabled", "Sandbox git is disabled by configuration")
        if not payload.args:
            raise AppError(422, "invalid_tool_arguments", "sandbox_git requires an args list")
        if payload.args[0] == "clone":
            raise AppError(
                422,
                "sandbox_git_clone_required",
                "git clone must go through the approved sandbox_git_clone tool (reviewed egress)",
            )
        return self._run_exec_command(
            chat_session_id=payload.chat_session_id,
            argv=["git", *payload.args],
            sandbox_session_id=payload.sandbox_session_id,
        )

    def toolkit_git_clone(self, payload: SandboxAgentGitCloneRequest) -> dict[str, Any]:
        if not self.settings.sandbox_git_enabled:
            raise AppError(503, "sandbox_git_disabled", "Sandbox git is disabled by configuration")
        from app.services.egress_approvals import EgressApprovalService
        from app.services.external_acquisition import (
            AcquisitionApprovalRequired,
            ExternalAcquisitionService,
        )

        acquisition = ExternalAcquisitionService(
            self.db, self.workspace_id, self.actor_id, self.settings
        )
        normalized = {
            "owner": payload.owner.strip(),
            "repo": payload.repo.strip(),
            "ref": payload.ref.strip() or "HEAD",
            "path": payload.path.strip(),
            "destination_root": payload.destination_root.strip(),
        }
        _spec, spec_sha = acquisition.canonical_spec("github_snapshot", normalized)
        approval_service = EgressApprovalService(
            self.db,
            self.workspace_id,
            self.settings,
            capability=EXTERNAL_ACQUISITION_CAPABILITY,
        )
        allowed_hosts = set(approval_service.effective_allowed_hosts(actor_id=self.actor_id))
        purpose = f"克隆 GitHub 源码 {normalized['owner']}/{normalized['repo']}@{normalized['ref']}"
        try:
            result = acquisition.download_github_source(
                chat_session_id=payload.chat_session_id,
                allowed_hosts=allowed_hosts,
                request_spec_sha256=spec_sha,
                **normalized,
            )
        except AcquisitionApprovalRequired as exc:
            request = approval_service.create_request(
                hostname=exc.hostname,
                requested_by=self.actor_id,
                chat_session_id=payload.chat_session_id,
                purpose=purpose,
                request_context={
                    "tool_name": "sandbox_git_clone",
                    "tool_label": "沙箱 Git 克隆工具",
                    "origin": "sandbox_toolkit",
                    "request_spec_sha256": spec_sha,
                    "resource_summary": purpose,
                    "destination_path": normalized["destination_root"],
                },
                dedupe_key=f"acquire:{spec_sha[:32]}:{exc.hostname}"[:80],
            )
            if request.status == "approved":
                return self.toolkit_git_clone(payload)
            raise AppError(
                403,
                "egress_authorization_required",
                "沙箱 Git 克隆需要用户授权",
                details={
                    "authorization_request_id": request.id,
                    "tool_name": "sandbox_git_clone",
                    "tool_label": "沙箱 Git 克隆工具",
                    "hostname": request.hostname,
                    "request_spec_sha256": spec_sha,
                    "resource_summary": purpose,
                    "destination_path": normalized["destination_root"],
                    "message_zh": f"{purpose}，需要访问主机 {request.hostname}，是否批准？",
                },
            )
        self._git_init_snapshot(
            chat_session_id=payload.chat_session_id,
            destination_root=normalized["destination_root"],
            commit_message=f"snapshot {normalized['owner']}/{normalized['repo']}@{normalized['ref']}",
        )
        return {
            "sandbox_session_id": payload.sandbox_session_id,
            "owner": normalized["owner"],
            "repo": normalized["repo"],
            "ref": normalized["ref"],
            "commit_sha": result.get("commit_sha"),
            "manifest_sha256": result.get("manifest_sha256"),
            "destination_root": normalized["destination_root"],
            "file_count": result.get("file_count"),
            "total_bytes": result.get("total_bytes"),
            "git_initialized": True,
            "summary": {
                "type": "sandbox_status",
                "status": "completed",
                "data": {"phase": "completed", "kind": "git_clone", "destination_root": normalized["destination_root"]},
            },
        }

    def _git_init_snapshot(
        self, *, chat_session_id: str, destination_root: str, commit_message: str
    ) -> None:
        """Best-effort container-side git repository on a host-acquired snapshot."""
        try:
            validate_agent_workspace_path(destination_root)
        except SandboxCapabilityMismatch:
            return
        commands = [
            ["git", "-C", destination_root, "init", "-q"],
            ["git", "-C", destination_root, "config", "user.email", "learngraph-agent@localhost"],
            ["git", "-C", destination_root, "config", "user.name", "LearnGraph Agent"],
            ["git", "-C", destination_root, "add", "-A"],
            ["git", "-C", destination_root, "commit", "-q", "-m", commit_message[:200]],
        ]
        for argv in commands:
            try:
                self.execute_command(
                    SandboxAgentCommandRequest(
                        chat_session_id=chat_session_id,
                        argv=argv,
                        cwd=".",
                        sandbox_session_id=None,
                        runtime="python-node",
                    ),
                    idempotency_key=None,
                )
            except (AppError, SandboxBackendError, SandboxBackendUnavailable):
                logger.exception("best-effort git snapshot init failed: %s", argv[:2])
                return

    # ── sandbox_search_web / sandbox_fetch (host-side, offline container) ─────

    def _effective_fetch_policy(self) -> dict[str, Any]:
        setting = self.db.scalar(
            select(WorkspaceSetting).where(
                WorkspaceSetting.workspace_id == self.workspace_id,
                WorkspaceSetting.key == "web_fetch.policy",
            )
        )
        value = setting.value if setting is not None and isinstance(setting.value, dict) else {}
        workspace_domains = value.get("allowed_domains")
        user_policy = self.db.scalar(
            select(UserWebFetchPolicy).where(
                UserWebFetchPolicy.workspace_id == self.workspace_id,
                UserWebFetchPolicy.user_id == self.actor_id,
            )
        )
        workspace_domain_list = (
            [item for item in workspace_domains if isinstance(item, str)]
            if isinstance(workspace_domains, list)
            else []
        )
        user_domains = user_policy.allowed_domains if user_policy is not None else []
        from app.providers.factory import access_allow_all, access_allowlist_domains

        unified_domains = access_allowlist_domains(self.db, self.workspace_id)
        allow_all = access_allow_all(self.db, self.workspace_id)
        return {
            "allow_without_confirmation": bool(
                value.get("allow_without_confirmation", False)
                or (user_policy is not None and user_policy.allow_without_confirmation)
                or allow_all
            ),
            "allowed_domains": list(
                dict.fromkeys(
                    [
                        *workspace_domain_list,
                        *(item for item in user_domains if isinstance(item, str)),
                        *sorted(unified_domains),
                    ]
                )
            ),
        }

    def toolkit_search_web(self, payload: SandboxAgentSearchRequest) -> dict[str, Any]:
        route = getattr(self, "web_search_route", "auto")
        if route in {"disabled", "model_native"}:
            raise AppError(403, "web_search_route_denied", "Sandbox search cannot bypass this turn's native/off search route")
        if not self.settings.sandbox_network_tools_enabled:
            raise AppError(503, "sandbox_network_tools_disabled", "Sandbox network tools are disabled by configuration")
        from app.providers.factory import search_provider_for_workspace

        provider = search_provider_for_workspace(self.db, self.workspace_id, self.settings, route=route)
        from app.services.web_evidence import provider_label
        policy = self._effective_fetch_policy()
        domains = {item.strip().casefold() for item in policy["allowed_domains"] if item.strip()}
        try:
            results = provider.search(payload.query.strip(), payload.max_results, allowed_domains=domains or None)
        except SearchProviderQueryError as exc:
            raise AppError(422, "search_query_too_long", str(exc)) from exc
        except SearchProviderTimeout as exc:
            raise AppError(504, "search_provider_timeout", "SearchProvider timed out") from exc
        except SearchProviderError as exc:
            raise AppError(502, "search_provider_failed", "SearchProvider failed") from exc
        return {
            "sandbox_session_id": payload.sandbox_session_id,
            "query": payload.query.strip(),
            "provider_id": provider.provider_id,
            "provider_label": provider_label(provider),
            "evidence_kind": "search_snippet", "page_read": False,
            "result_count": len(results),
            "results": [
                {"title": item.title, "url": item.url, "snippet": item.snippet, "evidence_kind": "search_snippet", "page_read": False,
                 **({"site": item.site} if item.site else {})}
                for item in results
            ],
            "summary": {
                "type": "sandbox_status",
                "status": "completed",
                "data": {"phase": "completed", "kind": "web_search", "result_count": len(results)},
            },
        }

    def toolkit_fetch(self, payload: SandboxAgentFetchRequest) -> dict[str, Any]:
        if not self.settings.sandbox_network_tools_enabled:
            raise AppError(503, "sandbox_network_tools_disabled", "Sandbox network tools are disabled by configuration")
        from urllib.parse import urlparse

        raw_url = payload.url.strip()
        hostname = urlparse(raw_url).hostname
        hostname = hostname.casefold() if hostname else ""
        if not hostname:
            raise AppError(422, "fetch_url_blocked", "The requested URL is invalid")
        policy = self._effective_fetch_policy()
        domains = {
            item.strip().casefold()
            for item in policy["allowed_domains"]
            if isinstance(item, str) and item.strip()
        }
        if hostname not in domains and not policy["allow_without_confirmation"]:
            tool_call_id = f"sandbox_fetch:{hashlib.sha256(raw_url.encode()).hexdigest()[:16]}"
            pending = self.db.scalar(
                select(FetchAuthorizationRequest).where(
                    FetchAuthorizationRequest.workspace_id == self.workspace_id,
                    FetchAuthorizationRequest.chat_session_id == payload.chat_session_id,
                    FetchAuthorizationRequest.tool_call_id == tool_call_id,
                )
            )
            if pending is None:
                pending = FetchAuthorizationRequest(
                    workspace_id=self.workspace_id,
                    chat_session_id=payload.chat_session_id,
                    actor_id=self.actor_id,
                    tool_call_id=tool_call_id,
                    requested_url=raw_url,
                    hostname=hostname,
                )
                self.db.add(pending)
                self.db.commit()
            raise AppError(
                403,
                "fetch_domain_authorization_required",
                "网页抓取需要用户授权",
                details={
                    "authorization_request_id": pending.id,
                    "tool_call_id": tool_call_id,
                    "tool_name": "sandbox_fetch",
                    "tool_label": "沙箱网页抓取工具",
                    "requested_url": raw_url,
                    "hostname": hostname,
                    "message_zh": f"我将使用沙箱网页抓取工具抓取 {raw_url} 网页，是否批准？",
                },
            )
        from app.providers.factory import fetch_provider_for_workspace

        provider = fetch_provider_for_workspace(self.db, self.workspace_id, self.settings)
        if provider is None:
            # Defensive: every channel returned nothing usable. The sandbox
            # lane normally carries a precise reason; this guard keeps the
            # tool diagnosable even if the channel priority list is custom.
            raise AppError(
                503,
                "fetch_provider_unavailable",
                "没有可用的网页抓取通道：请检查 Provider 管理 → 网页抓取（沙箱通道需启用 egress 与域名白名单/allow-all，或配置 remote/hosted 抓取 Provider）",
            )
        try:
            require_public_http_url(raw_url, domains)
        except UnsafeFetchURL as exc:
            raise AppError(422, "fetch_url_blocked", "The requested URL is outside the authorized public domains") from exc
        try:
            document = provider.fetch(raw_url)
            require_public_http_url(document.final_url, domains)
        except UnsafeFetchURL as exc:
            raise AppError(422, "fetch_url_blocked", "The fetched page is outside the authorized public domains") from exc
        except FetchProviderTimeout as exc:
            raise AppError(504, "fetch_provider_timeout", "Web extractor timed out") from exc
        except FetchProviderError as exc:
            raise AppError(502, "fetch_provider_failed", "Web extractor failed") from exc
        return {
            "sandbox_session_id": payload.sandbox_session_id,
            "url": document.final_url,
            "title": document.title,
            "content": document.content,
            "content_type": document.content_type,
            "provider_id": provider.provider_id,
            "summary": {
                "type": "sandbox_status",
                "status": "completed",
                "data": {"phase": "completed", "kind": "web_fetch", "content_chars": len(document.content or "")},
            },
        }

    def toolkit_download(self, payload: SandboxAgentDownloadRequest) -> dict[str, Any]:
        if not self.settings.sandbox_network_tools_enabled:
            raise AppError(503, "sandbox_network_tools_disabled", "Sandbox network tools are disabled by configuration")
        from app.domain.models import EgressAuthorizationRequest, HostAuthorizationGrant
        from app.services.egress_approvals import EgressApprovalService
        from app.services.external_acquisition import (
            AcquisitionApprovalRequired,
            ExternalAcquisitionService,
        )

        acquisition = ExternalAcquisitionService(
            self.db, self.workspace_id, self.actor_id, self.settings
        )
        normalized: dict[str, Any] = {
            "url": payload.url.strip(),
            "destination_path": payload.destination_path.strip() if payload.destination_path else None,
        }
        if payload.expected_sha256:
            normalized["expected_sha256"] = payload.expected_sha256.casefold()
        _spec, spec_sha = acquisition.canonical_spec("file", normalized)
        approval_service = EgressApprovalService(
            self.db,
            self.workspace_id,
            self.settings,
            capability=EXTERNAL_ACQUISITION_CAPABILITY,
        )
        allowed_hosts = set(approval_service.effective_allowed_hosts(actor_id=self.actor_id))
        approval_by_host: dict[str, str] = {}
        grants = self.db.scalars(
            select(HostAuthorizationGrant).where(
                HostAuthorizationGrant.workspace_id == self.workspace_id,
                HostAuthorizationGrant.capability == EXTERNAL_ACQUISITION_CAPABILITY,
                HostAuthorizationGrant.revoked_at.is_(None),
            )
        ).all()
        for grant in grants:
            if grant.hostname in allowed_hosts and grant.source_request_id:
                approval_by_host[grant.hostname] = grant.source_request_id

        matching_once: list[EgressAuthorizationRequest] = []
        related_requests = self.db.scalars(
            select(EgressAuthorizationRequest).where(
                EgressAuthorizationRequest.workspace_id == self.workspace_id,
                EgressAuthorizationRequest.capability == EXTERNAL_ACQUISITION_CAPABILITY,
                EgressAuthorizationRequest.requested_by == self.actor_id,
                EgressAuthorizationRequest.chat_session_id == payload.chat_session_id,
                EgressAuthorizationRequest.status == "approved",
                EgressAuthorizationRequest.decision == "allow_once",
                EgressAuthorizationRequest.expires_at > utc_now(),
            )
        ).all()
        for request in related_requests:
            context = request.request_context if isinstance(request.request_context, dict) else {}
            if context.get("request_spec_sha256") != spec_sha:
                continue
            matching_once.append(request)
            approval_by_host[request.hostname] = request.id

        claimed: list[EgressAuthorizationRequest] = []

        def release_claimed() -> None:
            for request in claimed:
                try:
                    approval_service.release_once(request_id=request.id)
                except Exception:
                    logger.exception("failed to release download approval %s", request.id)

        try:
            for request in list(matching_once):
                claim = approval_service.claim_once(request_id=request.id, actor_id=self.actor_id)
                if claim is None:
                    continue
                claimed.append(claim)
                allowed_hosts.add(request.hostname)
            result = acquisition.download_file(
                chat_session_id=payload.chat_session_id,
                allowed_hosts=allowed_hosts,
                request_spec_sha256=spec_sha,
                approval_by_host=approval_by_host,
                destination_path=normalized.get("destination_path"),
                url=normalized["url"],
                expected_sha256=normalized.get("expected_sha256"),
            )
        except AcquisitionApprovalRequired as exc:
            release_claimed()
            purpose = f"下载公开文件 {normalized['url']}"
            request = approval_service.create_request(
                hostname=exc.hostname,
                requested_by=self.actor_id,
                chat_session_id=payload.chat_session_id,
                purpose=purpose,
                request_context={
                    "tool_name": "sandbox_download",
                    "tool_label": "沙箱文件下载工具",
                    "origin": "sandbox_toolkit",
                    "request_spec_sha256": spec_sha,
                    "resource_summary": purpose,
                    "destination_path": normalized.get("destination_path"),
                },
                dedupe_key=f"acquire:{spec_sha[:32]}:{exc.hostname}"[:80],
            )
            if request.status == "approved":
                return self.toolkit_download(payload)
            raise AppError(
                403,
                "egress_authorization_required",
                "沙箱文件下载需要用户授权",
                details={
                    "authorization_request_id": request.id,
                    "tool_name": "sandbox_download",
                    "tool_label": "沙箱文件下载工具",
                    "hostname": request.hostname,
                    "requested_url": normalized["url"],
                    "request_spec_sha256": spec_sha,
                    "resource_summary": purpose,
                    "destination_path": normalized.get("destination_path"),
                    "message_zh": f"{purpose}，需要访问主机 {request.hostname}，是否批准？",
                },
            )
        except Exception:
            release_claimed()
            raise
        for request in claimed:
            approval_service.consume_once(request_id=request.id)

        return {
            "sandbox_session_id": payload.sandbox_session_id,
            **result,
            "summary": {
                "type": "sandbox_status",
                "status": "completed",
                "data": {
                    "phase": "completed",
                    "kind": "file_download",
                    "path": result.get("path"),
                    "size_bytes": result.get("size_bytes"),
                },
            },
        }

    # ── sandbox_subagent (v2: durable tasks via the unified scheduler) ───────

    def _load_agent_task(self, subagent_id: str, *, chat_session_id: str):
        """Load a task only inside the authenticated owner's chat."""
        self._require_chat_session(chat_session_id)
        from app.domain.models import SandboxAgentTask

        if not isinstance(subagent_id, str) or not subagent_id:
            raise AppError(422, "invalid_tool_arguments", "sandbox_subagent_* requires a subagent_id")
        task = self.db.scalar(
            select(SandboxAgentTask).where(
                SandboxAgentTask.workspace_id == self.workspace_id,
                SandboxAgentTask.owner_user_id == self.actor_id,
                SandboxAgentTask.chat_session_id == chat_session_id,
                SandboxAgentTask.task_id == subagent_id,
            ).execution_options(populate_existing=True)
        )
        return task

    def _agent_task_snapshot(self, task: Any, *, include_events: bool = False, after_seq: int | None = None) -> dict[str, Any]:
        from app.domain.models import SandboxAgentEvent

        latest = (task.attempts_json or [])[-1] if (task.attempts_json or []) else {}
        result: dict[str, Any] = {
            "subagent_id": task.task_id,
            "task_id": task.task_id,
            "title": task.title,
            "role_key": task.role_key,
            "status": task.status.lower(),
            "status_reason": task.status_reason,
            "network_policy": (
                (task.spec_json or {}).get("network_policy")
                if isinstance(task.spec_json, dict)
                else None
            ),
            "error_class": latest.get("error_class"),
            "error_message": latest.get("error_message"),
            "rounds": latest.get("rounds", 0),
            "tool_calls": latest.get("tool_calls", 0),
            "result": task.result_text,
            "deliverables": task.deliverables_json,
            "agent_result": (
                (task.deliverables_json or {}).get("agent_result")
                if isinstance(task.deliverables_json, dict)
                else None
            ),
            "event_seq": task.event_seq,
            "latest_job_id": task.latest_job_id,
            "agent_session_id": (task.spec_json or {}).get("agent_session_id"),
        }
        if include_events and after_seq is not None:
            rows = self.db.scalars(
                select(SandboxAgentEvent)
                .where(
                    SandboxAgentEvent.task_id == task.id,
                    SandboxAgentEvent.seq > after_seq,
                )
                .order_by(SandboxAgentEvent.seq.asc())
                .limit(20)
            ).all()
            result["events"] = [
                {"seq": e.seq, "event_type": e.event_type, "payload": e.payload or {}}
                for e in rows
            ]
        result["summary"] = {
            "type": "subagent_task",
            "status": task.status.lower(),
            "data": {
                "phase": task.status.lower(),
                "status": task.status.lower(),
                "task_id": task.task_id,
                "title": task.title,
                "role_key": task.role_key,
                "status_reason": task.status_reason,
                "chat_session_id": task.chat_session_id,
            },
        }
        return result

    def _subagent_budget_payload(self, payload: Any) -> dict[str, Any]:
        # Legacy clients can still send budget fields; all delegations are unbounded.
        return {}

    def toolkit_subagent(self, payload: SandboxAgentSubagentRequest) -> dict[str, Any]:
        if not self.settings.sandbox_subagent_enabled:
            raise AppError(503, "sandbox_subagent_disabled", "Sandbox sub-agents are disabled by configuration")
        parent = self._require_chat_session(payload.chat_session_id)
        if parent.session_kind == "agent" or (parent.context_capsule or {}).get("managed_agent"):
            raise AppError(403, "nested_subagent_forbidden", "Delegated agents cannot create further agents")
        from app.domain.models import SandboxAgentTask
        from app.services.sandbox_scheduler import SandboxSchedulerService, append_agent_event

        try:
            profile = resolve_agent_execution_profile(payload.role_key, tools=payload.tools, inherit_permissions=True)
        except AgentProfileError as exc:
            raise AppError(422, "invalid_agent_profile", str(exc)) from exc
        effective_network = clamp_network_capability(
            profile.network_capability,
            payload.network_capability,
        )
        network_policy = {
            **profile.network_policy_payload(),
            "mode": effective_network.value,
            "requested_mode": payload.network_capability,
        }
        requested_thinking = payload.thinking_mode or profile.default_thinking_mode
        existing_orphan = None
        idempotency_key = (payload.idempotency_key or "").strip()
        task_id = (
            f"sa_{hashlib.sha256(idempotency_key.encode('utf-8')).hexdigest()[:16]}"
            if idempotency_key
            else f"sa_{new_id()[:16]}"
        )
        if idempotency_key:
            existing = self.db.scalar(
                select(SandboxAgentTask).where(
                    SandboxAgentTask.workspace_id == self.workspace_id,
                    SandboxAgentTask.owner_user_id == self.actor_id,
                    SandboxAgentTask.task_id == task_id,
                )
            )
            if existing is not None:
                if existing.chat_session_id != payload.chat_session_id:
                    raise AppError(409, "subagent_idempotency_conflict", "Idempotency key is already bound to a different chat session")
                if existing.latest_job_id or existing.status != "QUEUED":
                    snapshot = self._agent_task_snapshot(existing)
                    snapshot["job_id"] = existing.latest_job_id
                    snapshot["idempotent_replay"] = True
                    return snapshot
                existing_orphan = existing
        title = payload.title or "子代理任务"
        requirement_group_id = payload.requirement_group_id or task_id
        context_snapshot = {
            **(payload.context_snapshot or {}),
            "workspace_id": self.workspace_id,
            "user_id": self.actor_id,
            "chat_session_id": payload.chat_session_id,
            "voice_session_id": payload.voice_session_id,
            "turn_id": payload.turn_id,
            "requirement_group_id": requirement_group_id,
            "requirement_version": payload.requirement_version,
        }
        # A model-supplied context may never widen the parent's web route.
        context_snapshot.pop("web_search_route", None)
        inherited_route = getattr(self, "web_search_route", None)
        if inherited_route in {"disabled", "model_native", "external", "local", "auto"}:
            context_snapshot["web_search_route"] = inherited_route
        task = existing_orphan or SandboxAgentTask(
            workspace_id=self.workspace_id,
            owner_user_id=self.actor_id,
            task_id=task_id,
            chat_session_id=payload.chat_session_id,
            sandbox_session_id=payload.sandbox_session_id,
            title=title,
            role_key=profile.role.value,
            status="QUEUED",
            spec_json={
                "objective": payload.prompt,
                "input_snapshot": context_snapshot,
                "constraints": [],
                "read_set": [],
                "write_set": payload.write_set or [],
                "tool_profile": payload.tools,
                "tool_mode": profile.tool_mode.value,
                "execution_lane": profile.execution_lane,
                "read_only": profile.read_only,
                "network_policy": network_policy,
                "thinking_mode_requested": requested_thinking,
                "thinking_mode_effective": None,
                "requirement_group_id": requirement_group_id,
                "requirement_version": payload.requirement_version,
                "current_requirement_version": payload.requirement_version,
                "origin": "voice" if payload.voice_session_id else "chat",
                "association": {
                    "voice_session_id": payload.voice_session_id,
                    "turn_id": payload.turn_id,
                },
                "skill_profile": payload.skills or [],
                "budget": self._subagent_budget_payload(payload),
                "output_contract": payload.output_contract or {},
            },
        )
        try:
            self.db.add(task)
            self.db.flush()
            scheduler = SandboxSchedulerService(self.db, self.settings)
            job = scheduler.submit_job(
                workspace_id=self.workspace_id,
                owner_user_id=self.actor_id,
                chat_session_id=payload.chat_session_id,
                kind="subagent",
                workload_class=profile.execution_lane,
                payload={
                    "task_id": task.id,
                    "task_title": title,
                    "role_key": task.role_key,
                    "prompt": payload.prompt,
                    "tools": payload.tools,
                    "tool_mode": profile.tool_mode.value,
                    "execution_lane": profile.execution_lane,
                    "read_only": profile.read_only,
                    "network_policy": network_policy,
                    "thinking_mode": requested_thinking,
                    "requirement_version": payload.requirement_version,
                    "requirement_group_id": requirement_group_id,
                    "context_snapshot": context_snapshot,
                    "write_set": payload.write_set,
                    "budget": self._subagent_budget_payload(payload),
                    "sandbox_session_id": payload.sandbox_session_id,
                },
                idempotency_key=f"subagent:{task.id}:v1",
                deadline_seconds=self.settings.sandbox_subagent_queue_deadline_seconds,
                commit=False,
            )
            task.latest_job_id = job.id
            from app.services.managed_agent_session import ensure_child_session
            child = ensure_child_session(self.db, task, job, commit=False)
            append_agent_event(
                self.db,
                task,
                "created",
                {
                    "task_id": task.task_id,
                    "title": title,
                    "role_key": task.role_key,
                    "chat_session_id": task.chat_session_id,
                    "voice_session_id": payload.voice_session_id,
                    "turn_id": payload.turn_id,
                    "requirement_version": payload.requirement_version,
                    "execution_lane": profile.execution_lane,
                    "network_policy": network_policy,
                },
            )
            append_agent_event(self.db, task, "queued", {"job_id": job.id})
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        return {
            "subagent_id": task.task_id,
            "agent_session_id": child.id,
            "task_id": task.task_id,
            "job_id": job.id,
            "status": "queued",
            "sandbox_session_id": payload.sandbox_session_id,
            "thinking_mode_requested": requested_thinking,
            "thinking_mode_effective": None,
            "requirement_version": payload.requirement_version,
            "execution_lane": profile.execution_lane,
            "network_policy": network_policy,
            "summary": {
                "type": "subagent_task",
                "status": "queued",
                "data": {
                    "phase": "queued",
                    "task_id": task.task_id,
                    "title": title,
                    "role_key": task.role_key,
                    "chat_session_id": payload.chat_session_id,
                    "message_zh": "子代理任务已排队，资源可用后自动开始。",
                },
            },
        }

    def toolkit_subagent_status(self, payload: SandboxAgentSubagentStatusRequest) -> dict[str, Any]:
        task = self._load_agent_task(payload.subagent_id, chat_session_id=payload.chat_session_id)
        if task is None:
            raise AppError(404, "sandbox_subagent_not_found", "Sub-agent was not found or already expired")
        return self._agent_task_snapshot(
            task, include_events=True, after_seq=payload.after_event_seq
        )

    def toolkit_subagent_wait(self, payload: SandboxAgentSubagentWaitRequest) -> dict[str, Any]:
        """Synchronous bounded wait (fallback path; chat.py uses the async branch).

        Returns task snapshots plus ``retry_after_ms`` — never busy-polls the
        model, never blocks beyond ``timeout_ms``.
        """
        terminal = {"SUCCEEDED", "PARTIAL", "FAILED", "TIMED_OUT", "CANCELLED", "STALE", "INTERRUPTED"}
        deadline = time.monotonic() + (payload.timeout_ms / 1000)
        while True:
            tasks = []
            for sid in payload.subagent_ids:
                task = self._load_agent_task(sid, chat_session_id=payload.chat_session_id)
                if task is None:
                    raise AppError(404, "sandbox_subagent_not_found", "Sub-agent was not found or already expired")
                tasks.append(task)
            done = [t for t in tasks if t.status in terminal]
            changed = [t for t in tasks if payload.after_event_seq is not None and t.event_seq > payload.after_event_seq]
            if payload.mode == "any":
                if done or changed:
                    return {
                        "tasks": [self._agent_task_snapshot(t) for t in tasks],
                        "retry_after_ms": 0,
                    }
            else:  # all
                if len(tasks) == len(payload.subagent_ids) and len(done) == len(tasks):
                    return {
                        "tasks": [self._agent_task_snapshot(t) for t in tasks],
                        "retry_after_ms": 0,
                    }
            if time.monotonic() >= deadline:
                return {
                    "tasks": [self._agent_task_snapshot(t) for t in tasks],
                    "retry_after_ms": 2500,
                    "timed_out": True,
                }
            time.sleep(min(0.4, max(0.0, deadline - time.monotonic())))

    def toolkit_subagent_cancel(self, payload: SandboxAgentSubagentCancelRequest) -> dict[str, Any]:
        from app.services.sandbox_scheduler import SandboxSchedulerService, append_agent_event

        task = self._load_agent_task(payload.subagent_id, chat_session_id=payload.chat_session_id)
        if task is None:
            raise AppError(404, "sandbox_subagent_not_found", "Sub-agent was not found or already expired")
        if task.status in {"SUCCEEDED", "PARTIAL", "FAILED", "TIMED_OUT", "CANCELLED", "STALE", "INTERRUPTED"}:
            return self._agent_task_snapshot(task)
        if not task.latest_job_id:
            raise AppError(409, "subagent_job_missing", "The active sub-agent task has no associated scheduler job")
        terminal_job = None
        if task.latest_job_id:
            scheduler = SandboxSchedulerService(self.db, self.settings)
            try:
                job = scheduler.get_job(
                    task.latest_job_id,
                    workspace_id=self.workspace_id,
                    owner_user_id=self.actor_id,
                )
                if (
                    job.chat_session_id != task.chat_session_id
                    or job.kind != "subagent"
                    or not isinstance(job.payload_json, dict)
                    or job.payload_json.get("task_id") != task.id
                ):
                    raise AppError(409, "subagent_job_mismatch", "Scheduler job does not belong to this sub-agent task")
                scheduler.cancel_job(job)
                terminal_job = job
            except AppError:
                self.db.rollback()
                raise
        if terminal_job is not None and terminal_job.status == "CANCELLED":
            task.status = "CANCELLED"
            task.status_reason = "cancelled_by_user"
            task.finished_at = utc_now()
        else:
            task.status_reason = "cancel_requested"
            spec_json = dict(task.spec_json or {})
            spec_json["cancel_requested"] = True
            task.spec_json = spec_json
        append_agent_event(
            self.db,
            task,
            "cancel_requested",
            {
                "job_id": task.latest_job_id,
                "status": task.status,
            },
        )
        self.db.commit()
        self.db.refresh(task)
        return self._agent_task_snapshot(task)

    def toolkit_subagent_retry(self, payload: SandboxAgentSubagentRetryRequest) -> dict[str, Any]:
        from app.services.sandbox_scheduler import SandboxSchedulerService, append_agent_event

        task = self._load_agent_task(payload.subagent_id, chat_session_id=payload.chat_session_id)
        if task is None:
            raise AppError(404, "sandbox_subagent_not_found", "Sub-agent was not found or already expired")
        spec = task.spec_json or {}
        if task.status in {"RUNNING", "STARTING", "QUEUED"}:
            raise AppError(409, "subagent_already_running", "Pause the task before retrying it")
        spec = {key: value for key, value in spec.items() if key not in {
            "voice_pause_requested", "voice_pause_requested_at", "pause_requested", "paused_at", "takeover_requested"}}
        budget = {}
        prompt = payload.prompt_override or spec.get("objective") or ""
        attempt_no = len(task.attempts_json or []) + 2
        from app.domain.models import ChatSession, Message, SandboxAgentTask, SandboxJob
        previous_job = self.db.get(SandboxJob, task.latest_job_id) if task.latest_job_id else None
        if previous_job and previous_job.status in {"STARTING", "RUNNING"}:
            raise AppError(409, "subagent_already_running", "Wait for the task's safe pause checkpoint")
        checkpoint = (previous_job.payload_json or {}).get("_resume_checkpoint") if previous_job else None
        if checkpoint and checkpoint.get("inflight_call_id"):
            raise AppError(409, "subagent_reconciliation_required", "Inspect the interrupted tool's effects before retrying")
        if payload.prompt_override:
            spec["objective"] = payload.prompt_override
        child_id = spec.get("agent_session_id")
        if child_id and self.db.scalar(select(Message.id).where(Message.session_id == child_id,
                Message.role == "assistant", Message.status.in_(("pending", "streaming"))).limit(1)):
            raise AppError(409, "agent_takeover_turn_running", "Wait for the current user turn before retrying")
        with self.db.begin_nested():
            claimed = self.db.execute(update(SandboxAgentTask).where(
                SandboxAgentTask.id == task.id, SandboxAgentTask.status == task.status,
                SandboxAgentTask.latest_job_id == task.latest_job_id,
            ).values(status="QUEUED"))
            if claimed.rowcount != 1:
                raise AppError(409, "subagent_already_running", "Task control changed; refresh before retrying")
            task.spec_json = spec
            scheduler = SandboxSchedulerService(self.db, self.settings)
            job = scheduler.submit_job(
                workspace_id=self.workspace_id,
                owner_user_id=self.actor_id,
                chat_session_id=task.chat_session_id,
                kind="subagent",
                workload_class=str(spec.get("execution_lane") or "sandbox"),
                payload={
                    "task_id": task.id,
                    "task_title": task.title,
                    "role_key": task.role_key,
                    "prompt": prompt,
                    "tools": spec.get("tool_profile"),
                    "execution_lane": spec.get("execution_lane"),
                    "read_only": spec.get("read_only"),
                    "network_policy": spec.get("network_policy"),
                    "thinking_mode": spec.get("thinking_mode_requested"),
                    "requirement_version": spec.get("requirement_version") or 1,
                    "requirement_group_id": spec.get("requirement_group_id"),
                    "context_snapshot": spec.get("input_snapshot"),
                    "write_set": spec.get("write_set"),
                    "budget": budget,
                    "sandbox_session_id": task.sandbox_session_id,
                    "_resume_checkpoint": checkpoint,
                    "_retry_instruction": payload.prompt_override,
                    "_retry_generation": new_id() if payload.prompt_override else None,
                },
                idempotency_key=f"subagent:{task.id}:retry:{new_id()}",
                deadline_seconds=self.settings.sandbox_subagent_queue_deadline_seconds,
                commit=False,
            )
            task.latest_job_id = job.id
            task.status = "QUEUED"
            task.status_reason = None
            task.finished_at = None
            if child_id:
                child = self.db.get(ChatSession, child_id)
                if child and (child.context_capsule or {}).get("managed_agent"):
                    child.context_capsule = {**child.context_capsule, "managed_agent": {
                        **child.context_capsule["managed_agent"], "controller": "agent"}}
            append_agent_event(self.db, task, "retry_scheduled",
                {"attempt": attempt_no, "scope": payload.scope, "note": payload.note[:200]})
        self.db.commit()
        return self._agent_task_snapshot(task)


    # ── sandbox_skill_list / sandbox_skill_read ──────────────────────────────

    def toolkit_skill_list(self, payload: SandboxAgentSkillListRequest) -> dict[str, Any]:
        from app.services.skill_package import OFFICIAL_SKILLS

        skills = [
            {
                "key": spec.key,
                "name": spec.key,
                "category": spec.category,
                "description": spec.description,
                "version": spec.version,
            }
            for spec in OFFICIAL_SKILLS
        ]
        return {
            "sandbox_session_id": payload.sandbox_session_id,
            "skills": skills,
            "count": len(skills),
            "summary": {
                "type": "sandbox_status",
                "status": "completed",
                "data": {"phase": "completed", "kind": "skill_list", "count": len(skills)},
            },
        }

    def toolkit_skill_read(self, payload: SandboxAgentSkillReadRequest) -> dict[str, Any]:
        from app.services.skill_package import OFFICIAL_SKILLS

        spec = next((item for item in OFFICIAL_SKILLS if item.key == payload.skill_key), None)
        if spec is None:
            raise AppError(404, "sandbox_skill_not_found", "Skill was not found in the official skill catalog")
        from pathlib import Path

        base = Path(__file__).resolve().parents[1] / "skills"
        skill_dir = base / spec.dir_name
        skill_md = skill_dir / "SKILL.md"
        if not skill_md.is_file():
            raise AppError(404, "sandbox_skill_not_found", "Skill SKILL.md was not found")
        body = skill_md.read_text(encoding="utf-8")[:20_000]
        return {
            "sandbox_session_id": payload.sandbox_session_id,
            "skill_key": spec.key,
            "name": spec.key,
            "description": spec.description,
            "content": body,
            "summary": {
                "type": "sandbox_status",
                "status": "completed",
                "data": {"phase": "completed", "kind": "skill_read", "skill_key": spec.key},
            },
        }

    # ── sandbox_notebook ─────────────────────────────────────────────────────

    def toolkit_notebook(self, payload: SandboxAgentNotebookRequest) -> dict[str, Any]:
        if not self.settings.sandbox_notebook_enabled:
            raise AppError(503, "sandbox_notebook_disabled", "Sandbox notebook is disabled by configuration")
        self._require_chat_session(payload.chat_session_id)
        session = self._resolve_session(payload.sandbox_session_id, payload.chat_session_id)
        workspace_relative = (
            self._container_prefix(payload.chat_session_id)
            if self._pooling_enabled(session)
            else "."
        )
        backend = self._runtime_backend(session)
        if payload.action == "open":
            running_kernels = int(
                self.db.scalar(
                    select(func.count(SandboxKernel.id)).where(
                        SandboxKernel.sandbox_session_id == session.id,
                        SandboxKernel.status == "running",
                    )
                )
                or 0
            )
            if running_kernels >= 4:
                raise AppError(
                    429,
                    "sandbox_kernel_limit_reached",
                    "Too many active notebook kernels in this sandbox session; close an existing kernel first",
                )
            try:
                handle = self._ensure_backend_session(session)
                kernel_id = backend.kernel_open(
                    handle, workspace_relative=workspace_relative, interpreter=payload.interpreter
                )
            except (SandboxBackendUnavailable, SandboxBackendError) as exc:
                raise AppError(502, "sandbox_kernel_open_failed", "Sandbox kernel could not be started") from exc
            self.db.add(
                SandboxKernel(
                    id=new_id(),
                    workspace_id=self.workspace_id,
                    owner_user_id=self.actor_id,
                    chat_session_id=payload.chat_session_id,
                    sandbox_session_id=session.id,
                    kernel_id=kernel_id,
                    interpreter=payload.interpreter,
                    status="running",
                )
            )
            self.db.commit()
            return {
                "kernel_id": kernel_id,
                "interpreter": payload.interpreter,
                "status": "running",
                "sandbox_session_id": session.id,
                "summary": {
                    "type": "sandbox_status",
                    "status": "completed",
                    "data": {"phase": "completed", "kind": "notebook_open", "kernel_id": kernel_id},
                },
            }
        if not payload.kernel_id:
            raise AppError(422, "invalid_tool_arguments", "sandbox_notebook execute/close requires kernel_id")
        if payload.action == "execute":
            if not payload.code:
                raise AppError(422, "invalid_tool_arguments", "sandbox_notebook execute requires code")
            try:
                handle = self._ensure_backend_session(session)
                result = backend.kernel_execute(
                    handle,
                    payload.kernel_id,
                    payload.code,
                    timeout_seconds=self.settings.sandbox_wall_time_seconds,
                    output_limit=self.settings.sandbox_output_bytes,
                )
            except (SandboxBackendUnavailable, SandboxBackendError) as exc:
                raise AppError(502, "sandbox_kernel_execution_failed", "Sandbox kernel execution failed") from exc
            row = self.db.scalar(
                select(SandboxKernel).where(
                    SandboxKernel.workspace_id == self.workspace_id,
                    SandboxKernel.kernel_id == payload.kernel_id,
                )
            )
            if row is not None:
                row.last_used_at = utc_now()
                self.db.commit()
            return {
                "kernel_id": payload.kernel_id,
                "ok": result.get("ok"),
                "stdout": result.get("stdout"),
                "stderr": result.get("stderr"),
                "result_repr": result.get("result_repr"),
                "timed_out": result.get("timed_out", False),
                "sandbox_session_id": session.id,
                "summary": {
                    "type": "sandbox_status",
                    "status": "completed" if result.get("ok") else "failed",
                    "data": {
                        "phase": "completed",
                        "kind": "notebook_execute",
                        "kernel_id": payload.kernel_id,
                        "stdout_summary": (result.get("stdout") or "")[:400],
                        "stderr_summary": (result.get("stderr") or "")[:400],
                    },
                },
            }
        if payload.action == "close":
            shared_instance = self._shared_instance_for_session(session)
            resource_ref = (
                shared_instance.backend_resource_ref
                if shared_instance is not None
                else session.backend_session_ref
            )
            if resource_ref:
                try:
                    handle = self._ensure_backend_session(session)
                    backend.kernel_close(handle, payload.kernel_id)
                except (SandboxBackendUnavailable, SandboxBackendError):
                    pass
            rows = self.db.scalars(
                select(SandboxKernel).where(
                    SandboxKernel.workspace_id == self.workspace_id,
                    SandboxKernel.kernel_id == payload.kernel_id,
                )
            ).all()
            for row in rows:
                row.status = "closed"
            self.db.commit()
            return {
                "kernel_id": payload.kernel_id,
                "status": "closed",
                "sandbox_session_id": session.id,
                "summary": {
                    "type": "sandbox_status",
                    "status": "completed",
                    "data": {"phase": "completed", "kind": "notebook_close", "kernel_id": payload.kernel_id},
                },
            }
        if payload.action == "status":
            row = self.db.scalar(
                select(SandboxKernel).where(
                    SandboxKernel.workspace_id == self.workspace_id,
                    SandboxKernel.kernel_id == payload.kernel_id,
                )
            )
            return {
                "kernel_id": payload.kernel_id,
                "status": row.status if row is not None else "unknown",
                "sandbox_session_id": session.id,
                "summary": {
                    "type": "sandbox_status",
                    "status": "completed",
                    "data": {"phase": "completed", "kind": "notebook_status", "kernel_id": payload.kernel_id},
                },
            }
        raise AppError(422, "invalid_tool_arguments", "Unknown sandbox_notebook action")


def _render_create_content(file: Any) -> str:
    """Render the added lines of a create patch (including context lines)."""
    lines: list[str] = []
    for hunk in file.hunks:
        lines.extend(line[1:] for line in hunk.lines if line[0] in (" ", "+"))
    if lines and lines[-1] == "":
        return "\n".join(lines)
    return "\n".join(lines) + ("\n" if lines else "")
