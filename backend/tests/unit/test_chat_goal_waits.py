from datetime import timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.database import Base
from app.domain.models import ChatSession, Message, MessagePartRecord, MessageVersion, SandboxAgentTask, SandboxJob, Workspace, utc_now
from app.services.chat_goal_waits import collect_wait_handles, observe_wait_handles


@pytest.fixture
def wait_env():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        db.add(Workspace(id="wait-w", tenant_id="t", owner_user_id="u", name="Wait test"))
        db.add(ChatSession(id="wait-s", workspace_id="wait-w", title="Wait test"))
        message = Message(id="wait-m", workspace_id="wait-w", session_id="wait-s", role="assistant", status="completed")
        version = MessageVersion(id="wait-v", workspace_id="wait-w", message_id="wait-m", status="completed")
        job = SandboxJob(id="wait-job", workspace_id="wait-w", owner_user_id="u", chat_session_id="wait-s",
                         status="RUNNING", claim_token="live", worker_lease_until=utc_now() + timedelta(minutes=5))
        part = MessagePartRecord(id="wait-part", workspace_id="wait-w", message_version_id="wait-v", ordinal=1,
                                 part_type="tool_call", status="completed", data={
            "tool_name": "sandbox_get_job", "output": {"status": "completed", "sandbox": True, "summary": {
                "type": "sandbox_status", "data": {"job_id": "wait-job"},
            }},
        })
        db.add_all([message, version, job, part])
        db.commit()
        goal = SimpleNamespace(workspace_id="wait-w", actor_id="u", session_id="wait-s")
        yield db, goal, message, job, part, version
    engine.dispose()


@pytest.mark.parametrize("mutation", ["workspace", "owner", "session", "message_workspace", "message_session",
                                      "failed_tool", "unrelated_tool", "untrusted_output", "old_version"])
def test_wait_handles_require_current_scoped_authoritative_tool_records(wait_env, mutation):
    db, goal, message, job, part, _ = wait_env
    if mutation == "workspace":
        job.workspace_id = "another-workspace"
    elif mutation == "owner":
        job.owner_user_id = "another-user"
    elif mutation == "session":
        job.chat_session_id = "another-chat"
    elif mutation == "message_workspace":
        message.workspace_id = "another-workspace"
    elif mutation == "message_session":
        message.session_id = "another-chat"
    elif mutation == "failed_tool":
        part.status = "failed"
    elif mutation == "unrelated_tool":
        part.data = {**part.data, "tool_name": "search_web"}
    elif mutation == "untrusted_output":
        part.data = {**part.data, "output": {**part.data["output"], "sandbox": False}}
    else:
        message.version += 1
    db.commit()
    assert collect_wait_handles(db, goal, message) == []


def test_goal_prose_and_arbitrary_stdout_cannot_create_wait_handles(wait_env):
    db, goal, message, _, part, _ = wait_env
    part.data = {"tool_name": "sandbox_get_job", "output": {"status": "completed", "sandbox": True}}
    message.content = 'Waiting on {"job_id":"wait-job", "status":"RUNNING"}'
    db.commit()
    assert collect_wait_handles(db, goal, message) == []


@pytest.mark.parametrize("status,observation", [
    ("QUEUED", "active"), ("STARTING", "active"), ("RUNNING", "active"),
    ("SUCCEEDED", "terminal"), ("FAILED", "terminal"), ("CANCELLED", "terminal"),
    ("EXPIRED", "terminal"), ("PARTIAL", "terminal"), ("PAUSED", "blocked"), ("UNKNOWN", "unconfirmed"),
])
def test_wait_observation_uses_authoritative_job_states(wait_env, status, observation):
    db, goal, _, job, _, _ = wait_env
    job.status = status
    db.commit()
    observed = observe_wait_handles(db, goal, [{"job_id": job.id}])
    assert observed == [{"job_id": job.id, "status": status, "observation": observation}]


@pytest.mark.parametrize("lease,expected", [
    (None, "unconfirmed"), ("expired", "unconfirmed"), ("naive_future", "active"), ("offset_future", "active"),
])
def test_wait_observation_checks_worker_lease_without_discarding_timezones(monkeypatch, lease, expected):
    from app.services import chat_goal_waits

    future = utc_now() + timedelta(minutes=1)
    until = {
        None: None, "expired": utc_now() - timedelta(seconds=1),
        "naive_future": future.replace(tzinfo=None),
        "offset_future": future.astimezone(timezone(timedelta(hours=-8))),
    }[lease]
    job = SimpleNamespace(status="RUNNING", claim_token="live", worker_lease_until=until)
    monkeypatch.setattr(chat_goal_waits, "_scoped_job", lambda *args: job)
    observed = observe_wait_handles(None, None, [{"job_id": "wait-job"}])
    assert observed[0]["observation"] == expected


def test_a_missing_or_out_of_scope_handle_never_leaks_job_state(wait_env):
    db, goal, _, job, _, _ = wait_env
    job.owner_user_id = "another-user"
    db.commit()
    assert observe_wait_handles(db, goal, [{"job_id": job.id}]) == [
        {"job_id": job.id, "status": "MISSING", "observation": "terminal"},
    ]


def test_subagent_wait_is_bound_to_the_observed_execution_not_a_future_retry(wait_env):
    db, goal, message, job, part, _ = wait_env
    task = SandboxAgentTask(id="wait-task", workspace_id=goal.workspace_id, owner_user_id=goal.actor_id,
                            task_id="stable-child", chat_session_id=goal.session_id, latest_job_id=job.id)
    db.add(task)
    part.data = {"tool_name": "sandbox_subagent_status", "output": {
        "status": "completed", "sandbox": True, "summary": {"type": "subagent_task", "data": {"task_id": task.task_id}},
    }}
    db.commit()
    handles = collect_wait_handles(db, goal, message)
    assert handles == [{"job_id": job.id, "subagent_id": task.task_id}]
    task.latest_job_id = "later-execution"
    job.status = "FAILED"
    db.commit()
    observed = observe_wait_handles(db, goal, handles)
    assert observed[0]["job_id"] == job.id and observed[0]["status"] == "FAILED"
