from datetime import timedelta

from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker

from app.core.database import Base
from app.domain.models import ChatGoalRun, ChatSession, DurableJob, Message, MessageVersion, Workspace, utc_now
from app.services.chat_goals import _defer_verification_source, _leased
from app.services.durable_queue import DurableQueue


def test_sqlite_verification_admission_does_not_pin_a_stale_lease_snapshot(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'source.sqlite3').as_posix()}")

    @event.listens_for(engine, "connect")
    def configure(connection, _record):
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA foreign_keys=ON")

    models = (Workspace, ChatSession, DurableJob, Message, MessageVersion, ChatGoalRun)
    Base.metadata.create_all(engine, tables=[model.__table__ for model in models])
    factory = sessionmaker(engine, expire_on_commit=False)
    try:
        with factory() as db:
            db.add(Workspace(id="w", tenant_id="t", owner_user_id="a", name="Source admission"))
            db.add(ChatSession(id="s", workspace_id="w", title="Source admission", status="active"))
            db.flush()
            db.add(Message(id="m", workspace_id="w", session_id="s", role="assistant", status="completed"))
            db.flush()
            db.add(MessageVersion(id="v", workspace_id="w", message_id="m", version=1, status="completed"))
            job = DurableJob(id="j", workspace_id="w", kind="chat_goal", payload={"session_id": "s"}, status="leased",
                lease_owner="worker", lease_token="token", lease_expires_at=utc_now() + timedelta(minutes=2))
            row = ChatGoalRun(id="g", workspace_id="w", session_id="s", actor_id="a", job_id="j", status="queued",
                objective="Verify the saved reply", options={}, checkpoint={
                    "phase": "verification", "message_id": "m", "message_version_id": "v"})
            db.add_all([job, row])
            db.commit()
            assert not _defer_verification_source(db, DurableQueue(db, worker_id="worker"), job, row)
            with factory() as other:
                other.get(DurableJob, "j").lease_owner = "new-worker"
                other.commit()
            # SQLite has no source row lock to probe. A probe SAVEPOINT would pin
            # the old WAL snapshot and make this write fail with SQLITE_BUSY_SNAPSHOT.
            assert not _leased(db, job, "worker")
            db.rollback()
    finally:
        engine.dispose()
