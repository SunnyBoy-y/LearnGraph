from __future__ import annotations

import asyncio
import hashlib
import threading
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.security import Principal
from app.domain.models import ActionItem, ChatSession, FileRecord, FileReference, Goal, Graph, GraphNode, Message, Project, ResourceACL, Roadmap, Workspace
from app.providers.local.storage import LocalObjectStorageProvider
from app.providers.minio_storage import MinioObjectStorageProvider
from app.repositories.scoped import ScopedRepository
from app.services.authorization import AuthorizationService
from app.services.chat import ChatService
from app.services.file_browser import FileBrowser
from app.services.files import FileService


@pytest.fixture
def env():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        workspace = Workspace(id="w", tenant_id="t", owner_user_id="owner", name="Test")
        principal = Principal(user_id="owner", username="owner", tenant_id="t", session_id="auth")
        context = SimpleNamespace(workspace_id="w", workspace=workspace, principal=principal)
        yield db, context
    engine.dispose()


def files(db, count, *, prefix="file", workspace="w"):
    db.add_all([FileRecord(id=f"{prefix}-{i:05d}", workspace_id=workspace, original_name=f"{prefix}-{i}.txt",
        object_key=f"{workspace}/{prefix}/{i}", size_bytes=i + 1, sha256=f"{i:064x}",
        parse_capability="built_in") for i in range(count)])
    db.commit()
    db.expunge_all()


def test_message_pages_load_only_the_requested_window_including_old_branch_anchors(env):
    db, _ = env
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    db.add(ChatSession(id="root", workspace_id="w", title="Root"))
    db.add_all([Message(id=f"m-{i:05d}", workspace_id="w", session_id="root", role="assistant",
        content="body" * 2048, parts=[{"type": "text", "content": "x" * 8192}], created_at=start + timedelta(seconds=i)) for i in range(1200)])
    db.add(ChatSession(id="branch", workspace_id="w", title="Branch", parent_session_id="root", source_message_id="m-00100"))
    db.add(Message(id="child", workspace_id="w", session_id="branch", role="user", content="local"))
    db.commit()
    db.expunge_all()
    chat = ChatService.__new__(ChatService)
    chat.db, chat.workspace_id = db, "w"
    chat.messages = ScopedRepository(db, Message, "w")
    loaded = []
    event.listen(db, "loaded_as_persistent", lambda session, obj: loaded.append(obj.id) if isinstance(obj, Message) else None)
    latest = chat.list_messages_page("root", limit=20)
    assert len(loaded) == 21
    assert latest["total_count"] == 1200 and len(latest["items"]) == 20
    db.expunge_all(); loaded.clear()
    older = chat.list_messages_page("root", limit=20, before_id="m-00100")
    assert len(loaded) == 21
    assert older["items"][0]["id"] == "m-00080"
    db.expunge_all(); loaded.clear()
    branch = chat.list_messages_page("branch", limit=20)
    assert len(loaded) <= 22
    assert branch["total_count"] == 102
    assert branch["items"][-1]["id"] == "child"
    assert branch["items"][-2]["id"] == "m-00100"


def test_file_browser_bounds_orm_rows_and_filters_before_paging(env):
    db, context = env
    files(db, 1000)
    loaded = []
    event.listen(db, "loaded_as_persistent", lambda session, obj: loaded.append(obj.id) if isinstance(obj, FileRecord) else None)
    result = FileBrowser(db, context).page(page=3, page_size=20, sort="size-asc")
    assert len(loaded) == len(result["items"]) == 20
    assert result["items"][0].size_bytes == 41
    assert result["total_count"] == 1000 and result["counts"]["all"] == 1000
    assert result["origin_counts"]["learning"] == 1000
    assert result["total_bytes"] == 500500
    result = FileBrowser(db, context).page(q="file-999", page_size=20)
    assert [item.original_name for item in result["items"]] == ["file-999.txt"]
    assert result["total_count"] == 1


def test_storage_summary_is_one_aggregate_query(env):
    from app.api.routers.files import file_storage_summary
    db, context = env
    files(db, 1000)
    statements = []
    def capture(*args): statements.append(args[2])
    event.listen(db.bind, "before_cursor_execute", capture)
    try:
        result = file_storage_summary(db, context, None)
    finally:
        event.remove(db.bind, "before_cursor_execute", capture)
    assert result.file_count == 1000 and result.total_bytes == 500500
    assert len(statements) == 1


def test_numbered_upload_names_use_a_constant_number_of_queries(env):
    db, _ = env
    files(db, 500, prefix="report")
    records = list(db.scalars(select(FileRecord)))
    for i, record in enumerate(records): record.original_name = "report.txt" if i == 0 else f"report ({i}).txt"
    db.commit()
    statements = []
    def capture(*args): statements.append(args[2])
    event.listen(db.bind, "before_cursor_execute", capture)
    try:
        assert FileService._unique_original_name(db, "w", "report.txt", "f" * 64) == "report (500).txt"
    finally:
        event.remove(db.bind, "before_cursor_execute", capture)
    assert len(statements) <= 3


@pytest.mark.parametrize("owner", [True, False])
def test_sql_resource_acl_matches_existing_authorization(env, owner, monkeypatch):
    db, context = env
    files(db, 6)
    principal = context.principal if owner else Principal(user_id="reader", username="reader", tenant_id="t", session_id="auth")
    auth = AuthorizationService(db, principal)
    monkeypatch.setattr(auth, "workspace_permissions", lambda workspace: frozenset({"workspace.read"}))
    for index, grantee, permissions in [(1, "reader", ["read"]), (2, "other", ["read"]), (3, "reader", ["write"])]:
        db.add(ResourceACL(workspace_id="w", tenant_id="t", resource_type="file", resource_id=f"file-{index:05d}",
            grantee_type="user", grantee_id=grantee, permissions=permissions, granted_by="owner"))
    db.commit()
    records = list(db.scalars(select(FileRecord)))
    expected = {record.id for record in records if auth.can_access_resource(context.workspace, "file", record.id, "read")}
    actual = set(db.scalars(select(FileRecord.id).where(FileRecord.workspace_id == "w", auth.resource_predicate(context.workspace, "file", FileRecord))))
    assert actual == expected


def test_local_storage_writes_yield_and_keep_bytes(tmp_path, monkeypatch):
    main_thread = threading.get_ident()
    from pathlib import Path
    original = Path.open
    threads = []
    class SlowOutput:
        def __init__(self, inner): self.inner = inner
        def write(self, data):
            threads.append(threading.get_ident()); time.sleep(.01); return self.inner.write(data)
        def close(self): self.inner.close()
    def open_file(path, mode="r", *args, **kwargs):
        handle = original(path, mode, *args, **kwargs)
        return SlowOutput(handle) if mode == "xb" else handle
    monkeypatch.setattr(Path, "open", open_file)
    provider = LocalObjectStorageProvider(tmp_path)
    async def exercise():
        async def chunks():
            for _ in range(4): yield b"payload"
        return await provider.store("w", "test.txt", chunks(), 100)
    result = asyncio.run(exercise())
    assert threads and all(thread != main_thread for thread in threads)
    assert provider.read_bytes(result.object_key) == b"payload" * 4
    assert result.sha256 == hashlib.sha256(b"payload" * 4).hexdigest()


def test_minio_publish_runs_outside_the_event_loop():
    main_thread = threading.get_ident()
    threads, payloads = [], []
    def put(bucket, key, payload, size, **kwargs):
        threads.append(threading.get_ident()); payloads.append(payload.read()); time.sleep(.01)
    provider = MinioObjectStorageProvider.__new__(MinioObjectStorageProvider)
    provider.bucket, provider.client = "test", SimpleNamespace(put_object=put)
    async def exercise():
        async def chunks(): yield b"payload"
        return await provider.store("w", "test.txt", chunks(), 100)
    assert asyncio.run(exercise()).size_bytes == 7
    assert threads[0] != main_thread and payloads == [b"payload"]


def test_chunk_completion_keeps_loop_responsive_and_finalizes_in_worker(tmp_path):
    service = FileService.__new__(FileService)
    parts = tmp_path / "parts"; parts.mkdir()
    for i in range(4): (parts / f"part-{i:06d}.bin").write_bytes(b"x" * 1024 * 1024)
    service._read_chunk_meta = lambda upload_id: (parts, dict(total_chunks=4, total_size=4 * 1024 * 1024, filename="test.bin"))
    service.storage = LocalObjectStorageProvider(tmp_path / "storage")
    service.settings = SimpleNamespace(max_upload_bytes=10 * 1024 * 1024)
    service.workspace_id = "w"
    main_thread = threading.get_ident()
    def finalize(**kwargs):
        assert threading.get_ident() != main_thread
        return kwargs["stored"]
    service._finalize_stored_upload = finalize
    async def exercise():
        ticks, done = 0, False
        async def heartbeat():
            nonlocal ticks
            while not done:
                ticks += 1
                await asyncio.sleep(.001)
        task = asyncio.create_task(heartbeat())
        try:
            result = await service.complete_chunk_upload("test")
            assert result.size_bytes == 4 * 1024 * 1024
            assert ticks > 0
        finally:
            done = True
            await task
    asyncio.run(exercise())
    assert not parts.exists()


def test_action_sql_checks_all_parent_bindings_before_limit(env, monkeypatch):
    from app.services.dashboard import DashboardService
    db, context = env
    db.add_all([Goal(id=key, workspace_id="w", title=key, raw_prompt="test") for key in ("open", "private")])
    db.add_all([Graph(id="graph-" + key, workspace_id="w", title=key, goal_id=key) for key in ("open", "private")])
    db.add(GraphNode(id="node", workspace_id="w", graph_id="graph-private", label="private"))
    db.add(Project(id="project", workspace_id="w", title="Project"))
    db.add(Roadmap(id="roadmap", workspace_id="w", goal_id="private", title="Roadmap", status="published"))
    db.add(ResourceACL(workspace_id="w", tenant_id="t", resource_type="goal", resource_id="private",
                       grantee_type="user", grantee_id="other", permissions=["read"], granted_by="owner"))
    bindings = [{"goal_id": "private"}, {"graph_id": "graph-private"}, {"node_id": "node"}, {"roadmap_id": "roadmap"},
                {"project_id": "missing"}, {"node_id": "missing"}, {"graph_id": "missing"}, {"roadmap_id": "missing"}]
    db.add_all([ActionItem(id=f"blocked-{i}", workspace_id="w", title="Blocked", priority=100, **values) for i, values in enumerate(bindings)])
    db.add_all([ActionItem(id=f"allowed-{i:02d}", workspace_id="w", title="Allowed", goal_id="open", priority=1) for i in range(20)])
    db.commit()
    reader = Principal(user_id="reader", username="reader", tenant_id="t", session_id="auth")
    dashboard = DashboardService(db, context.workspace, reader)
    monkeypatch.setattr(dashboard.authz, "workspace_permissions", lambda workspace: frozenset({"workspace.read"}))
    expected = {action.id for action in db.scalars(select(ActionItem)) if dashboard.authz.can_access_action_record(context.workspace, action, "read")}
    actual = set(db.scalars(select(ActionItem.id).where(dashboard.authz.action_predicate(context.workspace))))
    assert actual == expected == {f"allowed-{i:02d}" for i in range(20)}
    db.expunge_all()
    loaded = []
    event.listen(db, "loaded_as_persistent", lambda session, obj: loaded.append(obj.id) if isinstance(obj, ActionItem) else None)
    assert len(dashboard._next_actions()) == len(loaded) == 8


def test_library_directories_and_origin_match_legacy_for_shared_files(env):
    db, context = env
    files(db, 2)
    db.add(Project(id="project", workspace_id="w", title="Project"))
    db.add_all([ChatSession(id="root", workspace_id="w", title="Root"),
                ChatSession(id="child", workspace_id="w", title="Child", parent_session_id="root"),
                ChatSession(id="project-root", workspace_id="w", title="Project root", project_id="project")])
    db.add_all([Message(id="msg", workspace_id="w", session_id="child", role="user"),
                Message(id="generated", workspace_id="w", session_id="project-root", role="assistant")])
    db.add_all([FileReference(workspace_id="w", file_id="file-00000", target_type="message", target_id="msg", relation="attachment"),
                FileReference(workspace_id="w", file_id="file-00001", target_type="message", target_id="generated", relation="generated_image")])
    db.commit()
    result = FileBrowser(db, context).page(sort="size-asc")
    assert result["items"][0].origin == "conversation"
    assert result["items"][0].directories[0].id == "session:root"
    assert result["items"][1].origin == "generated"
    assert result["items"][1].directories[0].id == "project:project"
    assert FileBrowser(db, context).page(directory="session:root")["total_count"] == 1
    assert FileBrowser(db, context).page(directory="project:project")["total_count"] == 1
    assert FileBrowser(db, context).page(origin="generated")["items"][0].id == "file-00001"


def test_sql_acl_preserves_organization_role_and_revoked_grants(env, monkeypatch):
    db, context = env
    files(db, 6)
    context.workspace.organization_id = "org"
    reader = Principal(user_id="reader", username="reader", tenant_id="t", session_id="auth")
    auth = AuthorizationService(db, reader)
    monkeypatch.setattr(auth, "workspace_permissions", lambda workspace: frozenset({"workspace.read"}))
    monkeypatch.setattr(auth, "_active_membership", lambda org: SimpleNamespace(role_id="role"))
    for index, kind, grantee, permissions, revoked in [
        (0, "user", "other", ["read"], False), (1, "organization", "org", ["read"], False),
        (2, "role", "role", ["read"], False), (3, "role", "role", ["write"], False),
        (4, "user", "other", ["read"], True),
    ]:
        db.add(ResourceACL(workspace_id="w", tenant_id="t", resource_type="file", resource_id=f"file-{index:05d}",
            grantee_type=kind, grantee_id=grantee, permissions=permissions, granted_by="owner",
            revoked_at=datetime.now(timezone.utc) if revoked else None))
    db.commit()
    expected = {record.id for record in db.scalars(select(FileRecord)) if auth.can_access_resource(context.workspace, "file", record.id, "read")}
    actual = set(db.scalars(select(FileRecord.id).where(auth.resource_predicate(context.workspace, "file", FileRecord))))
    assert actual == expected == {f"file-{i:05d}" for i in (1, 2, 4, 5)}


def test_file_browser_natural_name_order_and_unicode_search(env):
    db, context = env
    files(db, 3)
    for i, name in enumerate(["Report-10.txt", "report-2.txt", "ÉTUDE.txt"]):
        db.get(FileRecord, f"file-{i:05d}").original_name = name
    db.commit()
    result = FileBrowser(db, context).page(sort="name-asc", q="report")
    assert [item.original_name for item in result["items"]] == ["report-2.txt", "Report-10.txt"]
    assert FileBrowser(db, context).page(q="étude")["total_count"] == 1
