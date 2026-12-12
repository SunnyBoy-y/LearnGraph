"""On-disk SQLite, independent web/worker sessions and real DurableQueue leases; never contacts IM."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from threading import Barrier

import pytest
from sqlalchemy import create_engine, event, func, select, update
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.core.migrations import _channel_tasks
from app.domain.channel_task_models import ChannelTask, ChannelTaskReceipt
from app.domain.im_models import ChannelConversation, IMBinding
from app.domain.models import ChatSession, DurableJob, User, utc_now
from app.domain.task_reliability_models import DurableJobAttempt
from app.services.channel_tasks import (
    ChannelTaskScope, RUN, DELIVER, begin_delivery, cancel_task, claim_run, create_task, end_delivery,
    fail_run, find_event_task, finish_run, get_task, list_tasks, revise_task, run_is_current, save_checkpoint,
)
from app.services.durable_queue import DurableQueue


@pytest.fixture
def env(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'tasks.db').as_posix()}", connect_args={"timeout": 10})
    @event.listens_for(engine, "connect")
    def setup(conn, _):
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=WAL")
    # No global app DB: migrate a pre-existing schema twice.
    Base.metadata.create_all(engine, tables=[m.__table__ for m in (User, ChatSession, IMBinding, ChannelConversation,
                                                                    DurableJob, DurableJobAttempt)])
    with engine.begin() as conn:
        _channel_tasks(conn)
        _channel_tasks(conn)
    with Session(engine) as db:
        db.add(User(id="u", tenant_id="t", username="u", username_normalized="u", password_hash="no-credential"))
        db.add(ChatSession(id="s", workspace_id="w", title="fixture", project_id="p"))
        db.commit()
        db.add(IMBinding(id="b", workspace_id="w", user_id="u", session_id="s", sender="peer", connection="feishu:app"))
        db.add(ChannelConversation(id="c", workspace_id="w", user_id="u", platform="feishu", connection="feishu:app",
                                   external_conversation_id="peer", title="fixture", default_session_id="s"))
        db.commit()
    yield engine, ChannelTaskScope("w", "u", "feishu", "b", "c", "s", "p", {"inbound_id":"original"})
    engine.dispose()


def lease(db, kind, owner="worker"):
    job = DurableQueue(db, worker_id=owner).claim_next(kind=kind)
    assert job is not None
    db.expunge(job)
    db.rollback()
    return job


def test_concurrent_replay_is_one_task_one_run(env):
    engine, scope = env
    barrier = Barrier(2)
    def call(_):
        with Session(engine) as db:
            barrier.wait(10)
            task, created = create_task(db, scope, event_id="same", goal="对比", resources=["a", "b", "a"])
            return task.id, created
    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = pool.map(call, range(2))
    assert a[0] == b[0]
    assert {a[1], b[1]} == {True, False}
    with Session(engine) as db:
        assert db.scalar(select(func.count()).select_from(DurableJob)) == 1
        assert db.scalar(select(func.count()).select_from(ChannelTaskReceipt)) == 1
        assert get_task(db, scope, a[0]).resources == ["a", "b"]


def test_revision_cancel_and_origin_isolation(env):
    engine, scope = env
    with Session(engine) as db:
        t, _ = create_task(db, scope, event_id="first", goal="对比", resources=["a","b"])
        tid = t.id
        for field in ("workspace_id", "owner_id", "channel", "binding_id", "conversation_id", "session_id", "project_id"):
            outsider = replace(scope, **{field: "somewhere-else"})
            assert list_tasks(db, outsider) == []
            with pytest.raises(AppError) as err:
                get_task(db, outsider, tid)
            assert err.value.status_code == 404
        job = lease(db, RUN)
        assert claim_run(db, job)
        assert save_checkpoint(db, job, {"completed": ["a"]})
        t, changed = revise_task(db, replace(scope, destination={"inbound_id": "later"}), tid, event_id="edit",
                                 goal="只读 b", resources=["b"], expected_version=1)
        assert changed and t.version == 2 and not t.checkpoint and t.destination == {"inbound_id":"original"}
        t, changed = revise_task(db, scope, tid, event_id="edit", goal="duplicate", expected_version=1)
        assert not changed and t.goal == "只读 b" and find_event_task(db, scope, "edit").id == tid
        assert not run_is_current(db, job) and not finish_run(db, job, result="old")
        assert not save_checkpoint(db, job, {"old": True}) and not fail_run(db, job, reason="stale failure")
        v2 = lease(db, RUN)
        assert claim_run(db, v2) and finish_run(db, v2, result="new")
        delivery = lease(db, DELIVER)
        t, changed = cancel_task(db, scope, tid, event_id="cancel", expected_version=2)
        assert changed and t.status == "cancelled"
        assert not begin_delivery(db, delivery)
        assert not list_tasks(db, scope, active_only=True)


def test_restart_resumes_checkpoint_and_stale_lease_is_fenced(env):
    engine, scope = env
    with Session(engine) as db:
        t, _ = create_task(db, scope, event_id="first", goal="read")
        tid = t.id
        old = lease(db, RUN)
        assert claim_run(db, old)
        assert save_checkpoint(db, old, {"parts": {"a":"first"}})
        db.execute(update(DurableJob).where(DurableJob.id == old.id).values(lease_expires_at=utc_now()-timedelta(seconds=1)))
        db.commit()
    with Session(engine) as restarted:
        new = lease(restarted, RUN, owner="next")
        assert old.id == new.id and old.lease_token != new.lease_token
        assert not finish_run(restarted, old, result="late")
        assert not claim_run(restarted, old)
        assert claim_run(restarted, new).checkpoint == {"parts":{"a":"first"}}
        assert finish_run(restarted, new, result="merged", artifacts=["summary"])
        send = lease(restarted, DELIVER)
        assert begin_delivery(restarted, send).result == "merged"
        assert not begin_delivery(restarted, send)
        # Sending intent has linearized; never promise a late edit can recall it.
        with pytest.raises(AppError) as err:
            cancel_task(restarted, scope, tid, event_id="late_cancel")
        assert err.value.status_code == 409
        assert end_delivery(restarted, send, delivered=True)
        assert get_task(restarted, scope, tid).delivery_status == "delivered"


def test_crash_after_outbound_started_never_resends(env):
    engine, scope = env
    with Session(engine) as db:
        t,_ = create_task(db, scope, event_id="e",goal="read")
        tid=t.id
        run = lease(db, RUN)
        assert claim_run(db, run) and finish_run(db, run, result="ready")
        send = lease(db, DELIVER)
        assert begin_delivery(db, send)
        db.execute(update(DurableJob).where(DurableJob.id==send.id).values(lease_expires_at=utc_now()-timedelta(seconds=1)))
        db.commit()
    with Session(engine) as db:
        new=lease(db,DELIVER,"restarted")
        assert not begin_delivery(db,new)
        assert not end_delivery(db,send,delivered=True)
        assert get_task(db,scope,tid).delivery_status=="unknown"


def test_watch_only_changed_meaningful_result_delivered_and_cancel_stops_wake(env):
    engine, scope = env
    with Session(engine) as db:
        t,_ = create_task(db, scope,event_id="w",goal="检查变化",watch_interval_seconds=600)
        tid = t.id
        for i,(observation,changed) in enumerate([("A",False),("A",False),("B",True),("B",False)]):
            if i:
                db.execute(update(DurableJob).where(DurableJob.kind==RUN,DurableJob.status=="queued").values(available_at=utc_now()))
                db.commit()
            job=lease(db,RUN)
            assert claim_run(db,job)
            assert finish_run(db,job,result=f"narrative-{i}",change_key=observation)
            assert DurableQueue(db,worker_id="worker").complete(job)
            if changed:
                send=lease(db,DELIVER)
                assert begin_delivery(db,send)
                assert end_delivery(db,send,delivered=True)
                assert DurableQueue(db,worker_id="worker").complete(send)
            else:
                assert not DurableQueue(db).claim_next(kind=DELIVER)
        assert get_task(db,scope,tid).cycle==5
        assert db.scalar(select(func.count()).select_from(DurableJob).where(DurableJob.kind==DELIVER))==1
        assert cancel_task(db,scope,tid,event_id="stop")[0].status=="cancelled"
        db.execute(update(DurableJob).where(DurableJob.kind==RUN,DurableJob.status=="queued").values(available_at=utc_now()))
        db.commit()
        assert DurableQueue(db).claim_next(kind=RUN) is None



def test_exhausted_crashed_worker_publishes_one_blocker_and_exhausted_sender_is_unknown(env):
    engine, scope = env
    with Session(engine) as db:
        t,_=create_task(db,scope,event_id="e",goal="read")
        tid=t.id
        def exhaust(job):
            db.execute(update(DurableJob).where(DurableJob.id==job.id)
                       .values(max_attempts=1, lease_expires_at=utc_now()-timedelta(seconds=1)))
            db.commit()
            assert DurableQueue(db).claim_next(kind=job.kind) is None
        run=lease(db,RUN)
        assert claim_run(db,run)
        exhaust(run)
        t=get_task(db,scope,tid)
        assert t.status=="blocked" and t.delivery_status=="pending"
        send=lease(db,DELIVER)
        assert begin_delivery(db,send)
        exhaust(send)
        assert get_task(db,scope,tid).delivery_status=="unknown"
        assert db.scalar(select(func.count()).select_from(DurableJob).where(DurableJob.kind==DELIVER))==1
