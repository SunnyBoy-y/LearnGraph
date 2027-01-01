from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.core.datetime_utils import normalize_utc
from app.domain.memory_event_models import LearningNodeState, MemoryScopeContext, utc_now
from app.domain.models import Evidence
from app.services.memory_learning import reduce_performance


@dataclass(frozen=True, slots=True)
class LearningStateResult:
    state: LearningNodeState
    changed: bool


class LearningStateProjector:
    VERSION = "learning-state-v5"

    def __init__(self, db: Session) -> None:
        self.db = db

    _fields = (Evidence.id, Evidence.created_at, Evidence.updated_at, Evidence.source_type,
               Evidence.source_ref, Evidence.source_content_hash, Evidence.validity_status, Evidence.status, Evidence.result,
               Evidence.score, Evidence.assistance_level, Evidence.difficulty, Evidence.metadata_json)

    def _prefix(self, statement, through):
        # Reimports can preserve timestamps and row counts. Check all score-bearing
        # columns without instantiating prior Evidence objects or loading prose.
        query = statement.with_only_columns(*self._fields).where(Evidence.updated_at <= through)
        digest = sha256()
        for row in self.db.execute(query.execution_options(yield_per=512)):
            digest.update(repr(tuple(row)).encode("utf-8"))
        return digest

    def rebuild_node(
        self, scope: MemoryScopeContext, knowledge_node_id: str, *, head_event_id: str,
        root_limit: int | None = None,
    ) -> LearningStateResult | None:
        self.db.flush()
        owner = Evidence.metadata_json["subject_user_id"].as_string()
        statement = select(Evidence).where(
                Evidence.workspace_id == scope.workspace_id,
                Evidence.node_id == knowledge_node_id,
                or_(owner == scope.principal_user_id,
                    owner.is_(None) & (Evidence.metadata_json["actor_id"].as_string() == scope.principal_user_id)
                    & Evidence.source_ref.like("learning-attempt:%")),
            ).order_by(Evidence.updated_at, Evidence.id)
        now = utc_now()
        state = self.db.scalar(select(LearningNodeState).where(
            LearningNodeState.tenant_id == scope.tenant_id,
            LearningNodeState.subject_user_id == scope.principal_user_id,
            LearningNodeState.workspace_id == scope.workspace_id,
            LearningNodeState.knowledge_node_id == knowledge_node_id,
        ).with_for_update().execution_options(populate_existing=True))
        previous = state.performance_json if state and state.algorithm_version == self.VERSION else {}
        checkpoint = previous.get("_checkpoint", {})
        mark = checkpoint.get("through")
        performance = None
        if root_limit is None and mark and checkpoint.get("rows", 0) >= 32 and previous.get("last"):
            through = datetime.fromisoformat(mark)
            # A new grade, revocation or deletion of a prior opportunity changes
            # the prefix watermark. Never append the delta to that stale prefix.
            count = checkpoint["rows"]
            prefix = self._prefix(statement, through)
            if checkpoint.get("prefix") == prefix.hexdigest():
                delta = self.db.scalars(statement.where(Evidence.updated_at > through).limit(17).execution_options(populate_existing=True)).all()
                keys = [r.metadata_json.get("opportunity_id") for r in delta]
                if (0 < len(delta) <= 16 and all(keys) and len(set(keys)) == len(keys)
                        and all(r.metadata_json.get("grade_version", 1) == 1 and not r.metadata_json.get("learning_attempt_id") for r in delta)
                        and not self.db.scalar(statement.with_only_columns(Evidence.id).where(Evidence.updated_at <= through,
                            or_(Evidence.metadata_json["opportunity_id"].as_string().in_(keys),
                                Evidence.metadata_json["opportunity_id"].as_string().is_(None))).limit(1))
                        and not any(d["status"] == "stale" for d in previous["diagnostics"].values())
                        and previous["retention"] != "stale"):
                    try:
                        performance = reduce_performance(delta, now, previous=previous)
                        evidence = delta
                        count += len(delta)
                    except ValueError:
                        pass
        if performance is None:
            prefix = sha256()
            if root_limit is not None:
                statement = statement.limit(root_limit)
            evidence = self.db.scalars(statement.execution_options(populate_existing=True)).all()
            count = len(evidence)
            if root_limit is not None and count >= root_limit:
                # The reserved final row is a sentinel, never publish a partial grade history.
                return None
            performance = reduce_performance(evidence, now)
        if evidence and "_checkpoint" in performance:
            through = max(normalize_utc(r.updated_at) for r in evidence)
            performance["_checkpoint"].update(rows=count, through=through.isoformat())
            if count >= 32:
                # SQL order is stable; the delta is strictly after the verified prefix.
                for row in evidence:
                    prefix.update(repr(tuple(getattr(row, col.key) for col in self._fields)).encode("utf-8"))
                performance["_checkpoint"]["prefix"] = prefix.hexdigest()
        score = performance["recent"] or 0.
        confidence = min(1., performance["n_eff"] / 5)
        misconceptions = [{"code": code, "status": d["status"]} for code, d in performance["diagnostics"].items()
                          if d["status"] in {"active", "recovering"}]
        last_assessed = datetime.fromisoformat(performance["last"]) if performance["last"] else None
        count = performance["opportunities"]
        if not count:
            status = "unseen"
        elif misconceptions and score < 0.5:
            status = "weak"
        elif performance["level"] == "independent":
            status = "mastered"
        elif score >= 0.65:
            status = "familiar"
        else:
            status = "learning"
        last_assessed_utc = normalize_utc(last_assessed)
        if (
            last_assessed_utc is not None
            and (now - last_assessed_utc).days >= 14
            and status in {"mastered", "familiar"}
        ):
            status = "needs_review"
        changed = False
        if state is None:
            state = LearningNodeState(
                tenant_id=scope.tenant_id,
                subject_user_id=scope.principal_user_id,
                workspace_id=scope.workspace_id,
                knowledge_node_id=knowledge_node_id,
                stream_version=0,
                head_event_id=head_event_id,
            )
            self.db.add(state)
            changed = True
        if not changed and state.algorithm_version == self.VERSION and state.performance_json == performance and state.status == status:
            return LearningStateResult(state, False)
        previous = state.performance_json or {}
        state.performance_json = performance
        state.status = status
        state.mastery_score = score
        state.confidence = confidence
        state.evidence_count = count
        state.misconceptions_json = misconceptions
        state.last_assessed_at = last_assessed
        state.next_review_at = last_assessed + timedelta(days=14 if status == "mastered" else 3) if last_assessed else None
        state.source_evidence_ids_json = performance["roots"]
        state.algorithm_version = self.VERSION
        state.stream_version += 1
        state.head_event_id = head_event_id
        self.db.flush()
        if performance['opportunities'] >= 2 or previous.get('opportunities', 0) >= 2:
            from app.services.memory_research import learning_changed
            from app.services.memory_governance import Owner
            learning_changed(self.db, Owner(scope.tenant_id, scope.workspace_id, scope.principal_user_id),
                             knowledge_node_id, state.stream_version)
        if (performance["assisted_successes"] or previous.get("level") == "independent" or performance["transfer"]
                or previous.get("transfer") or previous.get("assisted_successes")
                or performance["strata"] > 1):
            from app.services.memory_dream import observe_growth
            from app.services.memory_governance import Owner
            observe_growth(self.db, Owner(scope.tenant_id, scope.workspace_id, scope.principal_user_id), state, previous)
        return LearningStateResult(state, True)
