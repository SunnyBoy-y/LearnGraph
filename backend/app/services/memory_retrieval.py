from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from functools import lru_cache
from typing import Any

from sqlalchemy import and_, bindparam, or_, select, text
from app.domain.models import MemoryRecord
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core import turn_latency
from app.domain.memory_event_models import MemoryScopeContext, MemorySearchDocument
from app.services.memory_enhancement import (
    load_enhancement_config,
    cached_semantic_candidates,
)
from app.services.memory_occurrence import OccurrenceWindow, temporal_metadata, utc_datetime
from app.services.memory_projector import (
    normalize_bm25_score,
    probe_memory_search_fts_capability,
)
from app.services.memory_safety import (MemorySourceBatch, record_source_reason, unsafe_memory_reason,
    event_document_sql, origin_access_sql, recall_scope_sql, record_preference_verified)
from app.services.memory_usage import (
    broad_recall, classify_memory, lexical_relevance, memory_usage, possible_presentation_preference, terms,
)


@dataclass(frozen=True, slots=True)
class RetrievalCandidate:
    document_id: str
    target_type: str
    target_id: str
    title: str
    content: str
    source_event_id: str
    status: str
    sensitivity: str
    confidence: float
    importance: float
    score: float
    component_scores: dict[str, float] = field(default_factory=dict)
    retrieval_reason: str = "hybrid_memory_search"
    external_source: dict[str, Any] | None = None
    trust: str = "derived"
    allowed_effect: str = "context"
    occurrence: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class RetrievalResult:
    candidates: tuple[RetrievalCandidate, ...]
    excluded: dict[str, int]
    degraded_modes: tuple[str, ...] = ()


_CJK_RUN_RE = re.compile(r"[\u3400-\u9fff]{2,}")
_ALNUM_TOKEN_RE = re.compile(r"[a-zA-Z0-9_]{2,}")


def _tokens(value: str) -> set[str]:
    text_val = (value or "").casefold()
    tokens: set[str] = set(_ALNUM_TOKEN_RE.findall(text_val))
    for run in _CJK_RUN_RE.findall(text_val):
        if len(run) <= 4:
            tokens.add(run)
        if len(run) > 2:
            for idx in range(len(run) - 1):
                tokens.add(run[idx : idx + 2])
    return tokens


def _score(relevance, audience, importance, confidence, entity):
    return (0.65 * relevance + 0.15 * audience + 0.10 * max(0.0, min(1.0, importance))
            + 0.05 * max(0.0, min(1.0, confidence)) + 0.05 * entity)


def _rank(score, observed_at, target_id, document_id):
    try:
        observed = datetime.fromisoformat(str(observed_at or '').replace('Z', '+00:00')).timestamp()
    except (TypeError, ValueError, OverflowError, OSError):
        observed = 0.0
    return (-score, -observed, target_id, document_id)


@lru_cache(maxsize=32)
def _search_shape(historical, cross_workspace, has_session, has_goal, has_project, benchmark):
    """Cache SQL structure only. Every call supplies its own scope, clock and thresholds."""
    d, r = MemorySearchDocument, MemoryRecord
    actor = bindparam('recall_actor')
    tenant = bindparam('recall_tenant')
    layers = bindparam('recall_layers', expanding=True)
    sensitivity = bindparam('recall_sensitivity', expanding=True)
    now = bindparam('recall_at')
    workspace = or_(d.workspace_id == bindparam('recall_workspace'),
                    and_(d.workspace_id.is_(None), d.subject_user_id == actor))
    if cross_workspace:
        workspace = or_(workspace, d.subject_user_id == actor)
    canonical = and_(
        r.id.is_not(None), r.tenant_id == tenant,
        recall_scope_sql(session_id=bindparam('recall_session') if has_session else None,
                         goal_id=bindparam('recall_goal') if has_goal else None,
                         node_ids=bindparam('recall_nodes', expanding=True),
                         project_id=bindparam('recall_project') if has_project else None),
        r.workspace_id.is_not_distinct_from(d.workspace_id),
        or_(r.subject_user_id.is_(None), r.subject_user_id == actor),
        r.state == 'active', r.lifecycle_status == 'active', r.ledger_status == 'active',
        r.deleted_at.is_(None), r.content_destroyed_at.is_(None), r.auto_recall_suppressed.is_(False),
        r.sensitivity.in_(sensitivity), r.memory_layer.in_(layers),
        r.temporal_status.not_in(('cancelled', 'rescheduled', 'lapsed_unverified', 'expired')),
    )
    if historical:
        canonical = and_(canonical, or_(r.atom_schema_version < 1,
            r.summary_eligibility.in_(('durable', 'current', 'historical'))))
        authorized = or_(canonical, and_(d.target_type == 'memory', r.id.is_(None), event_document_sql(history=True)))
    else:
        authorized = and_(canonical, r.zone != 'archive',
            or_(r.atom_schema_version < 1, r.summary_eligibility.in_(('durable', 'current')),
                and_(r.record_kind == 'event_summary', r.summary_eligibility == 'historical')),
            or_(r.valid_from.is_(None), r.valid_from <= now),
            or_(r.valid_until.is_(None), r.valid_until > now))
    statement = (select(d, r).outerjoin(r, and_(d.target_type == 'memory', r.id == d.target_id))
        .where(workspace, d.tenant_id == tenant, d.memory_layer.in_(layers),
               or_(d.subject_user_id == actor, d.subject_user_id.is_(None)), d.sensitivity.in_(sensitivity),
               or_(d.target_type == 'benchmark_evidence', authorized) if benchmark else authorized,
               d.confidence >= bindparam('recall_confidence')).order_by(d.id))
    if historical:
        return statement.where(d.status.in_(('active', 'historical')))
    return statement.where(d.status == 'active', or_(d.valid_from.is_(None), d.valid_from <= now),
                           or_(d.valid_until.is_(None), d.valid_until > now))


class MemoryHybridRetriever:
    """Scope-first structured + FTS retrieval with best-effort degradation."""

    def __init__(self, db: Session, *, include_benchmark: bool = False) -> None:
        self.db = db
        self.include_benchmark = include_benchmark

    @turn_latency.timed("memory_search")
    def search(
        self,
        scope: MemoryScopeContext,
        query: str,
        *,
        allowed_layers: frozenset[str] = frozenset({"L1", "L2", "L3", "L4", "L5", "L6"}),
        top_k: int = 6,
        min_score: float = 0.20,
        min_confidence: float = 0.0,
        window: OccurrenceWindow | None = None,
        temporal_topic: str = "",
    ) -> RetrievalResult:
        excluded = {
            "out_of_scope": 0,
            "sensitivity": 0,
            "lifecycle": 0,
            "quality": 0,
            "duplicate": 0,
            "expired": 0,
            "unsafe_source": 0,
            "irrelevant": 0,
            "usage_policy": 0,
        }
        query_tokens = _tokens(query)
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        if top_k <= 0:
            return RetrievalResult((), excluded)
        fts_scores = self._fts_scores(scope, query, limit=max(top_k * 5, 20))
        D, R = MemorySearchDocument, MemoryRecord
        statement = _search_shape(window is not None, scope.cross_workspace_authorized, bool(scope.conversation_id),
                                  bool(scope.goal_id), bool(scope.project_id), self.include_benchmark)
        if scope.agent_id != "main_agent":
            statement = statement.where(or_(R.id.is_(None), R.child_agent_denied.is_(False)))
        params = dict(recall_workspace=scope.workspace_id, recall_actor=scope.principal_user_id,
                      recall_tenant=scope.tenant_id, recall_layers=tuple(allowed_layers),
                      recall_sensitivity=tuple(scope.allowed_sensitivity), recall_session=scope.conversation_id,
                      recall_goal=scope.goal_id, recall_project=scope.project_id, recall_nodes=tuple(scope.node_ids),
                      recall_at=now, recall_confidence=min_confidence)
        pool_limit = max(top_k, min(200, max(24, top_k * 8)))
        pool = {}
        semantic_boosts = {}
        embedding_status = "disabled"
        semantic_weight = 0.8
        try:
            embedding_cfg = load_enhancement_config(self.db, scope.workspace_id).get("embedding", {})
            embedding_enabled = bool(
                embedding_cfg.get("enabled", False)
                and str(embedding_cfg.get("provider_id") or "").strip()
                and str(embedding_cfg.get("model_id") or "").strip()
            )
            raw_sw = embedding_cfg.get("semantic_weight")
            if isinstance(raw_sw, (int, float)) and not isinstance(raw_sw, bool) and raw_sw > 0:
                semantic_weight = float(raw_sw)
            if embedding_enabled:
                eligible = statement.params(**params).order_by(None).with_only_columns(
                    D.target_id.label("target"), D.content_hash.label("projection_hash"),
                    R.content_hash.label("canonical_hash"),
                ).where(D.target_type == "memory", D.workspace_id == scope.workspace_id,
                        R.id.is_not(None), origin_access_sql(self.db, scope.principal_user_id, scope.workspace_id)).subquery()
                semantic_boosts, embedding_status = cached_semantic_candidates(
                    self.db, scope.workspace_id, get_settings(), query, eligible, embedding_cfg,
                )
        except Exception:
            embedding_status = "unavailable"
        turn_latency.mark("embedding_" + embedding_status)

        from app.services.memory_governance import Owner, infer_intent
        from app.services.memory_graph import neighbors
        conditions = infer_intent(query)['condition']
        if len(scope.node_ids) == 1:
            conditions['node'] = scope.node_ids[0]
        axes = list(conditions.items())
        if scope.goal_id:
            axes.append(('goal', scope.goal_id))
        # Typed one-hop expansion feeds the same source, audience and usage checks as lexical hits.
        if axes and not window:
            semantic_boosts = dict(semantic_boosts)
            for key in neighbors(self.db, Owner(scope.tenant_id, scope.workspace_id, scope.principal_user_id), axes):
                semantic_boosts[key] = max(semantic_boosts.get(key, 0.), .35 * semantic_weight)

        def preliminary_rows(rows):
            for document, record in rows:
                projection = document.metadata_json or {}
                if (projection.get("temporal_status") in {"cancelled", "rescheduled", "lapsed_unverified", "expired"}
                        or projection.get("summary_eligibility") == "excluded"):
                    excluded["usage_policy"] += 1
                    continue
                metadata = temporal_metadata(record.structured_payload if record else document.metadata_json)
                event_at = record.event_at if record else document.event_at
                if window is not None and not window.matches_memory(event_at, metadata):
                    excluded["outside_time_window"] = excluded.get("outside_time_window", 0) + 1
                    continue
                temporal_match = window is not None and (
                    not temporal_topic or lexical_relevance(temporal_topic, f"{document.subject} {document.content}") >= 0.12
                )
                if window is not None and not temporal_match:
                    excluded["irrelevant"] += 1
                    continue
                # Revalidate BEFORE ranking/embedding so unsafe historical
                # entries cannot crowd out good memories or reach providers.
                if unsafe_memory_reason(f"{document.subject}\n{document.content}"):
                    excluded["unsafe_source"] += 1
                    continue
                policy = ((record.structured_payload or {}).get("usage_policy") or {}) if record else {}
                usage_type = document.memory_type if document.target_type == "memory" else "external_reference"
                title_relevance = lexical_relevance(query, document.subject)
                # Reject irrelevant themes/episodes and lexical misses before
                # loading revisions/evidence. Disabled embeddings need no
                # speculative candidate scans or remote calls.
                preliminary = memory_usage(
                    query, document.content, memory_type=usage_type, policy=policy,
                    same_task=bool(scope.task_id and document.task_id == scope.task_id),
                    same_conversation=bool(scope.conversation_id and document.conversation_id == scope.conversation_id),
                    semantic=(semantic_boosts.get(document.target_id, 0.0) / max(0.25, semantic_weight)
                              if document.target_type == 'memory' else 0.0), lexical_override=title_relevance,
                    temporal_match=temporal_match,
                )
                if not preliminary.allowed:
                    excluded["irrelevant" if preliminary.reason == "irrelevant_to_current_request" else "usage_policy"] += 1
                    continue
                yield document, record, usage_type, preliminary

        def cutoff():
            return max(item[0] for item in pool.values()) if len(pool) >= top_k else None

        def bounded_rows():
            for rows in self._candidate_batches(statement, params, scope, query, semantic_boosts, semantic_weight,
                                                pool_limit, window, cutoff):
                eligible = list(preliminary_rows(rows))
                records = {record.id: record for _, record, *_ in eligible if record is not None}
                batch = MemorySourceBatch(self.db, list(records.values()), condition=conditions,
                                          history_allowed=True)
                for document, record, usage_type, preliminary in eligible:
                    yield document, record, usage_type, preliminary, batch

        for document, record, usage_type, applicability, batch in bounded_rows():
            if document.target_type == "memory" and record is not None:
                revision = batch.revisions.get(record.id)
                if revision is None or not revision.content or revision.content != document.content or record_source_reason(self.db, record, revision.content, batch=batch):
                    excluded["unsafe_source"] += 1
                    continue
            is_preference = classify_memory(document.content, usage_type)["role"] == "preference"
            if is_preference and (record is None or not record_preference_verified(self.db, record, document.content, batch=batch)):
                excluded["usage_policy"] += 1
                continue
            # ── Audience / scope ────────────────────────────────────────────
            audience_ok = False
            scope_score = 0.0
            if document.task_id and scope.task_id == document.task_id:
                audience_ok, scope_score = True, 1.0
            elif document.workspace_id == scope.workspace_id:
                audience_ok, scope_score = True, 0.85
            elif (
                document.workspace_id is None
                and document.subject_user_id == scope.principal_user_id
            ):
                audience_ok, scope_score = True, 0.70
            elif scope.cross_workspace_authorized and document.subject_user_id == scope.principal_user_id:
                audience_ok, scope_score = True, 0.45
            if not audience_ok:
                excluded["out_of_scope"] += 1
                continue
            if document.subject_user_id and document.subject_user_id != scope.principal_user_id:
                excluded["out_of_scope"] += 1
                continue
            if document.sensitivity not in scope.allowed_sensitivity:
                excluded["sensitivity"] += 1
                continue
            if document.confidence < min_confidence:
                excluded["quality"] += 1
                continue
            # ── Scoring ─────────────────────────────────────────────────────
            raw_fts = fts_scores.get(document.id)
            document_tokens = _tokens(f"{document.subject} {document.content}")
            if raw_fts is not None:
                lexical = raw_fts
            elif query_tokens and document_tokens:
                lexical = len(query_tokens & document_tokens) / math.sqrt(
                    len(query_tokens) * len(document_tokens)
                )
            else:
                lexical = 0.0
            entity = 1.0 if query_tokens & _tokens(document.entity_aliases_text) else 0.0
            recency = 0.5
            confidence = max(0.0, min(1.0, document.confidence))
            importance = max(0.0, min(1.0, document.importance))
            raw_boost = semantic_boosts.get(document.target_id, 0.0) if document.target_type == 'memory' else 0.0
            semantic = min(
                1.0,
                raw_boost / max(0.25, semantic_weight),
            )
            score = _score(applicability.relevance, scope_score, importance, confidence, entity)
            if score < min_score:
                excluded["quality"] += 1
                continue
            event_at = record.event_at if record else document.event_at
            metadata = temporal_metadata(record.structured_payload if record else document.metadata_json)
            if (record and not window and not metadata and record.temporal_status == "timeless"
                    and (record.structured_payload or {}).get("ingestion_time")):
                event_at = None
            occurrence = ({**metadata, "event_at": utc_datetime(event_at).isoformat() if event_at else None}
                          if event_at is not None or metadata else None)
            candidate = RetrievalCandidate(
                document.id,
                document.target_type,
                document.target_id,
                document.subject,
                document.content,
                document.source_event_id,
                document.status,
                document.sensitivity,
                document.confidence,
                document.importance,
                score,
                {
                    "semantic": semantic,
                    "lexical": lexical,
                    "scope": scope_score,
                    "entity": entity,
                    "importance": importance,
                    "recency": recency,
                    "confidence": confidence,
                },
                external_source=(
                    dict(document.metadata_json.get("external_source") or {})
                    if isinstance(getattr(document, "metadata_json", None), dict)
                    else None
                ),
                trust=("user_explicit" if document.target_type == "memory" and (
                    record is not None
                    and record.assertion_type == "explicit"
                ) else "derived"),
                allowed_effect=applicability.allowed_effect,
                occurrence=occurrence,
                retrieval_reason=applicability.reason,
            )
            key = (candidate.target_type, ' '.join(candidate.content.casefold().split()))
            rank = _rank(score, (candidate.external_source or {}).get('observed_at'), document.target_id, document.id)
            if key in pool:
                excluded['duplicate'] += 1
                if pool[key][0] <= rank:
                    continue
            pool[key] = (rank, candidate)
            if len(pool) > top_k:
                del pool[max(pool, key=lambda k: pool[k][0])]
        deduped = [candidate for _, candidate in sorted(pool.values(), key=lambda item: item[0])]
        degraded: tuple[str, ...] = ()
        if embedding_status not in {"disabled", "ok", "cache_hit", "no_match", "no_candidates"}:
            degraded = ("embedding_" + embedding_status,)
        return RetrievalResult(tuple(deduped), excluded, degraded)

    def _candidate_batches(self, statement, params, scope, query, vectors, weight, limit, window, cutoff):
        """Rank narrow rows before fetching expensive ORM records and live evidence.

        SQL lower/LIKE and raw hit counts do not match the Unicode normalization
        or length normalization of memory_usage. A page of weak hits cannot be
        used as a stopping condition. Only stop if no remaining score bound can
        beat the worst *validated*, distinct result, including the tie-break.
        """
        d, r = MemorySearchDocument, MemoryRecord
        page_size = max(64, min(limit * 2, 256))
        if window is not None or broad_recall(query):
            with self.db.execute(statement.execution_options(yield_per=128), params) as stream:
                yield from stream.partitions(128)
            return
        # A ninth row is a sentinel, never a top-k. Larger histories continue
        # through the complete narrow ranking path before fetching prose.
        probe = self.db.scalars(statement.order_by(None).with_only_columns(d.id).limit(9), params).all()
        if len(probe) < 9:
            if probe:
                yield self.db.execute(statement.where(d.id.in_(probe)), params).all()
            return
        left = terms(query)
        matching = None
        if left and len(left) <= 64:
            # Use a SQL superset, never a fixed top-N cut before evidence
            # validation. Compatibility rows may not have a normalized index.
            conditions = [d.metadata_json["needs_normalization"].as_boolean().is_(True),
                and_(r.id.is_not(None), d.metadata_json["presentation_possible"].as_boolean().is_not(False))]
            if vectors:
                conditions.append(d.target_id.in_(vectors))
            for word in sorted(left):
                conditions.extend((d.subject.icontains(word, autoescape=True), d.content.icontains(word, autoescape=True)))
            legacy = d.metadata_json["needs_normalization"].as_boolean().is_(None)
            if self.db.get_bind().dialect.name == "sqlite":
                # Include compatibility letters, ideographs and combining marks
                # in old rows even when SQLite's ASCII-only lower() misses them.
                special = "*[^ -~\u3400-\u9fff\u3000-\u303f]*"
                conditions.append(and_(legacy, or_(d.subject.op("GLOB")(special), d.content.op("GLOB")(special))))
            elif self.db.get_bind().dialect.name == "postgresql":
                special = "[^ -~\u3400-\u9fff\u3000-\u303f]"
                conditions.append(and_(legacy, or_(d.subject.collate("C").op("~")(special), d.content.collate("C").op("~")(special))))
            else:
                conditions.append(legacy)
            matching = or_(*conditions)
            # Keep exact exclusion diagnostics for small legacy scopes. For a
            # larger scope don't fetch every unrelated projection to classify it.
            statement = statement.where(or_(matching, and_(legacy, r.id.is_(None), d.target_type == "memory")))
        ids = statement.order_by(None).with_only_columns(d.id)
        small = list(self.db.scalars(ids.limit(page_size + 1), params))
        if len(small) <= page_size:
            if small:
                yield self.db.execute(statement.where(d.id.in_(small)), params).all()
            return

        if matching is not None:
            ids = ids.where(matching)
        query_tokens = _tokens(query)

        def overlap(text):
            if not text or not left:
                return 0.0
            right = terms(text)
            return len(left & right) / math.sqrt(len(left) * len(right)) if right else 0.0

        columns = ids.with_only_columns(
            d.id, d.target_id, d.subject, d.content, d.entity_aliases_text, d.memory_type,
            d.workspace_id, d.task_id, d.importance, d.confidence, r.id,
            d.metadata_json['external_source']['observed_at'].as_string(),
        )
        ranked = []
        with self.db.execute(columns.execution_options(yield_per=256), params) as stream:
            for doc_id, target, title, content, aliases, kind, workspace, task, importance, confidence, record, observed in stream:
                lexical = max(overlap(title), overlap(content))
                semantic = min(1.0, vectors.get(target, 0.0) / max(0.25, weight))
                same_task = bool(task and task == scope.task_id)
                relevance = max(lexical, semantic)
                # Outside explicit recall, only presentation and in-task
                # continuity can raise the final relevance above the match.
                if (record and possible_presentation_preference(content, kind)) or (same_task and relevance >= 0.2):
                    relevance = max(0.35, relevance)
                if not relevance:
                    continue
                audience = 1.0 if same_task else 0.85 if workspace == scope.workspace_id else 0.70 if workspace is None else 0.45
                entity = float(bool(aliases and query_tokens & _tokens(aliases)))
                upper = _score(relevance, audience, importance, confidence, entity)
                ranked.append(_rank(upper, observed, target, doc_id))
        ranked.sort()
        for offset in range(0, len(ranked), page_size):
            worst = cutoff()
            if worst is not None and ranked[offset] >= worst:
                break
            selected = [row[-1] for row in ranked[offset:offset + page_size]]
            yield self.db.execute(statement.where(d.id.in_(selected)), params).all()

    @turn_latency.timed("memory_fts")
    def _fts_scores(
        self, scope: MemoryScopeContext, query: str, *, limit: int
    ) -> dict[str, float]:
        """Return document_id → normalized lexical score in [0, 1).

        SQL uses ``ORDER BY bm25(...) ASC`` (smaller raw bm25 = more relevant).
        """

        if self.db.bind is not None and self.db.connection().dialect.name == "postgresql" and query.strip():
            from app.core.postgresql_search import memory_scores
            return memory_scores(self.db, scope, sorted(_tokens(query)), limit)
        if self.db.bind is None or self.db.connection().dialect.name != "sqlite" or not query.strip():
            return {}
        capability = probe_memory_search_fts_capability(self.db)
        if capability == "unavailable":
            # Projectors own DDL. Creating an empty FTS table inside recall
            # takes the SQLite writer lock before query billing can run.
            return {}
        fts_tokens = sorted(t for t in _tokens(query) if len(t) >= 2)
        if not fts_tokens:
            return {}
        safe_query = " OR ".join('"' + token.replace('"', '""') + '"' for token in fts_tokens[:32])
        try:
            rows = self.db.execute(
                text(
                    "SELECT document_id, bm25(memory_search_fts) AS rank "
                    "FROM memory_search_fts WHERE memory_search_fts MATCH :query "
                    "AND tenant_id = :tenant AND (workspace_id = :workspace OR workspace_id = '') "
                    "ORDER BY bm25(memory_search_fts) ASC LIMIT :limit"
                ),
                {
                    "query": safe_query,
                    "tenant": scope.tenant_id,
                    "workspace": scope.workspace_id,
                    "limit": limit,
                },
            ).all()
        except Exception:
            return {}
        return {str(row[0]): normalize_bm25_score(float(row[1])) for row in rows}
