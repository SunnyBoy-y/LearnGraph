from datetime import timedelta

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker

from app.core.database import Base
from app.core.errors import AppError
from app.domain.models import ChatGoalRun, ChatSession, DurableJob, Workspace, utc_now
from app.services.chat_goals import _check_execution_context


@pytest.fixture
def execution_scope(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'scope.sqlite3').as_posix()}")

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _record):
        connection.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine, tables=[model.__table__ for model in (Workspace, ChatSession, DurableJob, ChatGoalRun)])
    factory = sessionmaker(engine, expire_on_commit=False)
    with factory() as db:
        db.add(Workspace(id="w", tenant_id="t", owner_user_id="a", name="Execution scope"))
        db.add(ChatSession(id="s", workspace_id="w", title="Execution scope", status="active"))
        db.flush()
        job = DurableJob(id="j", workspace_id="w", kind="chat_goal", payload={"session_id": "s"}, status="leased",
                         lease_owner="worker", lease_token="token", lease_expires_at=utc_now() + timedelta(minutes=2))
        goal = ChatGoalRun(id="g", workspace_id="w", session_id="s", actor_id="a", job_id="j",
                           objective="Keep the original scope", options={}, status="running")
        db.add_all([job, goal])
        db.commit()
        # Keep both ORM objects cached across another transaction's changes.
        session = db.get(ChatSession, "s")
        yield db, job, goal, session, factory
    engine.dispose()


def _check(db, job, **scope):
    _check_execution_context(db, job, "worker", goal_id=scope.get("goal_id", "g"), session_id=scope.get("session_id", "s"))


@pytest.mark.parametrize("status", ["running", "pausing", "clearing"])
def test_context_guard_keeps_cooperative_end_of_round_controls(execution_scope, status):
    db, job, _, _, factory = execution_scope
    with factory() as other:
        other.get(ChatGoalRun, "s").status = status
        other.commit()
    before = db.execute(select(ChatGoalRun.status, ChatGoalRun.updated_at)).one()
    _check(db, job)
    assert db.execute(select(ChatGoalRun.status, ChatGoalRun.updated_at)).one() == before
    assert not db.new and not db.dirty and not db.deleted


@pytest.mark.parametrize("change", ["delete_goal", "replace_goal", "reassign_job", "delete_session", "archive_session",
                                    "goal_workspace", "session_workspace", "goal_scope", "session_scope"])
def test_context_guard_does_not_trust_a_live_lease_or_cached_scope(execution_scope, change):
    db, job, cached_goal, cached_session, factory = execution_scope
    with factory() as other:
        goal, session = other.get(ChatGoalRun, "s"), other.get(ChatSession, "s")
        if change == "delete_goal":
            other.delete(goal)
        elif change == "replace_goal":
            goal.id = "another-goal"
        elif change == "reassign_job":
            goal.job_id = "another-job"
        elif change == "delete_session":
            other.delete(session)
        elif change == "archive_session":
            session.status = "archived"
        elif change == "goal_workspace":
            goal.workspace_id = "another-workspace"
        elif change == "session_workspace":
            session.workspace_id = "another-workspace"
        other.commit()
    assert cached_goal.id == "g" and cached_goal.job_id == "j" and cached_goal.status == "running"
    assert cached_session.status == "active"
    scope = {"goal_id": "wrong"} if change == "goal_scope" else {"session_id": "wrong"} if change == "session_scope" else {}
    with pytest.raises(AppError) as error:
        _check(db, job, **scope)
    assert error.value.code == "chat_goal_context_lost" and error.value.status_code == 409


@pytest.mark.parametrize("status", ["queued", "paused", "blocked", "failed", "completed", "cleared", "budget_exhausted"])
def test_inactive_goal_cannot_dispatch_under_its_old_lease(execution_scope, status):
    db, job, _, _, factory = execution_scope
    with factory() as other:
        other.get(ChatGoalRun, "s").status = status
        other.commit()
    with pytest.raises(AppError) as error:
        _check(db, job)
    assert error.value.code == "chat_goal_context_lost"


@pytest.mark.parametrize("change", ["owner", "token", "expires", "status", "delete"])
def test_scope_guard_preserves_lease_loss_diagnostics(execution_scope, change):
    db, job, _, _, factory = execution_scope
    with factory() as other:
        current = other.get(DurableJob, "j")
        if change == "delete":
            other.delete(current)
        elif change == "owner":
            current.lease_owner = "another-worker"
        elif change == "token":
            current.lease_token = "another-token"
        elif change == "expires":
            current.lease_expires_at = utc_now() - timedelta(seconds=1)
        else:
            current.status = "cancelled"
        other.commit()
    with pytest.raises(AppError) as error:
        _check(db, job)
    assert error.value.code == "chat_goal_lease_lost"
