"""Authorized, server-side library filtering, counts and bounded file pages."""
from __future__ import annotations

import re
import unicodedata
from functools import lru_cache

from sqlalchemy import and_, case, exists, func, literal, literal_column, or_, select
from sqlalchemy.orm import aliased

from app.domain.models import ChatSession, FileRecord, FileReference, ImageGenerationTask, Message, Project, SessionWorkspaceEntry
from app.domain.schemas.files import FileView
from app.services.authorization import AuthorizationService
from app.services.library_directories import attach_directories

GENERATED_SOURCES = ("agent", "agent_write", "agent_publish", "generated_image", "completed", "image_generation", "learning_package", "graph_cover")
ATTACHMENT_SOURCES = ("chat_attachment", "chat_context", "attachment")


@lru_cache(maxsize=2048)
def _natural_name(value):
    value = "".join(char for char in unicodedata.normalize("NFKD", value.lower()) if not unicodedata.combining(char))
    return tuple((0, int(part)) if part.isascii() and part.isdigit() else (1, part) for part in re.split(r"([0-9]+)", value))


class FileBrowser:
    def __init__(self, db, context):
        self.db, self.context = db, context
        self.workspace = context.workspace_id
        self.auth = AuthorizationService(db, context.principal)
        sqlite = db.get_bind().dialect.name == "sqlite"
        if sqlite:
            connection = db.connection().connection.driver_connection
            connection.create_function("lg_file_lower", 1, lambda value: (value or "").lower(), deterministic=True)
            connection.create_collation("LG_LIBRARY_NAME", lambda left, right: (_natural_name(left) > _natural_name(right)) - (_natural_name(left) < _natural_name(right)))
            self.lower = func.lg_file_lower
            self.name_order = FileRecord.original_name.collate("LG_LIBRARY_NAME")
        else:
            self.lower = func.lower
            self.name_order = literal_column("(SELECT array_agg(CASE WHEN token[1] ~ '^[0-9]+$' THEN lpad(ltrim(token[1], '0'), 255, '0') ELSE token[1] END ORDER BY ord) FROM regexp_matches(lower(files.original_name), '([0-9]+|[^0-9]+)', 'g') WITH ORDINALITY AS matches(token, ord))")
        self.file_scope = (FileRecord.workspace_id == self.workspace,
                           self.auth.resource_predicate(context.workspace, "file", FileRecord))
        refs = select(FileReference.file_id, Message.session_id, Message.created_at,
                      FileReference.relation.label("relation")).join(Message, Message.id == FileReference.target_id).where(
            FileReference.workspace_id == self.workspace, FileReference.target_type == "message",
            FileReference.relation.in_((*ATTACHMENT_SOURCES, "generated_image")),
        )
        entries = select(SessionWorkspaceEntry.file_id, SessionWorkspaceEntry.chat_session_id,
                         SessionWorkspaceEntry.created_at, SessionWorkspaceEntry.source).where(SessionWorkspaceEntry.workspace_id == self.workspace)
        images = select(ImageGenerationTask.file_id, ImageGenerationTask.session_id,
                        ImageGenerationTask.created_at, ImageGenerationTask.status).where(
            ImageGenerationTask.workspace_id == self.workspace, ImageGenerationTask.status == "completed")
        raw = refs.union_all(entries, images).subquery()
        self.links = select(raw.c.file_id, raw.c.session_id, raw.c.created_at, raw.c.relation).join(
            ChatSession, ChatSession.id == raw.c.session_id,
        ).where(ChatSession.workspace_id == self.workspace,
                self.auth.resource_predicate(context.workspace, "session", ChatSession)).subquery()
        has_generated = exists(select(1).select_from(self.links).where(
            self.links.c.file_id == FileRecord.id, self.links.c.relation.in_(GENERATED_SOURCES))).correlate(FileRecord)
        has_attachment = exists(select(1).select_from(self.links).where(
            self.links.c.file_id == FileRecord.id, self.links.c.relation.in_(ATTACHMENT_SOURCES))).correlate(FileRecord)
        self.origin = case(
            (or_(FileRecord.source.in_(GENERATED_SOURCES), has_generated), "generated"),
            (or_(FileRecord.source.in_(ATTACHMENT_SOURCES), and_(FileRecord.source == "upload", has_attachment)), "conversation"),
            (FileRecord.source.in_(("upload", "library_upload")), "learning"), else_="other")
        # All extension literals are ASCII. Keep Unicode case folding for the
        # user's search, not a Python callback for every suffix on every row.
        name, mime = func.lower(FileRecord.original_name), func.lower(FileRecord.mime_type)
        def extensions(*values):
            if sqlite:
                suffixes = {}
                for value in values:
                    suffixes.setdefault(len(value) + 1, []).append("." + value)
                return or_(*(func.substr(name, -length).in_(options) for length, options in suffixes.items()))
            return or_(*(name.endswith("." + value, autoescape=True) for value in values))
        archives = ("zip", "rar", "7z", "tar", "gz")
        audio = ("mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "silk", "amr")
        video = ("mp4", "webm", "mov", "mkv", "m4v")
        images = ("png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif")
        self.category = case(
            (extensions(*archives), "archive"),
            (extensions("xls", "csv", "tsv", "ods"), "spreadsheet"),
            (extensions("ppt", "odp"), "powerpoint"),
            (extensions("doc", "odt", "rtf"), "document"),
            (or_(extensions("pdf"), mime.startswith("application/pdf")), "pdf"),
            (or_(extensions("epub"), mime.startswith("application/epub+zip")), "other"),
            (or_(extensions("docx"), mime.contains("wordprocessingml")), "document"),
            (or_(extensions("pptx"), mime.contains("presentationml")), "powerpoint"),
            (or_(extensions("xlsx"), mime.contains("spreadsheetml")), "spreadsheet"),
            (mime.in_(("application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint")), "other"),
            (mime.in_(("text/csv", "application/csv", "text/tab-separated-values")), "spreadsheet"),
            (or_(mime.startswith("audio/"), extensions(*audio)), "audio"),
            (or_(mime.startswith("video/"), extensions(*video)), "video"),
            (or_(mime.startswith("image/"), extensions(*images)), "image"),
            (or_(mime.startswith("text/"), mime.in_(("application/json", "application/ld+json", "application/xml", "application/rtf", "application/xhtml+xml")),
                 extensions("txt", "md", "markdown", "mdx", "json", "jsonl", "xml", "yaml", "yml", "toml", "ini", "cfg", "conf", "log", "html", "htm", "xhtml",
                            "bash", "bat", "c", "cc", "cjs", "cpp", "cs", "css", "dart", "go", "h", "hpp", "java", "js", "jsx", "kt", "kts", "less", "lua", "mjs", "php", "pl", "pm", "ps1", "py", "pyi", "r", "rb", "rs", "scala", "scss", "sh", "sql", "svelte", "swift", "ts", "tsx", "vue", "zsh")), "document"),
            else_="other")
        attachment = self.category.in_(("image", "audio", "video", "archive"))
        if sqlite:
            # Skip the full precedence rules for ordinary documents. A candidate
            # still needs classification, e.g. a PDF with an image MIME type.
            candidate = or_(extensions(*archives, *audio, *video, *images),
                            mime.startswith("audio/"), mime.startswith("video/"), mime.startswith("image/"))
            attachment = and_(candidate, attachment)
        self.status = case(
            (FileRecord.parse_status.in_(("queued", "running", "processing")), "processing"),
            (FileRecord.parse_status == "indexed", "indexed"), (FileRecord.parse_status == "failed", "failed"),
            (FileRecord.parse_status == "processor_required", "unavailable"),
            (or_(FileRecord.parse_capability == "attachment_only", attachment), "attachment"), else_="pending")
        self._locations = None

    def locations(self):
        if self._locations is not None:
            return self._locations
        parent = aliased(ChatSession)
        # Orphan sessions are roots too. Cyclic lineages have no root and are
        # excluded, matching the existing directory walk's cycle handling.
        tree = select(ChatSession.id.label("id"), ChatSession.id.label("root_id"),
                      ChatSession.project_id, ChatSession.title).where(
            ChatSession.workspace_id == self.workspace,
            ~exists(select(1).select_from(parent).where(parent.workspace_id == self.workspace, parent.id == ChatSession.parent_session_id)),
        ).cte("library_session_tree", recursive=True)
        child = aliased(ChatSession)
        tree = tree.union_all(select(child.id, tree.c.root_id, tree.c.project_id, tree.c.title).join(
            tree, child.parent_session_id == tree.c.id).where(child.workspace_id == self.workspace))
        root = aliased(ChatSession)
        session_locations = select(self.links.c.file_id, tree.c.root_id.label("id"), tree.c.title,
                                   literal("session").label("kind")).join(tree, tree.c.id == self.links.c.session_id).join(
            root, root.id == tree.c.root_id).where(tree.c.project_id.is_(None),
                self.auth.resource_predicate(self.context.workspace, "session", root))
        root_projects = select(self.links.c.file_id, tree.c.project_id.label("project_id")).join(tree, tree.c.id == self.links.c.session_id)
        direct_projects = select(FileReference.file_id, FileReference.target_id.label("project_id")).where(
            FileReference.workspace_id == self.workspace, FileReference.target_type == "project")
        projects = root_projects.union_all(direct_projects).subquery()
        project_locations = select(projects.c.file_id, Project.id, Project.title, literal("project").label("kind")).join(
            Project, Project.id == projects.c.project_id).where(Project.workspace_id == self.workspace,
                self.auth.resource_predicate(self.context.workspace, "project", Project))
        self._locations = session_locations.union_all(project_locations).subquery()
        return self._locations

    def _scope(self, directory=""):
        scope = list(self.file_scope)
        if directory:
            locations = self.locations()
            predicate = locations.c.kind == "session" if directory == "default" else and_(
                locations.c.kind == directory.partition(":")[0], locations.c.id == directory.partition(":")[2])
            scope.append(exists(select(1).select_from(locations).where(locations.c.file_id == FileRecord.id, predicate)).correlate(FileRecord))
        return scope

    def statistics(self, *, origin="all", directory=""):
        scope = self._scope(directory)
        origin_rows = self.db.execute(select(self.origin, func.count(), func.sum(FileRecord.size_bytes))
                                      .where(*scope).group_by(self.origin)).all()
        origin_counts = {key: count for key, count, _ in origin_rows}
        origin_counts["all"] = sum(origin_counts.values())
        total_bytes = sum(size or 0 for _, _, size in origin_rows)
        if origin != "all":
            scope.append(self.origin == origin)
        counts = dict(self.db.execute(select(self.status, func.count()).where(*scope).group_by(self.status)).all())
        counts["all"] = sum(counts.values())
        locations = self.locations()
        dirs = self.db.execute(select(locations.c.id, locations.c.title, locations.c.kind, func.count(func.distinct(locations.c.file_id))).join(
            FileRecord, FileRecord.id == locations.c.file_id).where(*self.file_scope).group_by(locations.c.id, locations.c.title, locations.c.kind)).all()
        return dict(counts=counts, origin_counts=origin_counts, total_bytes=int(total_bytes or 0),
                    directories=[dict(id=f"{kind}:{key}", title=title, kind=kind, count=count)
                                 for key, title, kind, count in dirs])

    def page(self, *, page=1, page_size=20, q="", status="all", origin="all", category="all", sort="recent", directory="", include_stats=True):
        metadata = self.statistics(origin=origin, directory=directory) if include_stats else {}
        scope = self._scope(directory)
        if origin != "all":
            scope.append(self.origin == origin)
        if q.strip():
            scope.append(self.lower(FileRecord.original_name).contains(q.strip().lower(), autoescape=True))
        if status in ("indexed", "failed"):
            scope.append(FileRecord.parse_status == status)
        elif status != "all":
            scope.append(self.status == status)
        if category != "all":
            scope.append(self.category == category)
        total = metadata.get("counts", {}).get(status, 0)
        if not include_stats or q.strip() or category != "all":
            total = self.db.scalar(select(func.count()).select_from(FileRecord).where(*scope)) or 0
        page = max(1, min(page, max(1, (total + page_size - 1) // page_size)))
        order = {"recent": FileRecord.created_at.desc(), "oldest": FileRecord.created_at.asc(),
                 "size-desc": FileRecord.size_bytes.desc(), "size-asc": FileRecord.size_bytes.asc(),
                 "name-asc": self.name_order.asc(), "name-desc": self.name_order.desc()}[sort]
        records = list(self.db.scalars(select(FileRecord).where(*scope).order_by(order, FileRecord.created_at.desc(), FileRecord.id.desc()).offset((page - 1) * page_size).limit(page_size)))
        items = [FileView.model_validate(record) for record in records]
        if items:
            ids = [item.id for item in items]
            rows = self.db.execute(select(self.links.c.file_id, ChatSession.id, ChatSession.title, self.links.c.relation).join(
                ChatSession, ChatSession.id == self.links.c.session_id).where(self.links.c.file_id.in_(ids)).order_by(self.links.c.created_at, ChatSession.id)).all()
            readable = {row[1] for row in rows}
            origins = dict(self.db.execute(select(FileRecord.id, self.origin).where(FileRecord.id.in_(ids), *self.file_scope)).all())
            by_file = {}
            for row in rows:
                by_file.setdefault(row[0], []).append(row)
            for item in items:
                item.origin = origins[item.id]
                candidates = by_file.get(item.id, [])
                def kind(row):
                    return "generated" if row[3] in GENERATED_SOURCES else "conversation" if row[3] in ATTACHMENT_SOURCES else "other"
                matching = [row for row in candidates if kind(row) == item.origin]
                fallback = [row for row in candidates if kind(row) == "conversation"]
                if matching or fallback:
                    selected = (matching or fallback)[0]
                    item.source_session_id, item.source_session_title = selected[1], selected[2]
            attach_directories(self.db, self.context, self.auth, items, rows, readable)
        return dict(items=items, total_count=total, page=page, page_size=page_size, **metadata)
