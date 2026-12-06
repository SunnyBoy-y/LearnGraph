"""Resolve node material against the current index and the reader's access."""

from sqlalchemy import select

from app.core.security import Principal
from app.domain.models import FileRecord, FileReference, FileTextChunk, Workspace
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
        chunk = self.db.scalar(self.chunks(file).where(FileTextChunk.id == chunk_id)) if file else None
        return (file, chunk) if chunk is not None else None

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
