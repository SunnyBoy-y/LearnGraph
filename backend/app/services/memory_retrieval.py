from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import and_, case, func, or_, select, text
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
from app.services.memory_safety import MemorySourceBatch, record_source_reason, unsafe_memory_reason, record_preference_verified
from app.services.memory_usage import memory_usage, lexical_relevance, classify_memory, broad_recall, terms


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


class MemoryHybridRetriever:
    """Scope-first structured + FTS retrieval with best-effort degradation."""

    def __init__(self, db: Session) -> None:
        self.db = db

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
        # ── Hard scope filters ──────────────────────────────────────────────
        workspace_scope = (
            (MemorySearchDocument.workspace_id == scope.workspace_id)
            | (
                MemorySearchDocument.workspace_id.is_(None)
                & (MemorySearchDocument.subject_user_id == scope.principal_user_id)
            )
        )
        if scope.cross_workspace_authorized:
            workspace_scope = workspace_scope | (
                MemorySearchDocument.subject_user_id == scope.principal_user_id
            )
        hard_filters = (
            MemorySearchDocument.tenant_id == scope.tenant_id,
            MemorySearchDocument.memory_layer.in_(allowed_layers),
            MemorySearchDocument.status.in_(("active", "historical")) if window is not None else MemorySearchDocument.status == "active",
            workspace_scope,
            (MemorySearchDocument.subject_user_id == scope.principal_user_id)
            | (MemorySearchDocument.subject_user_id.is_(None)),
            MemorySearchDocument.sensitivity.in_(scope.allowed_sensitivity),
        )
        if top_k <= 0:
            return RetrievalResult((), excluded)
        fts_scores = self._fts_scores(scope, query, limit=max(top_k * 5, 20))
        D, R = MemorySearchDocument, MemoryRecord
        canonical_ok = and_(
            R.tenant_id == scope.tenant_id,
            R.workspace_id.is_not_distinct_from(D.workspace_id),
            or_(R.subject_user_id.is_(None), R.subject_user_id == scope.principal_user_id),
            R.state == "active", R.lifecycle_status == "active", R.ledger_status == "active",
            R.zone != "archive" if window is None else True,
            R.deleted_at.is_(None), R.content_destroyed_at.is_(None),
            R.auto_recall_suppressed.is_(False),
            R.sensitivity.in_(scope.allowed_sensitivity), R.memory_layer.in_(allowed_layers),
            (or_(R.atom_schema_version < 1, R.summary_eligibility.in_(("durable", "current", "historical")))
             if window is not None else
             or_(R.atom_schema_version < 1, R.summary_eligibility.in_(("durable", "current")), and_(R.record_kind == "event_summary", R.summary_eligibility == "historical"))),
            R.temporal_status.not_in(("cancelled", "rescheduled", "lapsed_unverified", "expired")),
            or_(R.valid_until.is_(None), R.valid_until >= now) if window is None else True,
        )
        statement = (select(D, R).outerjoin(R, and_(D.target_type == "memory", R.id == D.target_id))
            .where(*hard_filters, or_(R.id.is_(None), canonical_ok),
                   or_(D.valid_until.is_(None), D.valid_until >= now) if window is None else True,
                   D.confidence >= min_confidence)
            .order_by(D.id))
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
                eligible = statement.order_by(None).with_only_columns(
                    D.target_id.label("target"), D.content_hash.label("projection_hash"),
                    R.content_hash.label("canonical_hash"),
                ).where(D.target_type == "memory", D.workspace_id == scope.workspace_id).subquery()
                semantic_boosts, embedding_status = cached_semantic_candidates(
                    self.db, scope.workspace_id, get_settings(), query, eligible, embedding_cfg, limit=pool_limit * 2,
                )
        except Exception:
            embedding_status = "unavailable"
        turn_latency.mark("embedding_" + embedding_status)

        def preliminary_rows(rows):
            for document, record in rows:
                if document.target_type == "memory" and record is None:
                    projection = document.metadata_json or {}
                    if projection.get("temporal_status") in {"cancelled", "rescheduled", "lapsed_unverified", "expired"} or projection.get("summary_eligibility") == "excluded":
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
                    semantic=semantic_boosts.get(document.target_id, 0.0) / max(0.25, semantic_weight), lexical_override=title_relevance,
                    temporal_match=temporal_match,
                )
                if not preliminary.allowed:
                    excluded["irrelevant" if preliminary.reason == "irrelevant_to_current_request" else "usage_policy"] += 1
                    continue
                yield document, record, policy, usage_type, temporal_match

        def bounded_rows():
            for rows in self._candidate_batches(statement, scope, query, fts_scores, semantic_boosts,
                                                pool_limit, window, lambda: len(pool) >= top_k):
                eligible = list(preliminary_rows(rows))
                records = {record.id: record for _, record, *_ in eligible if record is not None}
                batch = MemorySourceBatch(self.db, list(records.values()))
                for document, record, policy, usage_type, temporal_match in eligible:
                    yield document, record, policy, usage_type, temporal_match, batch

        semantic_entries = {}
        for document, record, policy, usage_type, temporal_match, batch in bounded_rows():
            if document.target_type == "memory" and record is not None:
                revision = batch.revisions.get(record.id)
                if revision is None or not revision.content or revision.content != document.content or record_source_reason(self.db, record, revision.content, batch=batch):
                    excluded["unsafe_source"] += 1
                    continue
            is_preference = classify_memory(document.content, usage_type)["role"] == "preference"
            verified = (record_preference_verified(self.db, record, document.content, batch=batch) if record else False) if is_preference else True
            applicability = memory_usage(
                query, document.content, memory_type=usage_type, policy=policy,
                same_task=bool(scope.task_id and document.task_id == scope.task_id),
                same_conversation=bool(scope.conversation_id and document.conversation_id == scope.conversation_id),
                semantic=1.0, preference_verified=verified, temporal_match=temporal_match,
            )
            if not applicability.allowed:
                excluded["usage_policy"] += 1
                continue
            tokens = _tokens(f"{document.subject} {document.content}")
            lexical = len(query_tokens & tokens) / math.sqrt(len(query_tokens) * len(tokens)) if query_tokens and tokens else 0.0
            lexical = max(lexical, fts_scores.get(document.id, 0.0), lexical_relevance(query, document.content))
            entity = float(bool(query_tokens & _tokens(document.entity_aliases_text)))
            scope_score = 1.0 if document.task_id and document.task_id == scope.task_id else 0.85 if document.workspace_id == scope.workspace_id else 0.70 if document.workspace_id is None else 0.45
            score = 2.0 * lexical + 0.15 * scope_score + 0.15 * entity + 0.05 * document.importance + 0.05 * document.confidence
            external = (document.metadata_json or {}).get("external_source") or {}
            try:
                observed = datetime.fromisoformat(str(external.get("observed_at") or "").replace("Z", "+00:00")).timestamp()
            except (ValueError, TypeError, OverflowError):
                observed = 0.0
            rank = (-score, -observed, document.target_id, document.id)
            key = (document.target_type, " ".join(document.content.casefold().split()))
            entry = (rank, document, policy, verified, record)
            previous = pool.get(key)
            if previous is not None:
                excluded["duplicate"] += 1
            if previous is None or rank < previous[0]:
                pool[key] = entry
            if document.target_id in semantic_boosts:
                semantic_entries.setdefault(key, entry)
            if len(pool) > pool_limit:
                del pool[max(pool, key=lambda value: pool[value][0])]
        for key, entry in semantic_entries.items():
            pool.setdefault(key, entry)
        documents = [item[1] for item in sorted(pool.values(), key=lambda item: item[0])]
        policies = {item[1].id: item[2] for item in pool.values()}
        preference_checks = {item[1].id: item[3] for item in pool.values()}
        canonical_records = {item[1].id: item[4] for item in pool.values()}
        candidates: list[RetrievalCandidate] = []
        for document in documents:
            # ── Lifecycle: expired documents ────────────────────────────────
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
            raw_boost = max(0.0, float(semantic_boosts.get(document.target_id, 0.0)))
            semantic = min(
                1.0,
                raw_boost / max(0.25, semantic_weight),
            )
            applicability = memory_usage(
                query, document.content, memory_type=document.memory_type if document.target_type == "memory" else "external_reference",
                policy=policies.get(document.id), semantic=semantic, lexical_override=lexical_relevance(query, document.subject),
                same_task=bool(scope.task_id and document.task_id == scope.task_id),
                same_conversation=bool(scope.conversation_id and document.conversation_id == scope.conversation_id),
                preference_verified=preference_checks.get(document.id, False),
                temporal_match=window is not None,
            )
            if not applicability.allowed:
                excluded["irrelevant" if applicability.reason == "irrelevant_to_current_request" else "usage_policy"] += 1
                continue
            score = (
                0.65 * applicability.relevance
                + 0.15 * scope_score
                + 0.10 * importance
                + 0.05 * confidence
                + 0.05 * entity
            )
            if score < min_score:
                excluded["quality"] += 1
                continue
            record = canonical_records.get(document.id)
            event_at = record.event_at if record else document.event_at
            metadata = temporal_metadata(record.structured_payload if record else document.metadata_json)
            occurrence = ({**metadata, "event_at": utc_datetime(event_at).isoformat() if event_at else None}
                          if event_at is not None or metadata else None)
            candidates.append(
                RetrievalCandidate(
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
                        (record := canonical_records.get(document.id)) is not None
                        and record.assertion_type == "explicit"
                    ) else "derived"),
                    allowed_effect=applicability.allowed_effect,
                    occurrence=occurrence,
                    retrieval_reason=applicability.reason,
                )
            )
        def _sort_key(item: RetrievalCandidate) -> tuple[float, float, str]:
            observed_rank = 0.0
            if item.external_source:
                try:
                    observed_rank = datetime.fromisoformat(
                        str(item.external_source.get("observed_at") or "").replace("Z", "+00:00")
                    ).timestamp()
                except (TypeError, ValueError, OverflowError):
                    observed_rank = 0.0
            return (-item.score, -observed_rank, item.target_id)

        # Benchmark updates with the same lexical score prefer the latest
        # historical observation, while ordinary memories retain the stable ID
        # tie-break used before this provenance field existed.
        candidates.sort(key=_sort_key)
        deduped: list[RetrievalCandidate] = []
        seen: set[tuple[str, str]] = set()
        for candidate in candidates:
            key = (candidate.target_type, re.sub(r"\s+", " ", candidate.content.casefold()).strip())
            if key in seen:
                excluded["duplicate"] += 1
                continue
            seen.add(key)
            deduped.append(candidate)
            if len(deduped) >= top_k:
                break
        degraded: tuple[str, ...] = ()
        if embedding_status not in {"disabled", "ok", "cache_hit", "no_match", "no_candidates"}:
            degraded = ("embedding_" + embedding_status,)
        return RetrievalResult(tuple(deduped), excluded, degraded)

    def _candidate_batches(self, statement, scope, query, fts, vectors, limit, window, enough):
        """Keep separate lanes for scope, preferences, FTS and semantic hits.

        Do not assume FTS coverage: legacy projections can lack FTS rows and
        SQLite trigram cannot match two-character Chinese words. Rank the
        scoped fallback by overlap *before* limiting ORM materialization.
        """
        d, r = MemorySearchDocument, MemoryRecord
        ids = statement.order_by(None).with_only_columns(d.id)
        page_size = max(64, min(limit * 2, 256))
        keywords = sorted(terms(query), key=lambda value: (-len(value), value))
        if window is not None or broad_recall(query):
            with self.db.execute(statement.execution_options(yield_per=128)) as stream:
                yield from stream.partitions(128)
            return
        # Small workspaces need neither multiple queries nor approximate ranking.
        small = list(self.db.scalars(ids.limit(page_size + 1)))
        if len(small) <= page_size:
            if small:
                yield self.db.execute(statement.where(d.id.in_(small))).all()
            return
        preferred = set(fts)
        if vectors:
            preferred.update(self.db.scalars(ids.where(d.target_type == "memory", d.target_id.in_(vectors.keys()))))
        lanes = [or_(d.memory_type == "learning_preference", d.metadata_json["usage_role"].as_string() == "preference",
                     r.structured_payload["usage_policy"]["role"].as_string() == "preference")]
        if scope.task_id:
            lanes.append(d.task_id == scope.task_id)
        if scope.conversation_id:
            lanes.append(d.conversation_id == scope.conversation_id)
        for lane in lanes:
            preferred.update(self.db.scalars(ids.where(lane).order_by(d.importance.desc(), d.updated_at.desc(), d.id).limit(limit)))
        if len(keywords) > 32:
            # A long prompt can exceed SQL expression/parameter limits. Rank
            # narrow rows against ALL terms, including the tail of the prompt.
            left = set(keywords)
            scores = []
            columns = ids.with_only_columns(d.id, d.subject, d.content)
            with self.db.execute(columns.execution_options(yield_per=256)) as stream:
                for doc_id, subject, content in stream:
                    right = terms(subject + " " + content)
                    hits = len(left & right)
                    if hits:
                        scores.append((-hits / math.sqrt(len(right)), doc_id))
            scores.sort()
            for offset in range(0, max(1, len(scores)), page_size):
                selected = sorted(preferred.union(doc_id for _, doc_id in scores[offset:offset + page_size]))
                for start in range(0, len(selected), 128):
                    yield self.db.execute(statement.where(d.id.in_(selected[start:start + 128]))).all()
                if enough():
                    break
                preferred.clear()
            return
        combined = func.lower(d.subject + " " + d.content + " " + d.entity_aliases_text)
        matches = [combined.contains(term, autoescape=True) for term in keywords]
        if matches:
            overlap = sum(case((match, 1), else_=0) for match in matches)
            ranked = ids.where(or_(*matches)).order_by(overlap.desc(), d.importance.desc(), d.confidence.desc(), d.id)
        else:
            ranked = ids.where(False)
        # If initial hits were deleted, unsafe, duplicates or outside the live
        # permission set, page through later matches until a useful set survives.
        with self.db.execute(ranked.execution_options(yield_per=page_size)) as hits:
            pages = hits.scalars().partitions(page_size)
            page = next(pages, ())
            while page or preferred:
                selected = sorted(preferred.union(page))
                for offset in range(0, len(selected), 128):
                    yield self.db.execute(statement.where(d.id.in_(selected[offset:offset + 128]))).all()
                if enough():
                    return
                preferred.clear()
                page = next(pages, ())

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
