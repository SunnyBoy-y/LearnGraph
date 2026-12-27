"""Query behavior against a private, ownership-checked PostgreSQL container."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.database_routing import postgres_engine
from app.core.security import Principal
from app.domain.models import ChatSession, FileRecord, FileReference, ImageGenerationTask, Message, Project, ResourceACL, SessionWorkspaceEntry, Workspace
from app.repositories.scoped import ScopedRepository
from app.services.authorization import AuthorizationService
from app.services.chat import ChatService
from app.services.file_browser import FileBrowser
from test_chat_goal_postgresql import owned_postgres  # noqa: F401

pytestmark = pytest.mark.integration


@pytest.fixture
def database(owned_postgres):
    admin = postgres_engine(owned_postgres)
    schema = 'performance_' + uuid4().hex
    with admin.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
    url = admin.url.update_query_dict({'options': f'-csearch_path={schema},public -cstatement_timeout=10000'})
    engine = postgres_engine(url.render_as_string(hide_password=False))
    tables = {model.__table__ for model in (Workspace, ChatSession, Message, FileRecord, FileReference, ImageGenerationTask, SessionWorkspaceEntry, ResourceACL, Project)}
    pending = list(tables)
    while pending:
        for key in pending.pop().foreign_keys:
            parent = key.column.table
            if parent not in tables:
                tables.add(parent); pending.append(parent)
    try:
        Base.metadata.create_all(engine, tables=list(tables))
        with Session(engine) as db:
            yield db
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA "{schema}" CASCADE')
        admin.dispose()


def test_postgresql_library_sort_acl_and_recursive_directories(database, monkeypatch):
    db = database
    workspace = Workspace(id='w', tenant_id='t', owner_user_id='owner', name='Test')
    context = SimpleNamespace(workspace_id='w', workspace=workspace,
        principal=Principal(user_id='owner', username='owner', tenant_id='t', session_id='auth'))
    db.add(workspace)
    db.add(ChatSession(id='root', workspace_id='w', title='Root'))
    db.flush()
    db.add(ChatSession(id='child', workspace_id='w', title='Child', parent_session_id='root'))
    for i, name in enumerate(['report-10.txt', 'Report-2.txt', 'ÉTUDE.txt']):
        db.add(FileRecord(id=f'f{i}', workspace_id='w', original_name=name, object_key=f'w/{i}', size_bytes=i+1, sha256=f'{i:064x}'))
    db.flush()
    db.add(Message(id='message', workspace_id='w', session_id='child', role='user'))
    db.flush()
    db.add(FileReference(workspace_id='w', file_id='f1', target_type='message', target_id='message', relation='attachment'))
    db.commit()
    result = FileBrowser(db, context).page(q='report', sort='name-asc')
    assert [row.id for row in result['items']] == ['f1', 'f0']
    assert result['items'][0].directories[0].id == 'session:root'
    assert FileBrowser(db, context).page(q='étude')['total_count'] == 1
    assert FileBrowser(db, context).page(directory='session:root')['total_count'] == 1
    db.add(ResourceACL(workspace_id='w', tenant_id='t', resource_type='file', resource_id='f1',
        grantee_type='user', grantee_id='other', permissions=['read'], granted_by='owner'))
    db.commit()
    context.principal = Principal(user_id='reader', username='reader', tenant_id='t', session_id='auth')
    monkeypatch.setattr(AuthorizationService, 'workspace_permissions', lambda self, workspace: frozenset({'workspace.read'}))
    result = FileBrowser(db, context).page()
    assert {row.id for row in result['items']} == {'f0', 'f2'}
    assert result['total_count'] == 2


def test_postgresql_message_pages_use_timestamp_and_id_cursors(database):
    db = database
    db.add(ChatSession(id='root', workspace_id='w', title='Root'))
    db.flush()
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    db.add_all([Message(id=f'm{i:04d}', workspace_id='w', session_id='root', role='assistant',
        content='text', created_at=start + timedelta(seconds=i // 2)) for i in range(600)])
    db.commit()
    chat = ChatService.__new__(ChatService)
    chat.db, chat.workspace_id = db, 'w'
    chat.messages = ScopedRepository(db, Message, 'w')
    result = chat.list_messages_page('root', limit=20, before_id='m0101')
    assert result['total_count'] == 600
    assert [row['id'] for row in result['items']] == [f'm{i:04d}' for i in range(81, 101)]
