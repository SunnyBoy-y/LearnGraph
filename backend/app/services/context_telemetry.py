from __future__ import annotations

import hashlib
import logging
from concurrent.futures import ThreadPoolExecutor
from threading import BoundedSemaphore

from sqlalchemy.orm import Session

from app.core.database import WritePriority, sqlite_write_priority
from app.domain.memory_event_models import (
    MemoryAccessLog,
    MemoryContextPackage,
    MemoryRetrievalTrace,
    MemoryScopeContext,
)
from app.domain.schemas.context_builds import ContextBuildRequest, ContextBuildView
from app.services.context_builder import ContextBuilder

_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="memory-telemetry")
_capacity = BoundedSemaphore(32)


def _submit(bind, callback) -> bool:
    if not _capacity.acquire(blocking=False):
        logging.getLogger(__name__).debug("Memory telemetry queue full")
        return False

    def write() -> None:
        try:
            with sqlite_write_priority(WritePriority.BACKGROUND), Session(bind, autoflush=False) as db:
                callback(db)
        except Exception as exc:
            logging.getLogger(__name__).debug("Memory telemetry skipped (%s)", type(exc).__name__)
        finally:
            _capacity.release()

    try:
        _pool.submit(write)
        return True
    except RuntimeError:
        _capacity.release()
        raise


def submit_shadow_telemetry(bind, scope, request, view) -> None:
    _submit(bind, lambda db: ContextTelemetryWriter(db).write(scope, request, view))


def submit_retrieval_trace(bind, fields) -> bool:
    def write(db):
        db.add(MemoryRetrievalTrace(**fields))
        db.commit()

    return _submit(bind, write)


class ContextTelemetryWriter:
    """Best-effort post-build telemetry; failures must not break chat."""

    def __init__(self, db: Session) -> None:
        self.db = db

    def write(
        self,
        scope: MemoryScopeContext,
        request: ContextBuildRequest,
        view: ContextBuildView,
    ) -> None:
        try:
            row = MemoryContextPackage(
                id=view.context_build_id,
                workspace_id=scope.workspace_id,
                conversation_id=request.conversation_id,
                message_id=request.message_id,
                request_hash=hashlib.sha256(
                    f"{request.conversation_id}\0{request.task_id}\0{request.query}".encode("utf-8")
                ).hexdigest(),
                query_hash=hashlib.sha256(request.query.encode("utf-8")).hexdigest(),
                scope_hash=hashlib.sha256(
                    f"{scope.tenant_id}\0{scope.principal_user_id}\0{scope.workspace_id}\0{scope.task_id}".encode("utf-8")
                ).hexdigest(),
                policy_version=ContextBuilder.POLICY_VERSION,
                builder_version=ContextBuilder.VERSION,
                agent_id=request.agent_id,
                provider_id=request.provider_id,
                model_id=request.model_id,
                candidate_ids_json=[item.target_id for item in view.candidate_memories],
                retrieved_ids_json=[item.target_id for item in view.retrieved_memories],
                selected_ids_json=[item.target_id for item in view.selected_memories],
                injected_ids_json=[item.target_id for item in view.injected_memories],
                excluded_ids_json=[item.target_id for item in view.excluded_memories],
                truncated_ids_json=[item.target_id for item in view.truncated_memories],
                reason_codes_json={
                    item.target_id: item.reason_codes for item in view.candidate_memories
                },
                excluded_counts_json=view.excluded,
                dropped_reasons_json={},
                section_token_usage_json=view.section_tokens,
                total_tokens=view.total_tokens,
                package_hash=view.package_hash,
                outcome_status=view.manifest_status,
            )
            self.db.merge(row)
            memory_section_tokens = view.section_tokens.get("memories", 0)
            for item in view.injected_memories:
                self.db.add(
                    MemoryAccessLog(
                        workspace_id=scope.workspace_id,
                        context_build_id=view.context_build_id,
                        memory_id=item.target_id,
                        source_event_id=item.source_event_id,
                        agent_id=request.agent_id,
                        retrieval_reason=item.retrieval_reason,
                        component_scores_json=item.component_scores,
                        injected_tokens=(
                            item.token_cost
                            if item.token_cost
                            else max(
                                0,
                                memory_section_tokens
                                // max(1, len(view.injected_memories)),
                            )
                        ),
                        used_as="context",
                    )
                )
            self.db.commit()
        except Exception:
            self.db.rollback()
