"""Resolve node material against the current index and the reader's access."""

from sqlalchemy import or_, select

from app.core.security import Principal
from app.domain.models import FileRecord, FileReference, FileTextChunk, GraphEdge, GraphNode, GraphRelationEvidence, Workspace
from app.domain.schemas.graphs import GraphSource, RelationSource
from app.services.authorization import AuthorizationService


class LearningMaterialReader:
    def __init__(self, db, workspace_id: str, actor_id: str):
        self.db = db
        self.workspace_id = workspace_id
        self.workspace = db.get(Workspace, workspace_id)
        self.auth = AuthorizationService(
            db, Principal(actor_id, "", self.workspace.tenant_id if self.workspace else "", "")
        )
        self._files: dict[str, FileRecord | None] = {}
        self._chunks: dict[tuple[str, str], FileTextChunk | None] = {}

    def file(self, file_id: str) -> FileRecord | None:
        if file_id not in self._files:
            self._files[file_id] = (
                self.db.scalar(select(FileRecord).where(
                    FileRecord.id == file_id,
                    FileRecord.workspace_id == self.workspace_id,
                    FileRecord.lifecycle_status == "active",
                ))
                if self.workspace and self.auth.can_access_resource(self.workspace, "file", file_id, "read")
                else None
            )
        return self._files[file_id]

    def chunks(self, file: FileRecord):
        return select(FileTextChunk).where(
            FileTextChunk.workspace_id == self.workspace_id,
            FileTextChunk.file_id == file.id,
            FileTextChunk.lifecycle_status == "active",
            FileTextChunk.document_revision_id == file.active_revision_id,
        )

    def resolve(self, file_id: str, chunk_id: str):
        file = self.file(file_id)
        key = (file_id, chunk_id)
        if file and key not in self._chunks:
            self._chunks[key] = self.db.scalar(self.chunks(file).where(FileTextChunk.id == chunk_id))
        chunk = self._chunks.get(key)
        return (file, chunk) if chunk is not None else None

    def preload(self, pins):
        pending: dict[str, set[str]] = {}
        for pin in pins:
            if (pin.file_id, pin.chunk_id) not in self._chunks:
                pending.setdefault(pin.file_id, set()).add(pin.chunk_id)
        for file_id, ids in pending.items():
            file = self.file(file_id)
            if not file:
                continue
            keys = list(ids)
            for start in range(0, len(keys), 500):
                for chunk in self.db.scalars(self.chunks(file).where(FileTextChunk.id.in_(keys[start:start+500]))):
                    self._chunks[(file_id, chunk.id)] = chunk

    def source(self, pin: GraphSource, *, bind: bool = False):
        resolved = self.resolve(pin.file_id, pin.chunk_id)
        if not resolved:
            return None
        file, chunk = resolved
        if pin.content_hash is not None and (chunk.content_hash != pin.content_hash or
                                              chunk.document_revision_id != pin.document_revision_id):
            return None
        if bind:
            pin.document_revision_id = chunk.document_revision_id
            pin.content_hash = chunk.content_hash
        start, size = (pin.start, pin.length) if isinstance(pin, RelationSource) else (0, 480)
        text = chunk.content[start:start + size].strip()
        if not text:
            return None
        return {**pin.model_dump(), "filename": file.original_name, "locator": chunk.locator,
                "locator_json": chunk.locator_json, "excerpt": text}

    def judgements(self, graph_id: str, node_ids: list[str], *, limit: int = 40):
        edges = self.db.execute(select(GraphEdge, GraphRelationEvidence.judgement)
            .join(GraphRelationEvidence, GraphRelationEvidence.edge_id == GraphEdge.id)
            .where(GraphEdge.workspace_id == self.workspace_id, GraphEdge.graph_id == graph_id,
                   GraphRelationEvidence.workspace_id == self.workspace_id,
                   or_(GraphEdge.source_node_id.in_(node_ids), GraphEdge.target_node_id.in_(node_ids)))
            .order_by(GraphEdge.created_at.desc(), GraphEdge.id).limit(limit)).all()
        if not edges:
            return []
        ids = {node for edge, _ in edges for node in (edge.source_node_id, edge.target_node_id)}
        labels = dict(self.db.execute(select(GraphNode.id, GraphNode.label).where(
            GraphNode.workspace_id == self.workspace_id, GraphNode.graph_id == graph_id, GraphNode.id.in_(ids))).all())
        result = []
        for edge, judgement in edges:
            pins = [RelationSource.model_validate(p) for p in judgement.get("evidence", [])]
            sources = [source for p in pins if (source := self.source(p))]
            stale = len(sources) != len(pins)
            if edge.source_node_id not in labels or edge.target_node_id not in labels:
                continue
            result.append({
                "edge_id": edge.id, "source_ref": edge.source_node_id, "target_ref": edge.target_node_id,
                "source_label": labels[edge.source_node_id], "target_label": labels[edge.target_node_id],
                "relation": edge.relation, "origin": judgement["origin"], "stale": stale,
                "rationale": "" if stale else judgement["rationale"],
                "conditions": "" if stale else judgement.get("conditions", ""), "sources": sources,
            })
        return result

    def for_nodes(self, node_ids: list[str], *, limit: int = 6):
        links = self.db.scalars(select(FileReference).where(
            FileReference.workspace_id == self.workspace_id,
            FileReference.target_type == "node", FileReference.target_id.in_(node_ids),
        ).order_by(FileReference.relation != "core", FileReference.created_at, FileReference.id).limit(80))
        seen: set[str] = set()
        result = []
        for link in links:
            meta = link.metadata_json or {}
            if meta.get("status", "confirmed") != "confirmed":
                continue
            file = self.file(link.file_id)
            if file is None:
                continue
            query = self.chunks(file)
            if meta.get("chunk_id"):
                query = query.where(
                    FileTextChunk.id == meta["chunk_id"],
                    FileTextChunk.document_revision_id == meta.get("document_revision_id"),
                    FileTextChunk.content_hash == meta.get("content_hash"),
                )
            elif link.locator:
                query = query.where(FileTextChunk.locator == link.locator)
            elif isinstance(meta.get("page_start"), int):
                page = FileTextChunk.locator_json["page"].as_integer()
                query = query.where(page.between(meta["page_start"], meta.get("page_end") or meta["page_start"]))
            else:
                continue  # An entire file link is not itself evidence for a quotation.
            for chunk in self.db.scalars(query.order_by(FileTextChunk.ordinal).limit(2)):
                if chunk.id not in seen and chunk.content.strip():
                    seen.add(chunk.id)
                    result.append((link.target_id, file, chunk))
                    if len(result) >= limit:
                        return result
        return result
