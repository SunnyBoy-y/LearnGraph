"""Disposable PostgreSQL only. No application URL, production connection or user data."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app.core.database_routing import postgres_engine
from app.core.migrations import _memory_governance
from app.domain.memory_event_models import MemoryBudget, MemoryDecision, MemoryGuard, MemorySlot
from app.domain.models import MemoryRecord
from app.services.memory_budget import reserve, settle
from app.services.memory_governance import Owner, history, invalidate, lock_guard, publish, visible_records
from test_chat_goal_postgresql import owned_postgres  # noqa: F401

pytestmark = pytest.mark.integration


@pytest.fixture
def empty_target(owned_postgres):
    admin = postgres_engine(owned_postgres)
    key = "lg_memory_" + uuid4().hex
    with admin.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{key}"')
    url = admin.url.update_query_dict({"options": f"-csearch_path={key} -cstatement_timeout=10000"})
    engine = postgres_engine(url.render_as_string(hide_password=False))
    try:
        yield engine, key
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA "{key}" CASCADE')
            connection.exec_driver_sql(f'DROP ROLE IF EXISTS "{key}"')
        admin.dispose()


@pytest.fixture
def database(empty_target):
    engine, _ = empty_target
    with engine.begin() as connection:
        _memory_governance(connection)
        connection.exec_driver_sql("ALTER TABLE learning_node_states DROP COLUMN performance_json")
        _memory_governance(connection)
        _memory_governance(connection)
    return empty_target


def test_postgres_draft_owner_upgrade_and_isolation(empty_target):
    from types import SimpleNamespace
    from app.core.migrations import _memory_draft_owner, _memory_learning_pauses
    from app.domain.models import AuditEvent, MemoryDraft
    from app.repositories.domain import MemoryDraftRepository

    engine, _ = empty_target
    workspace = SimpleNamespace(id="w", workspace_kind="shared", owner_user_id="a")
    with engine.begin() as conn:
        AuditEvent.__table__.create(conn)
        _memory_draft_owner(conn)
        conn.execute(MemoryDraft.__table__.insert().values(id="legacy", workspace_id="w", created_by="a"))
        conn.exec_driver_sql("ALTER TABLE memory_drafts DROP COLUMN subject_user_id")
        _memory_draft_owner(conn)
        _memory_draft_owner(conn)
        _memory_learning_pauses(conn)
        _memory_learning_pauses(conn)
    with Session(engine) as db:
        a, b = (MemoryDraftRepository(db, workspace, user) for user in ("a", "b"))
        assert db.get(MemoryDraft, "legacy").subject_user_id is None
        assert not a.get("legacy") and not b.get("legacy")
        db.add(AuditEvent(workspace_id="w", actor_id="b", resource_id="legacy", resource_type="memory_draft",
                          action="memory.draft.create"))
        a.add(MemoryDraft(id="owned", subject_user_id="b"))
        db.commit()
        assert [r.id for r in a.list()] == ["owned"]
        assert [r.id for r in b.list()] == ["legacy"]

        from app.domain.models import MemoryLearningPause
        from app.services.memory import _learning_transitions
        _learning_transitions(db, "w", {"s":False})
        db.commit()
        _learning_transitions(db, "w", {"s":True})
        db.commit()
        interval = db.scalars(select(MemoryLearningPause)).one()
        assert interval.session_id == "s" and interval.since <= interval.until


def test_sqlite_to_pg_replays_withdrawal_during_copy_without_reactivation(empty_target, tmp_path):
    from contextlib import closing
    import sqlite3
    from sqlalchemy import create_engine, MetaData
    from app.core.config import Settings
    from app.core.database_routing import PrimaryDatabaseEngine, read_json
    from app.core.sqlite_capture import SQLiteCapture
    from app.domain.memory_event_models import (LearningNodeState, MemoryDependency, MemoryChoice,
        MemoryIssue, MemoryReceipt)
    from app.services.database_migration import DatabaseMigrationController

    target, _ = empty_target
    source = tmp_path / "governed.sqlite"
    settings = Settings(_env_file=None, database_url=f"sqlite:///{source.as_posix()}", storage_root=tmp_path/"files",
                        database_migration_state_dir=str(tmp_path/"migration"), sqlite_read_only=False)
    metadata = MetaData()
    for model in (MemoryGuard, MemorySlot, MemoryDecision, MemoryDependency, MemoryIssue, MemoryBudget,
                  MemoryChoice, MemoryReceipt, LearningNodeState):
        model.__table__.to_metadata(metadata)
    physical = create_engine(settings.database_url)
    metadata.create_all(physical)
    capture = SQLiteCapture(physical)
    router = PrimaryDatabaseEngine(physical, settings)
    controller = DatabaseMigrationController(settings, router, capture, metadata)
    controller.root.mkdir(exist_ok=True, parents=True)
    job = uuid4().hex
    cols = {t.name: list(t.c.keys()) for t in metadata.tables.values()}
    records = [MemoryRecord(id=k, tenant_id="t", workspace_id="w", subject_user_id=k, revision=1,
                scope_type="workspace", source="user", evidence_ids=[], structured_payload={}) for k in ("a", "b")]
    try:
        with Session(router) as db:
            for row in records:
                publish(db, row, "以后请先给例子。", "ADD", groups=[[(row.id+"-source", "1")]])
            db.add(LearningNodeState(tenant_id="t", workspace_id="w", subject_user_id="b", knowledge_node_id="n",
                head_event_id="first", algorithm_version="fixture", performance_json={"recent": .8, "roots":["r1"]}))
            db.commit()
        capture.install(source, cols, job_id=job)
        with closing(sqlite3.connect(source)) as live, closing(sqlite3.connect(tmp_path/"snapshot.sqlite")) as snapshot:
            live.backup(snapshot)
            controller._prepare_target(target, snapshot, job)
            position = controller._copy(snapshot, target, job)
            controller._verify_baseline(snapshot, target)
            verification = read_json(controller.root/"verification.json")
            assert verification["all_match"] and set(verification["tables"]) == set(cols)
            with Session(target) as db:
                assert visible_records(db, records) == {"a": True, "b": True}
            with Session(router) as db:
                invalidate(db, records[0], "permanent")
                db.commit()
            after = controller._replay(live, target, job, position)
            assert after > position and controller._replay(live, target, job, after) == after
            controller._verify_baseline(live, target)
        with Session(target) as db:
            assert visible_records(db, records) == {"a": False, "b": True}
            assert db.scalar(select(MemorySlot.suppression).where(MemorySlot.subject_user_id == "a")) == "permanent"
            assert db.scalar(select(LearningNodeState.performance_json)) == {"recent": .8, "roots":["r1"]}
            assert db.scalar(select(MemoryDependency.status).where(MemoryDependency.subject_user_id == "a")) == "revoked"
        assert router.dialect.name == "sqlite" and not (controller.root/"active.json").exists()
    finally:
        router.dispose()


def race(fn, inputs):
    gate = Barrier(len(inputs))

    def run(i):
        gate.wait(10)
        return fn(i)

    with ThreadPoolExecutor(max_workers=len(inputs)) as pool:
        return list(pool.map(run, inputs))


def test_two_idle_workers_share_one_research_lease(database):
    from app.domain.models import WorkspaceSetting, MessageSubmission, MemoryEvidence, ChatSession, FileRecord
    from app.domain.im_models import IMBinding
    from app.services import memory_dream as dream
    engine, _ = database
    owner = Owner("t", "w", "learner")
    with engine.begin() as connection:
        tables = {model.__table__ for model in (WorkspaceSetting, MessageSubmission, MemoryRecord, MemoryEvidence,
                                               ChatSession, FileRecord, IMBinding)}
        while more := {fk.column.table for table in tables for fk in table.foreign_keys} - tables:
            tables.update(more)
        MemoryRecord.metadata.create_all(connection, tables=list(tables), checkfirst=True)
    with Session(engine) as db:
        db.add(WorkspaceSetting(workspace_id="w", key="memory.shared_policy", value={"workspace_enabled": True}))
        for name in [owner.key, "instance"]:
            db.add(MemoryBudget(id=name, limits={"root_reads": 32, "write_slots": 2, "operator_slots": 2}))
        db.flush()
        assert dream.propose(db, owner, "audit_origin", "missing", inputs=[1], features=(1, 1, 1, 0, 0, 1))
        db.commit()

    def take(_):
        with Session(engine) as db:
            return dream.take(db)

    leases = [x for x in race(take, (1, 2)) if x]
    assert len(leases) == 1
    with Session(engine) as db:
        assert dream.finish(db, leases[0]) == "waiting_evidence"
        assert db.get(MemoryBudget, owner.key).spent["operator_slots"] == 1


def test_semantic_worker_recovers_after_lost_dispatch_without_resend(database, monkeypatch):
    from datetime import timedelta
    from app.core.config import get_settings
    from app.domain.memory_event_models import MemoryIssue, MemoryReceipt
    from app.domain.models import (Workspace, WorkspaceSetting, MessageSubmission, ChatSession, FileRecord,
        MemoryLearningPause, MemoryEvidence, MemoryRevision, Message, utc_now)
    from app.domain.im_models import IMBinding
    from app.services import memory_enhancement, memory_research
    from types import SimpleNamespace

    engine, _ = database
    owner = Owner('t','w','learner')
    with engine.begin() as conn:
        tables = {model.__table__ for model in (Workspace, WorkspaceSetting, MessageSubmission, MemoryRecord,
            MemoryEvidence, MemoryRevision, ChatSession, Message, MemoryLearningPause, FileRecord, IMBinding)}
        while more := {fk.column.table for table in tables for fk in table.foreign_keys} - tables:
            tables.update(more)
        MemoryRecord.metadata.create_all(conn,tables=list(tables),checkfirst=True)
    with Session(engine,expire_on_commit=False) as db:
        db.add(Workspace(id='w',tenant_id='t',owner_user_id='learner',name='fixture'))
        db.add(WorkspaceSetting(workspace_id='w',key='memory.shared_policy',value={'workspace_enabled':True}))
        db.flush()
        for i in (1,2):
            body=f'Learning observation {i}'
            ev=MemoryEvidence(id=f'e{i}',workspace_id='w',source_kind='user_input',source_id=f'r{i}',
                authorship='user',profile_eligible=True,excerpt=body,content_hash=f'h{i}')
            record=MemoryRecord(id=f'r{i}',tenant_id='t',workspace_id='w',subject_user_id='learner',
                title=body,source='user',content_hash=f'h{i}',relative_path='',scope_type='workspace',
                evidence_ids=[ev.id],structured_payload={})
            db.add_all([record,ev])
            db.flush()
            db.add(MemoryRevision(memory_id=record.id,workspace_id='w',title=body,content=body,
                revision=record.revision,content_hash=record.content_hash,actor_id='learner',operation='ADD',is_active=True))
            db.flush()
            publish(db,record,body,'ADD')
        db.commit()

    class SimulatedProcessExit(BaseException):
        pass

    attempts=[]
    def crash(*args):
        attempts.append(1)
        with Session(engine) as concurrent:
            assert concurrent.scalars(select(MemoryReceipt)).one().status=='SENT'
            assert memory_research.research_once(concurrent,get_settings())=='idle'
        raise SimulatedProcessExit()
    provider=SimpleNamespace(model_id='fixture',provider_id='local',available=True,remote_capability=False,
                             generate_json=crash)
    monkeypatch.setattr(memory_enhancement,'model_provider_for_workspace',lambda *a,**kw:provider)
    with Session(engine) as db, pytest.raises(SimulatedProcessExit):
        memory_research.research_once(db,get_settings())
    with Session(engine) as db:
        db.get(MemoryGuard,owner.key).lease_until=utc_now()-timedelta(seconds=1)
        db.commit()
    with Session(engine) as recovered:
        assert memory_research.research_once(recovered,get_settings())=='outcome_unknown'
        assert memory_research.research_once(recovered,get_settings())=='idle'
        assert recovered.scalars(select(MemoryReceipt)).one().status in ('SENT','UNKNOWN')
        assert not recovered.scalar(select(MemoryIssue.id)) and attempts==[1]


def test_budget_claim_and_settlement(database):
    engine, _ = database
    with Session(engine) as db:
        db.add_all([MemoryBudget(id=key, limits={"calls": 2}, floor={"calls": 1}) for key in ("instance", "user")])
        db.commit()

    def claim(key):
        with Session(engine) as db, db.begin():
            result = reserve(db, key, ["instance", "user"], {"calls": 1})
            return result.id if result else None

    jobs = [job for job in race(claim, ["j1", "j2"]) if job]
    assert len(jobs) == 1

    def close(job):
        with Session(engine) as db, db.begin():
            return settle(db, job, {"calls": 1})

    assert sum(race(close, jobs * 2)) == 1
    with Session(engine) as db:
        assert all(b.spent == {"calls": 1} and b.held == {"calls": 0} for b in db.scalars(select(MemoryBudget)))


def test_conflicting_assertions_and_revocation(database):
    engine, _ = database
    at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    records = [MemoryRecord(id=value, tenant_id="t", workspace_id="w", subject_user_id="u", revision=1,
                created_at=at, structured_payload={}, evidence_ids=[]) for value in ("a", "b")]

    def write(record):
        with Session(engine) as db, db.begin():
            return publish(db, record, record.id, "ADD", intent={"attribute": "order"}).id

    result = race(write, records)
    assert result == [write(r) for r in records]
    with Session(engine) as db:
        assert len(db.scalars(select(MemoryDecision)).all()) == 2
        slot = db.scalars(select(MemorySlot)).one()
        assert history(db, slot, at)["state"] == "blocked"
        invalidate(db, records[0], "forget")
        db.commit()
    with Session(engine) as db:
        assert visible_records(db, records) == {"a": False, "b": False}


def test_rls_repeated_install_and_non_owner(database):
    engine, role = database
    with Session(engine) as db:
        for who in ("a", "b"):
            lock_guard(db, Owner("t", "w", who))
        db.commit()
    script = (Path(__file__).parents[2] / "app/core/migrations/postgresql_memory_rls.sql").read_text(encoding="utf-8")
    with engine.begin() as connection:
        for table in ("memory_streams", "memory_events"):
            connection.exec_driver_sql(f"CREATE TABLE {table}(tenant_id text, workspace_id text, subject_user_id text)")
        for _ in range(2):
            connection.execute(text(script))
        connection.exec_driver_sql(f'CREATE ROLE "{role}" NOLOGIN NOSUPERUSER NOBYPASSRLS')
        connection.exec_driver_sql(f'GRANT USAGE ON SCHEMA "{role}" TO "{role}"')
        connection.exec_driver_sql(f'GRANT SELECT ON ALL TABLES IN SCHEMA "{role}" TO "{role}"')
        connection.exec_driver_sql(f'SET LOCAL ROLE "{role}"')
        assert connection.scalar(text("SELECT current_user")) == role
        assert not connection.scalars(select(MemoryGuard.id)).all()
        connection.execute(text("SET LOCAL app.tenant_id = 't'"))
        connection.execute(text("SET LOCAL app.workspace_id = 'w'"))
        for who in ("a", "b"):
            connection.execute(text("SELECT set_config('app.user_id', :who, true)"), {"who": who})
            assert connection.scalars(select(MemoryGuard.subject_user_id)).all() == [who]


def test_live_channel_witness_required_before_limit(database):
    from app.domain.im_models import IMBinding
    from app.domain.models import ChatSession, FileRecord, MemoryEvidence, Message, User
    from app.services.memory_governance import channel_witness, digest
    from app.services.memory_safety import origin_access_sql, origin_revoked
    engine, _ = database
    with engine.begin() as connection:
        tables = {model.__table__ for model in (MemoryRecord, MemoryEvidence, ChatSession, IMBinding, Message, FileRecord)}
        while more := {fk.column.table for table in tables for fk in table.foreign_keys} - tables:
            tables.update(more)
        MemoryRecord.metadata.create_all(connection, tables=list(tables), checkfirst=True)
    with Session(engine) as db:
        session = ChatSession(id="s", workspace_id="w", title="room", memory_enabled=True,
            context_capsule={"im_channel": "test", "im_binding_id": "source"})
        db.add_all([session, User(id="a", tenant_id="t", username="trial", username_normalized="trial", password_hash="unused")])
        db.flush()
        binding = IMBinding(id="source", connection="test:local", sender="sender", user_id="a", workspace_id="w", session_id="s")
        msg = Message(id="root", session_id="s", workspace_id="w", content="example", role="user", status="completed",
            provider_trace={"channel_source": {"binding": "source", "sender": digest("sender"), "authored": digest("example")}})
        db.add_all([binding, msg])
        db.flush()
        db.add(MemoryEvidence(id="ev", workspace_id="w", source_kind="user_statement", source_id="root", message_id="root",
            authorship="user", content_hash="fixture", excerpt="example"))
        db.flush()
        proof = channel_witness(db, session, "a", ["ev"])
        assert proof
        entry = MemoryRecord(id="a", tenant_id="t", workspace_id="w", subject_user_id="a", conversation_id="s",
            title="source", relative_path="", content_hash="a", source="draft:memory_extraction", evidence_ids=["ev"],
            structured_payload={"channel_origin": proof})
        db.add_all([entry, MemoryRecord(id="b", tenant_id="t", workspace_id="w", subject_user_id="a",
                                       title="control", relative_path="", content_hash="b")])
        db.commit()
        def head():
            return db.scalar(select(MemoryRecord.id).where(origin_access_sql(db, "a", "w")).order_by(MemoryRecord.id).limit(1))
        assert head() == "a" and not origin_revoked(db, entry)
        binding.sender = "replacement"
        db.commit()
        assert head() == "b" and origin_revoked(db, entry)
        binding.sender = "sender"
        msg.provider_trace = {}
        db.commit()
        assert head() == "b" and origin_revoked(db, entry)


def test_file_revision_and_missing_binding_filtered_before_limit(database):
    from app.domain.im_models import IMBinding
    from app.domain.models import ChatSession, FileRecord, MemoryEvidence
    from app.services.memory_safety import origin_access_sql, origin_revoked
    engine, _ = database
    with engine.begin() as connection:
        tables = {model.__table__ for model in (MemoryRecord, MemoryEvidence, ChatSession, IMBinding, FileRecord)}
        while more := {fk.column.table for table in tables for fk in table.foreign_keys} - tables:
            tables.update(more)
        MemoryRecord.metadata.create_all(connection, tables=list(tables), checkfirst=True)
    with Session(engine) as db:
        doc = FileRecord(id="doc", workspace_id="w", original_name="demo.txt", object_key="test", size_bytes=5, sha256="v1")
        db.add(doc)
        db.add(ChatSession(id="session", workspace_id="w", memory_enabled=True, title="test",
            context_capsule={"im_channel": "wechat", "im_binding_id": "revoked"}))
        db.flush()
        db.add(MemoryEvidence(id="file", workspace_id="w", source_kind="file_revision", source_id="doc",
            file_id=doc.id, authorship="user", content_hash=doc.sha256))
        for key, ids in [("a", ["missing"]), ("b", ["file"]), ("c", []), ("d", [])]:
            db.add(MemoryRecord(id=key, tenant_id="t", workspace_id="w", subject_user_id="u", evidence_ids=ids,
                conversation_id="session" if key == "c" else None, source="draft:memory_extraction",
                title="test", relative_path="", content_hash=key))
        db.commit()
        statement = select(MemoryRecord.id).where(origin_access_sql(db, "u")).order_by(MemoryRecord.id)
        assert db.scalars(statement).all() == ["b", "d"]
        doc.sha256 = "v2"
        db.commit()
        assert db.scalars(statement.limit(1)).all() == ["d"]
        assert [r.id for r in db.scalars(select(MemoryRecord)) if not origin_revoked(db, r)] == ["d"]


def test_legacy_upgrade_preview_rollback_restore_two_owners(database):
    from sqlalchemy import event
    from app.domain.memory_event_models import MemorySearchDocument
    from app.domain.models import MemoryEvidence, MemoryRevision, Message
    from app.services import memory_upgrade as upgrade
    from app.services.memory_governance import digest
    engine, _ = database
    owner = Owner("t", "w", "a")
    with engine.begin() as connection:
        tables = {model.__table__ for model in (MemoryRecord, MemoryRevision, MemoryEvidence, Message, MemorySearchDocument)}
        while more := {fk.column.table for table in tables for fk in table.foreign_keys} - tables:
            tables.update(more)
        MemoryRecord.metadata.create_all(connection, tables=list(tables), checkfirst=True)
    with Session(engine) as db:
        for key in ["a", "b", "archived"]:
            db.add(MemoryRecord(id=key, tenant_id="t", workspace_id="w", subject_user_id=key[0],
                title="legacy", relative_path="", content_hash=key, zone="archive" if key=="archived" else "topics"))
        db.commit()
        statements = []
        def record_sql(conn, cur, sql, params, ctx, many):
            statements.append(sql.split()[0])
        event.listen(engine, "before_cursor_execute", record_sql)
        page = upgrade.preview(db, owner)
        event.remove(engine, "before_cursor_execute", record_sql)
        assert set(statements) == {"SELECT"} and [entry.record_id for entry in page] == ["a", "archived"]
        upgrade.apply_page(db, owner, page)
        db.rollback()
        assert not db.get(MemoryGuard, owner.key) and not db.scalar(select(MemoryDecision.id))
        assert upgrade.resume(db, owner, page_size=1)["counts"]["blocked"] == 1
    with Session(engine) as db:
        assert upgrade.resume(db, owner, max_pages=3)["phase"] == "serving"
        assert upgrade.resume(db, owner, max_pages=3)["counts"]["unchanged"] == 2
        assert db.get(MemoryRecord, "b").structured_payload == {}
        row = db.get(MemoryRecord, "a")
        invalidate(db, row, "forget")
        external = upgrade.withdrawal_ledger(db, owner)
        db.rollback()
        upgrade.restrict(db, owner)
        db.commit()
        assert not upgrade.restore(db, owner, external, trusted_digest="stale")
        assert upgrade.restore(db, owner, external, trusted_digest=digest(external))
        db.commit()
        assert visible_records(db, [row]) == {"a":False}
        assert db.get(MemoryRecord, "b").structured_payload == {}
