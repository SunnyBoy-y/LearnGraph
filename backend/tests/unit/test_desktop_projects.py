import hashlib
import os
import sys
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace as NS

import pytest
from sqlalchemy import create_engine, inspect, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.core.migrations import _project_local_directories
from app.core.security import Principal
from app.domain.models import AuthSession, Base, ChatSession, FileRecord, Project, Workspace, utc_now
from app.domain.schemas.workflow import ProjectCreate, ProjectUpdate
from app.services import desktop_projects as native, desktop_shell
from app.services.session_file_content import session_file_object
from app.services.session_files import collect_session_files
from app.services.session_workspace import SessionWorkspaceService
from app.services.workflow import WorkflowService

pytestmark = pytest.mark.skipif(os.name != 'nt' and sys.platform != 'darwin', reason='Native desktop host (Windows or macOS)')


@pytest.fixture
def desktop(tmp_path, monkeypatch):
    engine = create_engine('sqlite:///:memory:')
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection)
    settings = Settings(_env_file=None, deployment_profile='personal_desktop', storage_root=tmp_path / 'storage')
    principal = Principal('bootstrap-admin', 'owner', 'tenant', 'desktop-login')
    monkeypatch.setattr(desktop_shell, '_login', ('desktop-login', tmp_path / 'terminal-workspace'))
    monkeypatch.setattr(desktop_shell, 'is_native_host', lambda settings: (
        settings.deployment_profile == 'personal_desktop' and desktop_shell._login is not None
    ))
    monkeypatch.setattr(native, 'require_owner', lambda *_: tmp_path / 'projects')
    with Session(engine, expire_on_commit=False) as db:
        workspace = Workspace(id='admin-workspace', name='Desktop', owner_user_id=principal.user_id)
        db.add(workspace)
        db.add(AuthSession(id='desktop-login', tenant_id='tenant', user_id=principal.user_id,
            token_hash='desktop-project-test', expires_at=utc_now() + timedelta(days=1)))
        db.commit()
        yield db, WorkflowService(db, workspace, principal, settings), settings, tmp_path
    engine.dispose()


@pytest.mark.parametrize('platform,profile,registered,expected', [
    ('windows', 'personal_desktop', True, True),
    ('macos', 'personal_desktop', True, True),
    ('linux', 'personal_desktop', True, False),
    ('windows', 'self_hosted_team', True, False),
    ('windows', 'personal_desktop', False, False),
])
def test_native_host_requires_registered_desktop(monkeypatch, tmp_path, platform, profile, registered, expected):
    monkeypatch.setattr(desktop_shell.desktop_platform, 'runtime', lambda: platform if platform in {'windows', 'macos'} else None)
    monkeypatch.setattr(desktop_shell, '_login', ('desktop-login', tmp_path) if registered else None)
    assert native.native_enabled(NS(deployment_profile=profile)) is expected


def test_default_creation_is_physical_persistent_and_collision_safe(desktop):
    db, service, settings, tmp = desktop
    first = service.create_project(ProjectCreate(title='Study'))
    second = service.create_project(ProjectCreate(title='Study'))
    assert Path(first.local_path) == tmp / 'projects' / 'Study'
    assert Path(first.local_path).is_dir()
    assert Path(second.local_path).is_dir() and second.local_path != first.local_path
    first_id, path = first.id, first.local_path
    db.expire_all()
    assert db.get(Project, first_id).local_path == path
    service.update_project(first_id, ProjectUpdate(title='Renamed'))
    assert native.project_root(first, settings) == Path(path)
    assert not (tmp / 'projects' / 'Renamed').exists()


def test_existing_directory_is_not_replaced_and_cannot_be_bound_twice(desktop):
    db, service, _, tmp = desktop
    folder = tmp / 'existing'
    folder.mkdir()
    (folder / 'keep.txt').write_bytes(b'user file')
    project = service.create_project(ProjectCreate(title='Existing', local_path=str(folder)))
    assert project.local_path == str(folder.resolve())
    assert (folder / 'keep.txt').read_bytes() == b'user file'
    with pytest.raises(AppError, match='already belongs'):
        service.create_project(ProjectCreate(title='Duplicate', local_path=str(folder)))
    db.rollback()
    assert len(db.scalars(select(Project)).all()) == 1


@pytest.mark.parametrize('title', ['CON', 'a' * 79 + '.extra', 'folder:*?'])
def test_generated_folders_use_valid_windows_names(desktop, title):
    _, service, _, _ = desktop
    project = service.create_project(ProjectCreate(title=title))
    root = Path(project.local_path)
    assert root.is_dir()
    assert not root.name.endswith((' ', '.'))
    assert root.name != 'CON'


@pytest.mark.parametrize('kind', ['relative', 'file', 'missing-parent'])
def test_invalid_folder_does_not_create_a_project(desktop, kind):
    db, service, _, tmp = desktop
    path = {'relative': 'relative/path', 'file': str(tmp / 'file'), 'missing-parent': str(tmp / 'missing' / 'leaf')}[kind]
    (tmp / 'file').write_bytes(b'unchanged')
    with pytest.raises(AppError):
        service.create_project(ProjectCreate(title='Invalid', local_path=path))
    db.rollback()
    assert db.scalars(select(Project)).all() == []
    assert not (tmp / 'missing').exists()


def test_web_never_creates_local_directories(desktop):
    db, service, settings, tmp = desktop
    service.settings = settings.model_copy(update={'deployment_profile': 'self_hosted_team'})
    project = service.create_project(ProjectCreate(title='Web'))
    assert project.local_path is None
    assert not (tmp / 'projects').exists()
    with pytest.raises(AppError) as error:
        service.create_project(ProjectCreate(title='No host access', local_path=str(tmp / 'unsafe')))
    db.rollback()
    assert error.value.code == 'local_project_desktop_only'
    assert not (tmp / 'unsafe').exists()


def test_missing_project_folder_fails_without_recreating_it(desktop):
    _, service, settings, _ = desktop
    project = service.create_project(ProjectCreate(title='Moved'))
    path = Path(project.local_path)
    path.rename(path.with_name('moved-by-owner'))
    with pytest.raises(AppError) as error:
        native.project_root(project, settings)
    assert error.value.code == 'project_directory_missing'
    assert not path.exists()


def test_archive_and_delete_keep_the_physical_directory(desktop):
    db, service, _, _ = desktop
    project = service.create_project(ProjectCreate(title='Keep files'))
    root = Path(project.local_path)
    (root / 'keep.txt').write_bytes(b'owner data')
    service.archive_project(project.id, True)
    assert root.is_dir()
    service.delete_project(project.id, project.title)
    assert db.get(Project, project.id) is None
    assert (root / 'keep.txt').read_bytes() == b'owner data'


@pytest.mark.parametrize('move_during_approval', [False, True])
def test_native_diagnostic_uses_the_current_projects_folder(desktop, monkeypatch, move_during_approval):
    db, service, settings, tmp = desktop
    project = service.create_project(ProjectCreate(title='Shell'))
    seed_family(db, project)
    monkeypatch.setattr(desktop_shell, '_login', ('desktop-login', tmp / 'terminal-workspace'))
    monkeypatch.setattr(desktop_shell, 'enabled', lambda _: True)
    def approve(*_):
        if move_during_approval:
            root = Path(project.local_path)
            root.rename(root.with_name('moved-during-approval'))
        return True
    monkeypatch.setattr(desktop_shell, '_approve', approve)
    monkeypatch.setattr(desktop_shell, '_command', lambda *_args, **_kwargs: (Path('powershell.exe'), ['Get-Location']))
    monkeypatch.setattr(desktop_shell, '_system_directory', lambda: tmp)
    monkeypatch.setattr(desktop_shell, '_run', lambda _binary, _args, cwd, **_kwargs: str(cwd))
    runtime = NS(extensions=NS(db=db), settings=settings, workspace_id=project.workspace_id, _result_session_id='child',
                 _success=lambda data, *_: data, _failure=lambda code, _: {'error': code})
    result = desktop_shell.execute(runtime, {'action': 'working_directory'}, turn_id=f'project-dir-test-{move_during_approval}')
    if move_during_approval:
        assert result['error'] == 'desktop_shell_redirected'
        assert not Path(project.local_path).exists()
        return
    assert result['cwd'] == project.local_path
    assert result['output'] == project.local_path


def seed_family(db, project):
    db.add_all([
        ChatSession(id='root', workspace_id=project.workspace_id, title='Root', project_id=project.id),
        ChatSession(id='sibling', workspace_id=project.workspace_id, title='Sibling', project_id=project.id),
        ChatSession(id='child', workspace_id=project.workspace_id, title='Child', parent_session_id='root'),
        ChatSession(id='outside', workspace_id=project.workspace_id, title='Outside'),
    ])
    db.commit()


def test_real_files_are_listed_and_read_through_existing_session_apis(desktop):
    db, service, settings, _ = desktop
    project = service.create_project(ProjectCreate(title='Files'))
    seed_family(db, project)
    folder = Path(project.local_path)
    (folder / 'notes.txt').write_bytes(b'created outside app')
    for session_id in ('root', 'sibling', 'child'):
        assert native.session_project_root(db, settings, project.workspace_id, session_id) == folder
        listed = collect_session_files(db, workspace_id=project.workspace_id, session_id=session_id, settings=settings)
        assert [item['path'] for item in listed] == ['notes.txt']
        context = NS(workspace_id=project.workspace_id, principal=service.principal)
        item = session_file_object(db, context, settings, session_id, path='notes.txt')
        assert b''.join(item.chunks(0, item.size)) == b'created outside app'
    assert native.session_project_root(db, settings, project.workspace_id, 'outside') is None
    (folder / 'notes.txt').write_bytes(b'edited locally')
    files = SessionWorkspaceService(db, project.workspace_id, service.actor_id, settings)
    assert files.materialize_bytes('child', 'notes.txt') == b'edited locally'
    for path in ('../outside.txt', '/outside.txt', 'C:/outside.txt', 'folder\\..\\outside.txt'):
        with pytest.raises(AppError):
            session_file_object(db, context, settings, 'root', path=path)


def test_project_import_is_idempotent_and_preserves_existing_files(desktop):
    db, service, settings, _ = desktop
    project = service.create_project(ProjectCreate(title='Import'))
    root = Path(project.local_path)
    (root / 'notes.txt').write_bytes(b'original')
    data = b'imported'
    record = NS(id='file-1', original_name='notes.txt', object_key='key', sha256=hashlib.sha256(data).hexdigest())
    storage = NS(read_bytes=lambda *_args, **_kwargs: data)
    for _ in range(2):
        native.import_project_file(db, settings, project.workspace_id, project.id, record, storage)
    assert (root / 'notes.txt').read_bytes() == b'original'
    assert (root / 'notes-file-1.txt').read_bytes() == data
    assert len(list(root.iterdir())) == 2


def test_workspace_writes_and_attachments_materialize_in_real_project(desktop):
    db, service, settings, _ = desktop
    project = service.create_project(ProjectCreate(title='Outputs'))
    seed_family(db, project)
    files = SessionWorkspaceService(db, project.workspace_id, service.actor_id, settings)
    files.put_bytes(chat_session_id='child', path='outputs/report.txt', data=b'report', role='output')
    root = Path(project.local_path)
    assert (root / 'outputs/report.txt').read_bytes() == b'report'
    assert files.materialize_bytes('sibling', 'outputs/report.txt') == b'report'
    storage = Path(settings.storage_root)
    (storage / 'upload').write_bytes(b'attachment')
    record = FileRecord(workspace_id=project.workspace_id, original_name='input.txt', object_key='upload',
                        sha256=hashlib.sha256(b'attachment').hexdigest(), size_bytes=10, mime_type='text/plain')
    db.add(record)
    db.flush()
    files.link_file_record(chat_session_id='root', file=record)
    assert (root / 'inputs/input.txt').read_bytes() == b'attachment'


def test_directory_migration_is_additive_idempotent_and_unique():
    engine = create_engine('sqlite:///:memory:')
    with engine.begin() as connection:
        connection.exec_driver_sql('CREATE TABLE projects (id VARCHAR(36) PRIMARY KEY, title VARCHAR(240))')
        connection.exec_driver_sql("INSERT INTO projects VALUES ('old', 'Existing')")
        _project_local_directories(connection)
        _project_local_directories(connection)
        assert 'local_path' in {column['name'] for column in inspect(connection).get_columns('projects')}
        assert connection.exec_driver_sql('SELECT title, local_path FROM projects').fetchone() == ('Existing', None)
        assert any(index['unique'] for index in inspect(connection).get_indexes('projects') if index['name'] == 'ix_projects_local_path')
    engine.dispose()


def test_picker_requires_the_live_desktop_owner(monkeypatch, tmp_path):
    monkeypatch.setattr(desktop_shell, '_login', None)
    monkeypatch.setattr(native.subprocess, 'run', lambda *_args, **_kwargs: pytest.fail('No native dialog may open'))
    settings = Settings(_env_file=None, deployment_profile='personal_desktop')
    with pytest.raises(AppError) as error:
        native.choose_directory(settings, 'admin-workspace', Principal('bootstrap-admin', 'owner', 'tenant', 'expired'))
    assert error.value.code == 'desktop_directory_unavailable'
