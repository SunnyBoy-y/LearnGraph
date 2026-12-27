from datetime import timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.database import Base
from app.core.errors import AppError
from app.domain.models import ChatSession, SessionWorkspaceEntry, utc_now
from app.services.sandbox import SandboxAgentWorkspaceService
from app.services.sandbox_checkpoints import SandboxCheckpointService
from app.services.session_file_content import session_file_object
from app.services.session_file_scope import resolve_session_file_scope
from app.services.session_files import collect_session_files, has_session_file
from app.services.session_workspace import SessionWorkspaceService


@pytest.fixture
def shared(tmp_path):
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    settings = get_settings().model_copy(update={
        "storage_root": tmp_path / "storage",
        "sandbox_workspace_root": str(tmp_path / "sandbox"),
    })
    with Session(engine, expire_on_commit=False) as db:
        db.add_all([
            ChatSession(id="a", workspace_id="ws", title="A", project_id="project"),
            ChatSession(id="b", workspace_id="ws", title="B", project_id="project"),
            ChatSession(id="child", workspace_id="ws", title="Child", parent_session_id="a"),
            ChatSession(id="nested", workspace_id="ws", title="Nested", parent_session_id="child"),
            ChatSession(id="other", workspace_id="ws", title="Other", project_id="other-project"),
            ChatSession(id="root", workspace_id="ws", title="Standalone"),
            ChatSession(id="side", workspace_id="ws", title="Side", parent_session_id="root"),
            ChatSession(id="foreign", workspace_id="foreign-ws", title="Foreign", project_id="project"),
            ChatSession(id="foreign-link", workspace_id="foreign-ws", title="Foreign link", parent_session_id="a"),
        ])
        db.commit()
        yield db, SessionWorkspaceService(db, "ws", "actor", settings), settings
    engine.dispose()


def test_project_and_nested_children_share_reads_writes_and_deletes(shared):
    db, files, _ = shared
    files.put_bytes(chat_session_id="a", path="work/shared.txt", data=b"first")
    for session_id in ("a", "b", "child", "nested"):
        assert files.materialize_bytes(session_id, "work/shared.txt") == b"first"
        assert [e.path for e in files.list_entries(session_id)] == ["work/shared.txt"]
    files.put_bytes(chat_session_id="nested", path="work/shared.txt", data=b"edited")
    assert files.materialize_bytes("b", "work/shared.txt") == b"edited"
    assert len(db.scalars(select(SessionWorkspaceEntry)).all()) == 1
    for session_id in ("other", "root"):
        assert files.list_entries(session_id) == []
        with pytest.raises(AppError):
            files.materialize_bytes(session_id, "work/shared.txt")
    files.delete_entry("child", "work/shared.txt")
    assert files.list_entries("a") == []
    assert files.list_entries("b") == []


def test_nonproject_children_inherit_but_unrelated_sessions_do_not(shared):
    _, files, _ = shared
    files.put_bytes(chat_session_id="side", path="work/family.txt", data=b"family")
    assert files.materialize_bytes("root", "work/family.txt") == b"family"
    assert files.list_entries("a") == []


def test_parent_directory_wins_over_stale_child_project_metadata(shared):
    db, files, _ = shared
    db.get(ChatSession, "child").project_id = "other-project"
    db.commit()
    files.put_bytes(chat_session_id="a", path="work/shared.txt", data=b"shared")
    assert files.materialize_bytes("child", "work/shared.txt") == b"shared"
    assert files.list_entries("other") == []
    assert set(resolve_session_file_scope(db, "ws", "other").session_ids) == {"other"}


def test_scope_does_not_follow_cross_workspace_links_or_cycles(shared):
    db, _, _ = shared
    scope = resolve_session_file_scope(db, "ws", "nested")
    assert scope.key == "project:project"
    assert set(scope.session_ids) == {"a", "b", "child", "nested"}
    assert resolve_session_file_scope(db, "foreign-ws", "foreign-link").session_ids == ("foreign-link",)
    db.get(ChatSession, "a").parent_session_id = "nested"
    db.commit()
    with pytest.raises(AppError, match="cycle"):
        resolve_session_file_scope(db, "ws", "a")


def test_file_listing_membership_and_preview_use_shared_directory(shared):
    db, files, settings = shared
    output = files.put_bytes(chat_session_id="a", path="outputs/result.txt", data=b"result")
    for session_id in ("b", "nested"):
        assert collect_session_files(db, workspace_id="ws", session_id=session_id)[0]["file_id"] == output["file_id"]
        assert has_session_file(db, workspace_id="ws", session_id=session_id, file_id=output["file_id"])
        context = SimpleNamespace(workspace_id="ws", principal=SimpleNamespace(user_id="actor"))
        item = session_file_object(db, context, settings, session_id, path="outputs/result.txt")
        assert b"".join(item.chunks(0, item.size)) == b"result"
    assert not has_session_file(db, workspace_id="ws", session_id="other", file_id=output["file_id"])
    assert collect_session_files(db, workspace_id="foreign-ws", session_id="foreign") == []


def test_file_owner_boundary_is_preserved(shared):
    db, files, settings = shared
    files.put_bytes(chat_session_id="a", path="work/private.txt", data=b"private")
    other_user = SessionWorkspaceService(db, "ws", "other-actor", settings)
    assert other_user.list_entries("b") == []
    with pytest.raises(AppError):
        other_user.get_entry("child", "work/private.txt")


def test_legacy_duplicate_paths_use_latest_and_do_not_reappear_after_delete(shared):
    db, files, _ = shared
    older = files.put_bytes(chat_session_id="a", path="work/same.txt", data=b"older")
    newer = files.put_bytes(chat_session_id="a", path="work/new.txt", data=b"newer")
    entry = db.get(SessionWorkspaceEntry, newer["id"])
    entry.chat_session_id = "b"
    entry.path = "work/same.txt"
    entry.updated_at = utc_now() + timedelta(seconds=1)
    db.commit()
    assert files.get_entry("nested", "work/same.txt").id == newer["id"]
    assert files.get_entry("nested", "work/same.txt").id != older["id"]
    assert len(files.list_entries("b")) == 1
    assert len(collect_session_files(db, workspace_id="ws", session_id="b")) == 1
    files.delete_entry("child", "work/same.txt")
    assert files.list_entries("a") == []


def test_checkpoints_capture_shared_preimage(shared):
    db, files, settings = shared
    output = files.put_bytes(chat_session_id="a", path="work/shared.txt", data=b"before")
    checkpoints = SandboxCheckpointService(db, "ws", "actor", settings)
    assert checkpoints.capture_before_state("nested", "work/shared.txt") == (
        True, output["blob_sha256"], len(b"before"),
    )


def test_runtime_directory_keys_and_reuse_follow_shared_scope(shared):
    db, _, settings = shared
    sandbox = SandboxAgentWorkspaceService(db, "ws", "actor", settings)
    prefix = sandbox._container_prefix("a")
    assert all(sandbox._container_prefix(s) == prefix for s in ("b", "child", "nested"))
    assert sandbox._container_prefix("other") != prefix
    assert sandbox._container_prefix("root") == sandbox._container_prefix("side")
    runtime = sandbox._resolve_session(None, "a")
    runtime.status = "ready"
    db.commit()
    assert sandbox._resolve_session(None, "nested").id == runtime.id
    assert sandbox._resolve_session(runtime.id, "b").id == runtime.id
    assert sandbox._normalize_agent_session_id(runtime.id, "child") == runtime.id
    with pytest.raises(AppError) as error:
        sandbox._resolve_session(runtime.id, "other")
    assert error.value.code == "sandbox_session_scope_mismatch"


def test_shared_work_files_restore_without_overwriting_live_changes(shared):
    db, files, settings = shared
    files.put_bytes(chat_session_id="a", path="work/missing.txt", data=b"restore me")
    files.put_bytes(chat_session_id="b", path="work/live.txt", data=b"old")
    sandbox = SandboxAgentWorkspaceService(db, "ws", "actor", settings)
    prefix = sandbox._container_prefix("nested")
    runtime_files = {f"{prefix}/work/live.txt": b"changed by a command"}
    restored = []

    def write_work_file(_handle, path, data):
        restored.append(path)
        runtime_files[path] = data

    backend = SimpleNamespace(
        list_files=lambda *_: [
            SimpleNamespace(path=path, size_bytes=len(data))
            for path, data in runtime_files.items()
        ],
        write=lambda _handle, path, data: runtime_files.__setitem__(path, data),
        write_agent_file=write_work_file,
    )
    sandbox._sync_chat_workspace_inputs(backend, None, "nested", pooled=True)
    assert runtime_files[f"{prefix}/work/missing.txt"] == b"restore me"
    assert runtime_files[f"{prefix}/work/live.txt"] == b"changed by a command"
    assert restored == [f"{prefix}/work/missing.txt"]
