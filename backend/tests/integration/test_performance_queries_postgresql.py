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
from app.domain.models import BudgetPolicy, UsageEvent
from app.repositories.scoped import ScopedRepository
from app.services.authorization import AuthorizationService
from app.services.billing import BillingService
from app.services.chat import ChatService
from app.services.file_browser import FileBrowser
from app.services.usage import UsageService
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
    tables = {model.__table__ for model in (Workspace, ChatSession, Message, FileRecord, FileReference,
              ImageGenerationTask, SessionWorkspaceEntry, ResourceACL, Project, UsageEvent, BudgetPolicy)}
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


def test_postgresql_usage_groups_json_and_preserves_decimal_cost(database):
    db = database
    db.add(Workspace(id='w', tenant_id='t', owner_user_id='owner', name='Test'))
    db.flush()
    for i in range(3):
        db.add(UsageEvent(workspace_id='w', provider_id='local_mock', model_id='model', feature='chat',
            currency='USD', created_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
            cost_amount='0.000000000000000000001', cost_status='priced', input_tokens=10,
            total_tokens=10+i, output_tokens=i, cached_input_tokens=3,
            pricing_snapshot={'cost_components': {'cache_read': '0.000000000000000000001'}},
            usage_units={'cached_input_tokens': 3}))
    db.commit()
    summary = UsageService(db, 'w').summary()
    assert summary.cost_amount == summary.cost_components['cache_read'] == '0.000000000000000000003'
    assert (summary.cache_read_tokens, summary.output_tokens, summary.total_tokens) == (9, 3, 33)
    assert summary.breakdown['day'] == [dict(label='2026-12-01', attempts=3, cost_amount=summary.cost_amount,
                                            total_tokens=33, unknown_events=0)]
    db.add(BudgetPolicy(workspace_id='w', name='Model', model_id='model', currency='USD', hard_limit='1'))
    db.add(UsageEvent(workspace_id='w', provider_id='local_mock', model_id='model', feature='chat',
                      currency='USD', record_stage='reserved', reserved_amount='0.5',
                      created_at=datetime(2026, 11, 1, tzinfo=timezone.utc)))
    db.commit()
    status, = BillingService(db, 'w', 'owner').budget_statuses(now=datetime(2026, 12, 2, tzinfo=timezone.utc))
    assert status['spent_amount'] == summary.cost_amount
    assert status['reserved_amount'] == '0.5'
    assert status['remaining_amount'] == '0.499999999999999999997'


def test_postgresql_usage_cache_json_types_and_large_component_integers(database):
    from app.services.usage import _CacheCounts
    db = database
    cases = [{}, {'uncached_input_tokens': None}, {'uncached_input_tokens': '7'},
             {'uncached_input_tokens': 7.0}, {'cached_input_tokens': 2.0},
             {'cached_input_tokens': True}, {'cached_input_tokens': 2, 'cache_creation_input_tokens': 1},
             {'cache_status': 'invalid'}, {'cache_status': 'not_reported'},
             {'uncached_input_tokens': True}, {'uncached_input_tokens': {'x': 7}}]
    expected = _CacheCounts()
    value = 123456789012345678901234567890
    for units in cases:
        expected.add(1, units, 10, 2, 1)
        db.add(UsageEvent(workspace_id='w', provider_id='local_mock', model_id='m', feature='chat', currency='USD',
            cost_status='priced', cost_amount='0', input_tokens=10, cached_input_tokens=2, cache_creation_input_tokens=1,
            usage_units=units, pricing_snapshot={'cost_components':{'input':value}}))
    db.commit()
    summary = UsageService(db, 'w').summary()
    for key in expected.__dataclass_fields__:
        assert getattr(summary,key) == getattr(expected,key), key
    assert summary.cost_components['input'] == str(value*len(cases))
