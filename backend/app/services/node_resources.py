from __future__ import annotations

from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.models import (
    AnswerRecord,
    Exercise,
    FileRecord,
    FileReference,
    FileTextChunk,
    Graph,
    GraphNode,
    MaterialReadingState,
    SourceLink,
    SourceRecord,
    utc_now,
)
from app.domain.schemas.node_resources import (
    MaterialReadingStateUpdateRequest,
    MaterialReadingStateView,
    MaterialReadingSummaryView,
    NodeProgressBreakdownView,
    NodeResourceItemView,
    NodeResourceLinkCreateRequest,
    NodeResourceLinkUpdateRequest,
    NodeResourceRelationType,
    NodeResourceSource,
    NodeResourceStatus,
    NodeResourcesResponse,
    ResourceKind,
    ResourceLinkedNodeView,
)

MAX_VISITED_LOCATIONS = 500
VALID_RELATION_TYPES: set[str] = {"core", "supplement", "example", "exercise", "extension"}
VALID_SOURCES: set[str] = {"user", "ai"}
VALID_STATUSES: set[str] = {"candidate", "confirmed", "stale"}


def _normalize_relation_type(value: str | None) -> NodeResourceRelationType:
    if value in VALID_RELATION_TYPES:
        return value  # type: ignore[return-value]
    return "core"


def _normalize_source(value: str | None) -> NodeResourceSource:
    if value in VALID_SOURCES:
        return value  # type: ignore[return-value]
    return "user"


def _normalize_status(value: str | None) -> NodeResourceStatus:
    if value in VALID_STATUSES:
        return value  # type: ignore[return-value]
    return "confirmed"


def _default_fragment_label(
    *,
    fragment_label: str = "",
    page_start: int | None = None,
    page_end: int | None = None,
    timestamp_start: str | None = None,
    timestamp_end: str | None = None,
    locator: str = "",
) -> str:
    if fragment_label.strip():
        return fragment_label.strip()
    if page_start is not None and page_end is not None and page_end != page_start:
        return f"第 {page_start}–{page_end} 页"
    if page_start is not None:
        return f"第 {page_start} 页"
    if timestamp_start and timestamp_end:
        return f"{timestamp_start}–{timestamp_end}"
    if timestamp_start:
        return timestamp_start
    return locator.strip()


class MaterialReadingService:
    """Persist and query cross-session reading progress independently of mastery."""

    def __init__(self, db: Session, workspace_id: str, user_id: str | None = None) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.user_id = user_id

    def _state_query(self, resource_kind: ResourceKind, resource_id: str):
        stmt = select(MaterialReadingState).where(
            MaterialReadingState.workspace_id == self.workspace_id,
            MaterialReadingState.resource_kind == resource_kind,
            MaterialReadingState.resource_id == resource_id,
        )
        if self.user_id is None:
            stmt = stmt.where(MaterialReadingState.user_id.is_(None))
        else:
            stmt = stmt.where(MaterialReadingState.user_id == self.user_id)
        return stmt

    def get_state_map(
        self, resource_kind: ResourceKind, resource_ids: list[str]
    ) -> dict[str, MaterialReadingState]:
        if not resource_ids:
            return {}
        stmt = select(MaterialReadingState).where(
            MaterialReadingState.workspace_id == self.workspace_id,
            MaterialReadingState.resource_kind == resource_kind,
            MaterialReadingState.resource_id.in_(list(dict.fromkeys(resource_ids))),
        )
        if self.user_id is None:
            stmt = stmt.where(MaterialReadingState.user_id.is_(None))
        else:
            stmt = stmt.where(MaterialReadingState.user_id == self.user_id)
        rows = self.db.scalars(stmt).all()
        return {row.resource_id: row for row in rows}

    def get_state(self, resource_kind: ResourceKind, resource_id: str) -> MaterialReadingStateView:
        row = self.db.scalar(self._state_query(resource_kind, resource_id))
        if row is None:
            return MaterialReadingStateView(
                resource_kind=resource_kind,
                resource_id=resource_id,
            )
        visited = list(row.visited_locations or [])
        return MaterialReadingStateView(
            resource_kind=resource_kind,
            resource_id=resource_id,
            last_location=dict(row.last_location or {}),
            visited_locations=visited,
            visited_units=len(visited),
            total_units=max(0, int(row.total_units or 0)),
            reading_progress=max(0.0, min(1.0, float(row.reading_progress or 0.0))),
            last_read_at=row.last_read_at,
        )

    def upsert_state(
        self,
        resource_kind: ResourceKind,
        resource_id: str,
        payload: MaterialReadingStateUpdateRequest,
    ) -> MaterialReadingStateView:
        row = self.db.scalar(self._state_query(resource_kind, resource_id))
        now = utc_now()
        if row is None:
            row = MaterialReadingState(
                workspace_id=self.workspace_id,
                user_id=self.user_id,
                resource_kind=resource_kind,
                resource_id=resource_id,
                last_location={},
                visited_locations=[],
                total_units=0,
                reading_progress=0.0,
                last_read_at=now,
            )
            self.db.add(row)

        if payload.last_location:
            merged_location = dict(row.last_location or {})
            merged_location.update(payload.last_location)
            row.last_location = merged_location

        visited = list(row.visited_locations or [])
        unit = (payload.visited_unit or "").strip()
        if not unit and payload.last_location:
            page = payload.last_location.get("page")
            slide = payload.last_location.get("slide")
            if isinstance(page, int) and page > 0:
                unit = f"page:{page}"
            elif isinstance(slide, int) and slide > 0:
                unit = f"slide:{slide}"
        if unit and unit not in visited:
            visited.append(unit)
            if len(visited) > MAX_VISITED_LOCATIONS:
                visited = visited[-MAX_VISITED_LOCATIONS:]
        row.visited_locations = visited

        if payload.total_units is not None and payload.total_units > 0:
            row.total_units = max(int(row.total_units or 0), int(payload.total_units))

        if payload.reading_progress is not None:
            row.reading_progress = max(0.0, min(1.0, float(payload.reading_progress)))
        elif row.total_units > 0:
            row.reading_progress = max(0.0, min(1.0, len(visited) / float(row.total_units)))
        row.last_read_at = now
        self.db.flush()
        return self.get_state(resource_kind, resource_id)

    def get_summary(
        self,
        resource_kind: ResourceKind,
        resource_id: str,
        *,
        page: int | None = None,
        locator: str | None = None,
    ) -> MaterialReadingSummaryView:
        state = self.get_state(resource_kind, resource_id)
        node_service = NodeResourceService(self.db, self.workspace_id, self.user_id)
        linked_nodes = node_service.list_nodes_for_resource(
            resource_kind, resource_id, page=page, locator=locator
        )
        related_qa_count = 0
        if resource_kind == "file":
            related_qa_count = int(
                self.db.scalar(
                    select(func.count(FileReference.id)).where(
                        FileReference.workspace_id == self.workspace_id,
                        FileReference.file_id == resource_id,
                        FileReference.target_type == "message",
                    )
                )
                or 0
            )
        return MaterialReadingSummaryView(
            state=state,
            linked_nodes=linked_nodes,
            related_qa_count=related_qa_count,
        )


class NodeResourceService:
    """Unified node <-> learning resource mapping over FileReference and SourceLink."""

    def __init__(self, db: Session, workspace_id: str, user_id: str | None = None) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.user_id = user_id
        self.reading = MaterialReadingService(db, workspace_id, user_id)

    def _require_node(self, node_id: str, graph_id: str | None = None) -> GraphNode:
        stmt = select(GraphNode).where(
            GraphNode.workspace_id == self.workspace_id,
            GraphNode.id == node_id,
        )
        if graph_id is not None:
            stmt = stmt.where(GraphNode.graph_id == graph_id)
        node = self.db.scalar(stmt)
        if node is None:
            raise AppError(404, "graph_node_not_found", "Knowledge node not found", {"node_id": node_id})
        return node

    def list_for_node(
        self, node_id: str, *, graph_id: str | None = None
    ) -> NodeResourcesResponse:
        node = self._require_node(node_id, graph_id=graph_id)
        items: list[NodeResourceItemView] = []

        file_refs = self.db.scalars(
            select(FileReference)
            .where(
                FileReference.workspace_id == self.workspace_id,
                FileReference.target_type == "node",
                FileReference.target_id == node.id,
            )
            .order_by(FileReference.created_at.desc(), FileReference.id.desc())
        ).all()
        file_ids = [ref.file_id for ref in file_refs]
        files_by_id: dict[str, FileRecord] = {}
        if file_ids:
            for file_rec in self.db.scalars(
                select(FileRecord).where(
                    FileRecord.workspace_id == self.workspace_id,
                    FileRecord.id.in_(file_ids),
                )
            ).all():
                files_by_id[file_rec.id] = file_rec
        file_states = self.reading.get_state_map("file", file_ids)

        for ref in file_refs:
            file_rec = files_by_id.get(ref.file_id)
            if file_rec is None:
                continue
            meta = dict(ref.metadata_json or {})
            state = file_states.get(ref.file_id)
            page_start = meta.get("page_start") if isinstance(meta.get("page_start"), int) else None
            page_end = meta.get("page_end") if isinstance(meta.get("page_end"), int) else None
            timestamp_start = meta.get("timestamp_start") if isinstance(meta.get("timestamp_start"), str) else None
            timestamp_end = meta.get("timestamp_end") if isinstance(meta.get("timestamp_end"), str) else None
            fragment_label = _default_fragment_label(
                fragment_label=str(meta.get("fragment_label") or ""),
                page_start=page_start,
                page_end=page_end,
                timestamp_start=timestamp_start,
                timestamp_end=timestamp_end,
                locator=ref.locator or "",
            )
            relevance = meta.get("relevance_score")
            items.append(
                NodeResourceItemView(
                    link_id=ref.id,
                    node_id=node.id,
                    resource_kind="file",
                    resource_id=file_rec.id,
                    title=file_rec.original_name,
                    mime_type=file_rec.mime_type or "",
                    file_size_bytes=file_rec.size_bytes,
                    locator=ref.locator or "",
                    fragment_label=fragment_label,
                    page_start=page_start,
                    page_end=page_end,
                    timestamp_start=timestamp_start,
                    timestamp_end=timestamp_end,
                    relation_type=_normalize_relation_type(meta.get("relation_type") or ref.relation),
                    relevance_score=float(relevance) if isinstance(relevance, (int, float)) else None,
                    reason=str(meta.get("reason") or ""),
                    source=_normalize_source(meta.get("source")),
                    status=_normalize_status(meta.get("status")),
                    reading_progress=max(0.0, min(1.0, float(state.reading_progress))) if state else 0.0,
                    visited_units=len(state.visited_locations or []) if state else 0,
                    total_units=int(state.total_units or 0) if state else 0,
                    last_location=dict(state.last_location or {}) if state else {},
                    last_read_at=state.last_read_at if state else None,
                    created_at=ref.created_at,
                )
            )

        source_links = self.db.scalars(
            select(SourceLink)
            .where(
                SourceLink.workspace_id == self.workspace_id,
                SourceLink.target_type == "node",
                SourceLink.target_id == node.id,
            )
            .order_by(SourceLink.created_at.desc(), SourceLink.id.desc())
        ).all()
        source_ids = [link.source_id for link in source_links]
        sources_by_id: dict[str, SourceRecord] = {}
        if source_ids:
            for src in self.db.scalars(
                select(SourceRecord).where(
                    SourceRecord.workspace_id == self.workspace_id,
                    SourceRecord.id.in_(source_ids),
                )
            ).all():
                sources_by_id[src.id] = src
        source_states = self.reading.get_state_map("source", source_ids)

        for link in source_links:
            src = sources_by_id.get(link.source_id)
            if src is None:
                continue
            meta = dict((src.metadata_json or {}).get("node_links", {}).get(node.id, {}))
            state = source_states.get(link.source_id)
            relevance = meta.get("relevance_score")
            items.append(
                NodeResourceItemView(
                    link_id=link.id,
                    node_id=node.id,
                    resource_kind="source",
                    resource_id=src.id,
                    title=src.title or src.final_url or src.source_url,
                    mime_type=src.content_type or "text/html",
                    url=src.final_url or src.source_url,
                    locator=str(meta.get("locator") or ""),
                    fragment_label=str(meta.get("fragment_label") or src.authorized_domain or "网页资料"),
                    relation_type=_normalize_relation_type(meta.get("relation_type") or link.relation),
                    relevance_score=float(relevance) if isinstance(relevance, (int, float)) else None,
                    reason=str(meta.get("reason") or ""),
                    source=_normalize_source(meta.get("source")),
                    status=_normalize_status(meta.get("status")),
                    reading_progress=max(0.0, min(1.0, float(state.reading_progress))) if state else 0.0,
                    visited_units=len(state.visited_locations or []) if state else 0,
                    total_units=int(state.total_units or 0) if state else 0,
                    last_location=dict(state.last_location or {}) if state else {},
                    last_read_at=state.last_read_at if state else None,
                    created_at=link.created_at,
                )
            )

        # Sort confirmed items before candidates, and core resources first.
        status_rank = {"confirmed": 0, "candidate": 1, "stale": 2}
        relation_rank = {"core": 0, "supplement": 1, "exercise": 2, "example": 3, "extension": 4}
        items.sort(
            key=lambda item: (
                status_rank.get(item.status, 3),
                relation_rank.get(item.relation_type, 5),
                -item.created_at.timestamp(),
            )
        )
        progress = self._build_progress_breakdown(node, items)
        return NodeResourcesResponse(node_id=node.id, items=items, progress=progress)

    def _build_progress_breakdown(
        self, node: GraphNode, items: list[NodeResourceItemView]
    ) -> NodeProgressBreakdownView:
        active_items = [item for item in items if item.status != "stale"]
        has_linked_resources = len(active_items) > 0
        reading_progress = (
            round(
                sum(item.reading_progress for item in active_items)
                / len(active_items)
                * 100
            )
            if active_items
            else 0
        )
        mastery_progress = max(0, min(100, round((float(node.mastery_stars or 0.0) / 5.0) * 100)))

        exercises = self.db.scalars(
            select(Exercise.id).where(
                Exercise.workspace_id == self.workspace_id,
                Exercise.node_id == node.id,
            )
        ).all()
        practice_total = len(exercises)
        practice_completed = 0
        if exercises:
            practice_completed = int(
                self.db.scalar(
                    select(func.count(func.distinct(AnswerRecord.exercise_id))).where(
                        AnswerRecord.workspace_id == self.workspace_id,
                        AnswerRecord.exercise_id.in_(exercises),
                    )
                )
                or 0
            )
        practice_progress = (
            max(0, min(100, round((practice_completed / practice_total) * 100)))
            if practice_total > 0
            else 0
        )

        if not has_linked_resources and mastery_progress == 0:
            hint = "尚未关联学习材料，可先上传/关联讲义或让 AI 寻找资料，再开始学习。"
        elif has_linked_resources and reading_progress < 40 and mastery_progress < 60:
            hint = "已有学习材料但阅读进度较低，建议先打开主要材料边读边问。"
        elif reading_progress >= 60 and practice_progress < 40:
            hint = "已阅读大部分材料，但缺少独立练习，建议围绕此节点做一组针对性练习巩固。"
        elif mastery_progress < 80:
            hint = "已初步接触材料，可通过主动回忆与追问检验理解盲区。"
        else:
            hint = "掌握度较好，可定期间隔复习或延伸探索关联知识点。"

        return NodeProgressBreakdownView(
            reading_progress=reading_progress,
            has_linked_resources=has_linked_resources,
            mastery_progress=mastery_progress,
            practice_progress=practice_progress,
            practice_completed=practice_completed,
            practice_total=practice_total,
            next_step_hint=hint,
        )

    def link_resource(
        self,
        node_id: str,
        payload: NodeResourceLinkCreateRequest,
        *,
        graph_id: str | None = None,
    ) -> NodeResourceItemView:
        node = self._require_node(node_id, graph_id=graph_id)
        if payload.resource_kind == "file":
            assert payload.file_id is not None
            file_rec = self.db.scalar(
                select(FileRecord).where(
                    FileRecord.workspace_id == self.workspace_id,
                    FileRecord.id == payload.file_id,
                )
            )
            if file_rec is None:
                raise AppError(404, "file_not_found", "File not found in this workspace", {"file_id": payload.file_id})
            locator = payload.locator.strip()
            if locator:
                chunk_exists = self.db.scalar(
                    select(FileTextChunk.id).where(
                        FileTextChunk.workspace_id == self.workspace_id,
                        FileTextChunk.file_id == file_rec.id,
                        FileTextChunk.locator == locator,
                    )
                )
                if chunk_exists is None:
                    # Preserve user/AI locator label in metadata even when chunks aren't indexed yet.
                    locator = ""
            meta: dict[str, Any] = {
                "relation_type": payload.relation_type,
                "reason": payload.reason.strip(),
                "source": payload.source,
                "status": payload.status,
                "fragment_label": _default_fragment_label(
                    fragment_label=payload.fragment_label,
                    page_start=payload.page_start,
                    page_end=payload.page_end,
                    timestamp_start=payload.timestamp_start,
                    timestamp_end=payload.timestamp_end,
                    locator=payload.locator,
                ),
            }
            if payload.relevance_score is not None:
                meta["relevance_score"] = float(payload.relevance_score)
            if payload.page_start is not None:
                meta["page_start"] = payload.page_start
            if payload.page_end is not None:
                meta["page_end"] = payload.page_end
            if payload.timestamp_start:
                meta["timestamp_start"] = payload.timestamp_start
            if payload.timestamp_end:
                meta["timestamp_end"] = payload.timestamp_end

            existing = self.db.scalar(
                select(FileReference).where(
                    FileReference.workspace_id == self.workspace_id,
                    FileReference.file_id == file_rec.id,
                    FileReference.target_type == "node",
                    FileReference.target_id == node.id,
                    FileReference.relation == payload.relation_type,
                    FileReference.locator == locator,
                )
            )
            if existing is not None:
                merged_meta = dict(existing.metadata_json or {})
                merged_meta.update(meta)
                existing.metadata_json = merged_meta
                ref = existing
            else:
                ref = FileReference(
                    workspace_id=self.workspace_id,
                    file_id=file_rec.id,
                    target_type="node",
                    target_id=node.id,
                    relation=payload.relation_type,
                    locator=locator,
                    metadata_json=meta,
                )
                self.db.add(ref)
            self.db.flush()
            items = self.list_for_node(node.id, graph_id=node.graph_id).items
            for item in items:
                if item.link_id == ref.id and item.resource_kind == "file":
                    return item
            raise AppError(500, "node_resource_link_failed", "Failed to load linked file resource")

        assert payload.source_id is not None
        src = self.db.scalar(
            select(SourceRecord).where(
                SourceRecord.workspace_id == self.workspace_id,
                SourceRecord.id == payload.source_id,
            )
        )
        if src is None:
            raise AppError(404, "source_not_found", "Source not found in this workspace", {"source_id": payload.source_id})
        link = self.db.scalar(
            select(SourceLink).where(
                SourceLink.workspace_id == self.workspace_id,
                SourceLink.source_id == src.id,
                SourceLink.target_type == "node",
                SourceLink.target_id == node.id,
            )
        )
        if link is None:
            link = SourceLink(
                workspace_id=self.workspace_id,
                source_id=src.id,
                target_type="node",
                target_id=node.id,
                relation=payload.relation_type,
            )
            self.db.add(link)
        else:
            link.relation = payload.relation_type
        src_meta = dict(src.metadata_json or {})
        node_links_meta = dict(src_meta.get("node_links") or {})
        node_links_meta[node.id] = {
            "relation_type": payload.relation_type,
            "reason": payload.reason.strip(),
            "source": payload.source,
            "status": payload.status,
            "locator": payload.locator.strip(),
            "fragment_label": payload.fragment_label.strip() or src.authorized_domain or "网页资料",
            **({"relevance_score": float(payload.relevance_score)} if payload.relevance_score is not None else {}),
        }
        src_meta["node_links"] = node_links_meta
        src.metadata_json = src_meta
        self.db.flush()
        items = self.list_for_node(node.id, graph_id=node.graph_id).items
        for item in items:
            if item.link_id == link.id and item.resource_kind == "source":
                return item
        raise AppError(500, "node_resource_link_failed", "Failed to load linked web source")

    def update_link(
        self,
        node_id: str,
        link_id: str,
        payload: NodeResourceLinkUpdateRequest,
        *,
        graph_id: str | None = None,
    ) -> NodeResourceItemView:
        node = self._require_node(node_id, graph_id=graph_id)
        if payload.resource_kind == "file":
            ref = self.db.scalar(
                select(FileReference).where(
                    FileReference.workspace_id == self.workspace_id,
                    FileReference.id == link_id,
                    FileReference.target_type == "node",
                    FileReference.target_id == node.id,
                )
            )
            if ref is None:
                raise AppError(404, "node_resource_not_found", "Node resource link not found")
            meta = dict(ref.metadata_json or {})
            if payload.relation_type is not None:
                ref.relation = payload.relation_type
                meta["relation_type"] = payload.relation_type
            if payload.reason is not None:
                meta["reason"] = payload.reason.strip()
            if payload.fragment_label is not None:
                meta["fragment_label"] = payload.fragment_label.strip()
            if payload.status is not None:
                meta["status"] = payload.status
            ref.metadata_json = meta
            self.db.flush()
        else:
            link = self.db.scalar(
                select(SourceLink).where(
                    SourceLink.workspace_id == self.workspace_id,
                    SourceLink.id == link_id,
                    SourceLink.target_type == "node",
                    SourceLink.target_id == node.id,
                )
            )
            if link is None:
                raise AppError(404, "node_resource_not_found", "Node source link not found")
            src = self.db.scalar(
                select(SourceRecord).where(
                    SourceRecord.workspace_id == self.workspace_id,
                    SourceRecord.id == link.source_id,
                )
            )
            if src is not None:
                src_meta = dict(src.metadata_json or {})
                node_links_meta = dict(src_meta.get("node_links") or {})
                entry = dict(node_links_meta.get(node.id) or {})
                if payload.relation_type is not None:
                    link.relation = payload.relation_type
                    entry["relation_type"] = payload.relation_type
                if payload.reason is not None:
                    entry["reason"] = payload.reason.strip()
                if payload.fragment_label is not None:
                    entry["fragment_label"] = payload.fragment_label.strip()
                if payload.status is not None:
                    entry["status"] = payload.status
                node_links_meta[node.id] = entry
                src_meta["node_links"] = node_links_meta
                src.metadata_json = src_meta
            self.db.flush()
        for item in self.list_for_node(node.id, graph_id=node.graph_id).items:
            if item.link_id == link_id and item.resource_kind == payload.resource_kind:
                return item
        raise AppError(404, "node_resource_not_found", "Updated node resource link not found")

    def unlink_resource(
        self,
        node_id: str,
        link_id: str,
        *,
        resource_kind: ResourceKind = "file",
        graph_id: str | None = None,
    ) -> None:
        node = self._require_node(node_id, graph_id=graph_id)
        if resource_kind == "file":
            ref = self.db.scalar(
                select(FileReference).where(
                    FileReference.workspace_id == self.workspace_id,
                    FileReference.id == link_id,
                    FileReference.target_type == "node",
                    FileReference.target_id == node.id,
                )
            )
            if ref is None:
                raise AppError(404, "node_resource_not_found", "Node resource link not found")
            self.db.delete(ref)
        else:
            link = self.db.scalar(
                select(SourceLink).where(
                    SourceLink.workspace_id == self.workspace_id,
                    SourceLink.id == link_id,
                    SourceLink.target_type == "node",
                    SourceLink.target_id == node.id,
                )
            )
            if link is None:
                raise AppError(404, "node_resource_not_found", "Node source link not found")
            self.db.delete(link)
        self.db.flush()

    def list_nodes_for_resource(
        self,
        resource_kind: ResourceKind,
        resource_id: str,
        *,
        page: int | None = None,
        locator: str | None = None,
    ) -> list[ResourceLinkedNodeView]:
        links: list[tuple[str, str, str, dict[str, Any], str]] = []
        if resource_kind == "file":
            rows = self.db.scalars(
                select(FileReference).where(
                    FileReference.workspace_id == self.workspace_id,
                    FileReference.file_id == resource_id,
                    FileReference.target_type == "node",
                )
            ).all()
            for ref in rows:
                links.append((ref.id, ref.target_id, ref.relation, dict(ref.metadata_json or {}), ref.locator or ""))
        else:
            rows = self.db.scalars(
                select(SourceLink).where(
                    SourceLink.workspace_id == self.workspace_id,
                    SourceLink.source_id == resource_id,
                    SourceLink.target_type == "node",
                )
            ).all()
            src = self.db.scalar(
                select(SourceRecord).where(
                    SourceRecord.workspace_id == self.workspace_id,
                    SourceRecord.id == resource_id,
                )
            )
            node_meta_map = dict((src.metadata_json or {}).get("node_links") or {}) if src else {}
            for sl in rows:
                entry = dict(node_meta_map.get(sl.target_id) or {})
                links.append((sl.id, sl.target_id, sl.relation, entry, str(entry.get("locator") or "")))

        if not links:
            return []
        node_ids = [item[1] for item in links]
        nodes = self.db.scalars(
            select(GraphNode).where(
                GraphNode.workspace_id == self.workspace_id,
                GraphNode.id.in_(node_ids),
            )
        ).all()
        nodes_by_id = {n.id: n for n in nodes}
        graph_ids = list({n.graph_id for n in nodes})
        graphs_by_id = {
            g.id: g
            for g in self.db.scalars(
                select(Graph).where(
                    Graph.workspace_id == self.workspace_id,
                    Graph.id.in_(graph_ids),
                )
            ).all()
        } if graph_ids else {}

        results: list[ResourceLinkedNodeView] = []
        for link_id, node_id, relation, meta, ref_locator in links:
            node = nodes_by_id.get(node_id)
            if node is None:
                continue
            graph = graphs_by_id.get(node.graph_id)
            page_start = meta.get("page_start") if isinstance(meta.get("page_start"), int) else None
            page_end = meta.get("page_end") if isinstance(meta.get("page_end"), int) else None
            matches = False
            if page is not None and page_start is not None:
                end = page_end if page_end is not None else page_start
                matches = page_start <= page <= end
            elif locator and ref_locator and locator.strip() == ref_locator.strip():
                matches = True
            results.append(
                ResourceLinkedNodeView(
                    link_id=link_id,
                    graph_id=node.graph_id,
                    graph_title=graph.title if graph else "",
                    node_id=node.id,
                    node_label=node.label,
                    node_type=node.node_type or "concept",
                    mastery_stars=float(node.mastery_stars or 0.0),
                    relation_type=_normalize_relation_type(meta.get("relation_type") or relation),
                    fragment_label=_default_fragment_label(
                        fragment_label=str(meta.get("fragment_label") or ""),
                        page_start=page_start,
                        page_end=page_end,
                        locator=ref_locator,
                    ),
                    locator=ref_locator,
                    page_start=page_start,
                    page_end=page_end,
                    status=_normalize_status(meta.get("status")),
                    matches_location=matches,
                )
            )
        results.sort(key=lambda item: (0 if item.matches_location else 1, item.graph_title, item.node_label))
        return results
