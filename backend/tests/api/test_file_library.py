import pytest
from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.models import FileRecord, FileTextChunk
from app.services import file_library

ROOT = "/api/v1/files/library"


def test_library_operations_are_registered_once():
    import warnings

    from fastapi import FastAPI

    from app.api.routers.files import router

    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    with warnings.catch_warnings():
        warnings.filterwarnings("error", message="Duplicate Operation ID .*")
        paths = app.openapi()["paths"]
    assert {"get", "post"} <= paths[f"{ROOT}/folders"].keys()
    assert {"get", "post"} <= paths[f"{ROOT}/cleanup"].keys()


@pytest.fixture
def library(client, register_user, auth_headers):
    token, workspace, _, _ = register_user("library")
    return auth_headers(token, workspace), workspace


def upload(client, headers, name="notes.txt", data=b"body"):
    response = client.post("/api/v1/files", headers=headers, files={"file": (name, data, "text/plain")})
    assert response.status_code == 201, response.text
    return response.json()


def folder(client, headers, path):
    response = client.post(f"{ROOT}/folders", headers=headers, json={"path": path})
    assert response.status_code == 201, response.text
    return response.json()


def entry(record, name="整理笔记.txt", path="学习/笔记", **overrides):
    return {"file_id": record["id"], "name": name, "folder_path": path, "reason": "按主题归类",
            "original_name": record["original_name"], "original_folder_id": record.get("folder_id"),
            "original_folder_path": "", "basis": "filename", **overrides}


def test_virtual_folder_lifecycle_preserves_file_bytes_and_identity(client, library):
    headers, workspace = library
    record = upload(client, headers)
    nested = folder(client, headers, "学习/机器学习")
    assert len(client.get(f"{ROOT}/folders", headers=headers).json()) == 2
    assert folder(client, headers, "学习/机器学习")["id"] == nested["id"]
    moved = client.post(f"{ROOT}/move", headers=headers, json={"file_ids": [record["id"]], "folder_id": nested["id"]})
    assert moved.status_code == 200, moved.text
    assert moved.json()[0]["folder_id"] == nested["id"]
    parent = next(item for item in client.get(f"{ROOT}/folders", headers=headers).json() if item["path"] == "学习")
    renamed = client.patch(f"{ROOT}/folders/{parent['id']}", headers=headers, json={"path": "研究"})
    assert renamed.status_code == 200, renamed.text
    assert {item["path"] for item in client.get(f"{ROOT}/folders", headers=headers).json()} == {"研究", "研究/机器学习"}
    assert client.get(f"/api/v1/files/{record['id']}", headers=headers).json()["folder_id"] == nested["id"]
    assert client.delete(f"{ROOT}/folders/{parent['id']}", headers=headers).status_code == 200
    assert not client.get(f"{ROOT}/folders", headers=headers).json()
    result = client.get(f"/api/v1/files/{record['id']}", headers=headers).json()
    assert result["folder_id"] is None
    assert result["sha256"] == record["sha256"] and result["original_name"] == "notes.txt"
    assert client.get(f"/api/v1/files/{record['id']}/content", headers=headers).content == b"body"


@pytest.mark.parametrize("path", ["../secret", "/absolute", "a//b", "a/..", "C:\\test", "a\nfile", "a/" * 9 + "b", "x" * 81])
def test_reject_invalid_folder_paths(client, library, path):
    headers, _ = library
    assert client.post(f"{ROOT}/folders", headers=headers, json={"path": path}).status_code == 422
    assert client.get(f"{ROOT}/folders", headers=headers).json() == []


def test_folder_moves_reject_cycles_and_collisions_atomically(client, library):
    headers, _ = library
    first = folder(client, headers, "a")
    folder(client, headers, "a/b")
    folder(client, headers, "c")
    assert client.patch(f"{ROOT}/folders/{first['id']}", headers=headers, json={"path": "a/b/c"}).status_code == 422
    assert client.patch(f"{ROOT}/folders/{first['id']}", headers=headers, json={"path": "c"}).status_code == 409
    assert {item["path"] for item in client.get(f"{ROOT}/folders", headers=headers).json()} == {"a", "a/b", "c"}


def test_library_is_workspace_scoped_and_batch_moves_are_atomic(client, library, register_user, auth_headers):
    headers, _ = library
    own = upload(client, headers)
    token, workspace, _, _ = register_user("foreign_library")
    foreign = auth_headers(token, workspace)
    private = upload(client, foreign, "private.txt")
    private_folder = folder(client, foreign, "私人资料")
    assert client.get(f"{ROOT}/folders", headers=headers).json() == []
    assert client.post(f"{ROOT}/move", headers=headers, json={"file_ids": [own["id"]], "folder_id": private_folder["id"]}).status_code == 404
    own_folder = folder(client, headers, "本地")
    response = client.post(f"{ROOT}/move", headers=headers, json={"file_ids": [own["id"], private["id"]], "folder_id": own_folder["id"]})
    assert response.status_code == 404, response.text
    assert client.get(f"/api/v1/files/{own['id']}", headers=headers).json()["folder_id"] is None
    assert client.delete(f"{ROOT}/folders/{private_folder['id']}", headers=headers).status_code == 404
    assert client.post(f"{ROOT}/organize-preview", headers=headers, json={"file_ids": [private["id"]]}).status_code == 404
    assert client.post(f"{ROOT}/organize-apply", headers=headers, json={"items": [entry(private)]}).status_code == 404


def test_folder_rename_preserves_existing_parent_casing(client, library):
    headers, _ = library
    folder(client, headers, "Study")
    nested = folder(client, headers, "Study/First")
    response = client.patch(f"{ROOT}/folders/{nested['id']}", headers=headers, json={"path": "study/Second"})
    assert response.status_code == 200, response.text
    assert response.json()["path"] == "Study/Second"


def test_organization_apply_validates_every_row_before_writing(client, library):
    headers, _ = library
    first = upload(client, headers, "first.txt")
    second = upload(client, headers, "second.txt", b"another")
    invalid = client.post(f"{ROOT}/organize-apply", headers=headers, json={"items": [entry(first), entry(second, name="bad.pdf")]})
    assert invalid.status_code == 422, invalid.text
    assert client.get(f"{ROOT}/folders", headers=headers).json() == []
    assert client.get(f"/api/v1/files/{first['id']}", headers=headers).json()["original_name"] == "first.txt"
    duplicate = client.post(f"{ROOT}/organize-apply", headers=headers, json={"items": [entry(first), entry(first)]})
    assert duplicate.status_code == 422, duplicate.text
    result = client.post(f"{ROOT}/organize-apply", headers=headers, json={"items": [entry(first), entry(second, name="第二份.txt")]})
    assert result.status_code == 200, result.text
    assert all(item["folder_id"] for item in result.json())
    assert {item["path"] for item in client.get(f"{ROOT}/folders", headers=headers).json()} == {"学习", "学习/笔记"}
    assert client.get(f"/api/v1/files/{first['id']}/content", headers=headers).content == b"body"


def test_apply_rejects_stale_names_folders_and_name_conflicts(client, library):
    headers, _ = library
    first = upload(client, headers, "one.txt")
    second = upload(client, headers, "two.txt", b"other")
    conflict = client.post(f"{ROOT}/organize-apply", headers=headers, json={"items": [entry(first, "two.txt", "")]})
    assert conflict.status_code == 409, conflict.text
    client.patch(f"/api/v1/files/{first['id']}", headers=headers, json={"name": "changed.txt"})
    stale = client.post(f"{ROOT}/organize-apply", headers=headers, json={"items": [entry(first)]})
    assert stale.status_code == 409, stale.text
    destination = folder(client, headers, "other")
    client.post(f"{ROOT}/move", headers=headers, json={"file_ids": [second["id"]], "folder_id": destination["id"]})
    stale = client.post(f"{ROOT}/organize-apply", headers=headers, json={"items": [entry(second)]})
    assert stale.status_code == 409, stale.text


def test_ai_preview_uses_real_provider_and_bounded_content_without_mutation(client, library, monkeypatch):
    headers, workspace = library
    record = upload(client, headers)
    with SessionLocal() as db:
        db.add(FileTextChunk(workspace_id=workspace, file_id=record["id"], ordinal=0,
                             content="梯度下降的学习笔记" * 1000, content_hash="a" * 64))
        db.commit()
    calls = []

    class Provider:
        available = True
        provider_id = "library-test"
        model_id = "test"
        remote_capability = False
        last_usage = {}

        def generate_json(self, prompt, schema_name, schema):
            calls.append(prompt)
            assert schema_name == "LibraryOrganization" and schema["properties"]["items"]
            return {"items": [{"file_id": record["id"], "name": "梯度下降.txt", "folder_path": "机器学习", "reason": "正文主题是梯度下降"}]}

    monkeypatch.setattr(file_library, "model_provider_for_workspace", lambda *args, **kwargs: Provider())
    response = client.post(f"{ROOT}/organize-preview", headers=headers, json={"file_ids": [record["id"]]})
    assert response.status_code == 200, response.text
    proposal = response.json()["items"][0]
    assert proposal["basis"] == "content" and proposal["original_name"] == "notes.txt"
    assert len(calls[0]) < 4000 and "梯度下降" in calls[0]
    assert client.get(f"{ROOT}/folders", headers=headers).json() == []
    assert client.get(f"/api/v1/files/{record['id']}", headers=headers).json()["original_name"] == "notes.txt"
    applied = client.post(f"{ROOT}/organize-apply", headers=headers, json=response.json())
    assert applied.status_code == 200 and applied.json()[0]["original_name"] == "梯度下降.txt"


@pytest.mark.parametrize("mode", ["unknown_id", "duplicate_id", "invalid_extension", "provider_error", "rename_only", "categorize_only"])
def test_ai_validation_failure_and_action_scopes(client, library, monkeypatch, mode):
    headers, _ = library
    record = upload(client, headers)

    class Provider:
        available = True
        provider_id = "library-test"
        model_id = "test"
        remote_capability = False
        last_usage = {}

        def generate_json(self, *args):
            if mode == "provider_error":
                raise RuntimeError("upstream failure")
            item = {"file_id": "wrong" if mode == "unknown_id" else record["id"], "name": "新名字.pdf" if mode == "invalid_extension" else "新名字.txt", "folder_path": "新目录", "reason": "分类"}
            return {"items": [item, item] if mode == "duplicate_id" else [item]}

    monkeypatch.setattr(file_library, "model_provider_for_workspace", lambda *args, **kwargs: Provider())
    request = {"file_ids": [record["id"]], "rename": mode != "categorize_only", "categorize": mode != "rename_only"}
    response = client.post(f"{ROOT}/organize-preview", headers=headers, json=request)
    if mode in {"rename_only", "categorize_only"}:
        assert response.status_code == 200, response.text
        item = response.json()["items"][0]
        assert item["basis"] == "content"
        assert item["folder_path"] == ("" if mode == "rename_only" else "新目录")
        assert item["name"] == ("notes.txt" if mode == "categorize_only" else "新名字.txt")
    else:
        assert response.status_code == 502, response.text
    with SessionLocal() as db:
        saved = db.scalar(select(FileRecord).where(FileRecord.id == record["id"]))
        assert saved.original_name == "notes.txt" and saved.folder_id is None


def test_ai_rejects_disabled_actions_and_unconfigured_models(client, library, monkeypatch):
    from app.providers.local.model import UnavailableModelProvider

    headers, _ = library
    record = upload(client, headers)
    response = client.post(f"{ROOT}/organize-preview", headers=headers, json={"file_ids": [record["id"]], "rename": False, "categorize": False})
    assert response.status_code == 422
    monkeypatch.setattr(file_library, "model_provider_for_workspace", lambda *args, **kwargs: UnavailableModelProvider("no model"))
    assert client.post(f"{ROOT}/organize-preview", headers=headers, json={"file_ids": [record["id"]]}).status_code == 503


@pytest.mark.parametrize("filename,expected", [("unindexed.txt", "content"), ("archive.zip", "filename")])
def test_ai_reads_bounded_unindexed_text_and_labels_unsupported_files(client, library, monkeypatch, filename, expected):
    headers, _ = library
    record = upload(client, headers, filename, ("这是没有索引的学习资料。" * 4000).encode())

    class Provider:
        available = True
        provider_id = "library-test"
        model_id = "test"
        remote_capability = False
        last_usage = {}

        def generate_json(self, prompt, *args):
            assert len(prompt) < 4000
            assert ("这是没有索引的学习资料" in prompt) == (expected == "content")
            return {"items": [{"file_id": record["id"], "name": filename, "folder_path": "资料", "reason": "分类"}]}

    monkeypatch.setattr(file_library, "model_provider_for_workspace", lambda *args, **kwargs: Provider())
    response = client.post(f"{ROOT}/organize-preview", headers=headers, json={"file_ids": [record["id"]]})
    assert response.status_code == 200, response.text
    assert response.json()["items"][0]["basis"] == expected
    assert client.get(f"/api/v1/files/{record['id']}", headers=headers).json()["parse_status"] == "not_requested"


def test_file_library_additive_migration_is_idempotent():
    from sqlalchemy import create_engine, inspect
    from app.core.migrations.file_library import apply_file_library

    engine = create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE files (id VARCHAR(36) PRIMARY KEY)")
        apply_file_library(connection)
        apply_file_library(connection)
        assert "folder_id" in {item["name"] for item in inspect(connection).get_columns("files")}
        assert "file_library_folders" in inspect(connection).get_table_names()
        assert "ix_files_folder_id" in {item["name"] for item in inspect(connection).get_indexes("files")}
    engine.dispose()


def test_library_cleanup_rechecks_and_preserves_publications(client, library):
    from datetime import timedelta
    from app.core.config import get_settings
    from app.domain.models import ChatSession, ContentBlob, Project, SessionWorkspaceEntry, Workspace, utc_now
    from app.services.session_workspace import SessionWorkspaceService

    headers, workspace = library
    settings = get_settings()
    with SessionLocal() as db:
        actor = db.get(Workspace, workspace).owner_user_id
        service = SessionWorkspaceService(db, workspace, actor, settings)
        project = Project(workspace_id=workspace, title='Video')
        db.add(project)
        db.flush()
        chats = [ChatSession(workspace_id=workspace, title=f'Chat {i}', project_id=project.id if i < 2 else None) for i in range(3)]
        db.add_all(chats)
        db.flush()
        for i, chat in enumerate(chats):
            service.publish_path(chat_session_id=chat.id, path=f'report{i}.txt', data=b'report')
        service.put_bytes(chat_session_id=chats[0].id, path='script.py', data=b'print(1)')
        service.put_bytes(chat_session_id=chats[0].id, path='shared.py', data=b'report')
        service.put_bytes(chat_session_id=chats[0].id, path='frame.png', data=b'frame')
        db.commit()
        session_id = chats[0].id
    assert client.get(f'{ROOT}/cleanup', headers=headers).json() == []
    with SessionLocal() as db:
        for model in (SessionWorkspaceEntry, ContentBlob):
            db.query(model).filter_by(workspace_id=workspace).update({'updated_at': utc_now() - timedelta(days=8)})
        db.commit()
    files = client.get('/api/v1/files', headers=headers).json()
    assert len(files) == 1
    assert {item['title'] for item in files[0]['directories']} == {'Chat 2', 'Video'}
    scan = client.get(f'{ROOT}/cleanup', headers=headers).json()
    assert {item['name'] for item in scan} == {'script.py', 'frame.png'}
    with SessionLocal() as db:
        service = SessionWorkspaceService(db, workspace, actor, settings)
        service.publish_path(chat_session_id=session_id, path='saved.png', data=b'frame')
    assert client.post(f'{ROOT}/cleanup', headers=headers, json={'ids': [item['id'] for item in scan]}).status_code == 409
    scan = client.get(f'{ROOT}/cleanup', headers=headers).json()
    assert [item['name'] for item in scan] == ['script.py']
    result = client.post(f'{ROOT}/cleanup', headers=headers, json={'ids': [scan[0]['id']]})
    assert result.json()['released_bytes'] == 8
    assert client.get(f'{ROOT}/cleanup', headers=headers).json() == []
    with SessionLocal() as db:
        service = SessionWorkspaceService(db, workspace, actor, settings)
        assert service.materialize_bytes(session_id, 'outputs/saved.png') == b'frame'


def test_same_upload_reuses_physical_file(client, library):
    from app.core.config import get_settings

    headers, workspace = library
    first = upload(client, headers, 'repeat.txt', b'same data')
    again = upload(client, headers, 'repeat.txt', b'same data')
    assert first['id'] == again['id']
    assert len(list((get_settings().storage_root / workspace).glob('*repeat.txt'))) == 1


def test_restore_original_is_content_checked_and_scoped_to_workspace(client, library, register_user, auth_headers):
    from app.core.config import get_settings

    headers, workspace = library
    record = upload(client, headers, 'recover.txt', b'exact original')
    before = client.get(f'{ROOT}/cleanup?details=true', headers=headers).json()
    path, = (get_settings().storage_root / workspace).glob('*recover.txt')
    path.unlink()
    report = client.get(f'{ROOT}/cleanup?details=true', headers=headers).json()
    missing, = report['missing']
    assert not missing['recoverable'] and not report['items']
    assert report['managed_bytes'] == before['managed_bytes'] - len(b'exact original')
    url = f"{ROOT}/restore/{missing['id']}"
    token, other, _, _ = register_user('restore_other')
    original = {'file': ('renamed.txt', b'exact original')}
    assert client.post(url, headers=auth_headers(token, other), files=original).status_code == 409
    assert client.post(url, headers=headers, files={'file': ('recover.txt', b'wrong original')}).status_code == 422
    assert not path.exists()
    assert client.post(url, headers=headers, files=original).json() == {'status': 'restored'}
    assert client.get(f'{ROOT}/cleanup?details=true', headers=headers).json() == before
    assert client.get(f"/api/v1/files/{record['id']}/content", headers=headers).content == b'exact original'
    assert client.post(url, headers=headers, files=original).status_code == 409
