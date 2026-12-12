"""Real HTTP/service regressions for durable multi-agent execution."""
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import func, select, update

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.core.errors import AppError
from app.domain.models import ChatSession, SandboxAgentTask, SandboxJob, utc_now
from app.domain.schemas.sandbox import SandboxAgentSubagentRequest, SandboxAgentSubagentRetryRequest
from app.providers.ports.model import ProviderChatMessage, ProviderStreamEvent
from app.services.managed_agent_session import DelegatedProvider, SessionControl
from app.services.sandbox import SandboxAgentWorkspaceService
from app.services.sandbox_scheduler import MAX_JOB_ATTEMPTS, SandboxSchedulerService


@pytest.fixture(scope="module")
def client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.api.routers import auth, chat, sandbox
    from app.core.database import init_database
    from app.core.errors import install_error_handlers

    init_database()
    app = FastAPI()
    install_error_handlers(app)
    for router in (auth.router, chat.router, sandbox.router):
        app.include_router(router, prefix="/api/v1")
    with TestClient(app, raise_server_exceptions=False) as transport:
        yield transport


@pytest.fixture
def context(client, register_user, auth_headers):
    token, workspace, *_ = register_user("multiagent")
    headers = auth_headers(token, workspace)
    actor = client.get("/api/v1/auth/me", headers=headers).json()["id"]
    parent = client.post("/api/v1/sessions", headers=headers, json={"title": "multi-agent"}).json()["id"]
    yield SimpleNamespace(headers=headers, workspace=workspace, actor=actor, parent=parent)
    with SessionLocal() as db:
        db.execute(update(SandboxJob).where(SandboxJob.workspace_id == workspace,
            SandboxJob.status.in_(("QUEUED", "STARTING", "RUNNING", "PAUSED"))).values(status="CANCELLED"))
        db.commit()


def add_task(context, *, status="QUEUED", checkpoint=None, key="task"):
    with SessionLocal() as db:
        task = SandboxAgentTask(workspace_id=context.workspace, owner_user_id=context.actor,
            chat_session_id=context.parent, task_id=key, title=key, role_key="reason", status=status,
            spec_json={"objective": "ORIGINAL_INSTRUCTION", "requirement_version": 1,
                       "execution_lane": "model_network"})
        db.add(task)
        db.flush()
        job = SandboxJob(workspace_id=context.workspace, owner_user_id=context.actor,
            chat_session_id=context.parent, kind="subagent", status=status,
            attempt=0 if status == "QUEUED" else 1,
            payload_json={"task_id": task.id, "role_key": "reason", "tools": [],
                "execution_lane": "model_network", "prompt": "ORIGINAL_INSTRUCTION",
                "requirement_version": 1, "_resume_checkpoint": checkpoint})
        db.add(job)
        db.flush()
        task.latest_job_id = job.id
        db.commit()
        return task.id, job.id


def test_task_card_cancel_uses_owned_task_chat(client, context):
    task_id, job_id = add_task(context)
    response = client.post("/api/v1/sandbox/agent-tasks/task/cancel", headers=context.headers, json={})
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "CANCELLED"
    with SessionLocal() as db:
        assert db.get(SandboxAgentTask, task_id).status == db.get(SandboxJob, job_id).status == "CANCELLED"


def test_task_card_retry_accepts_actual_frontend_payload(client, context):
    task_id, old_job_id = add_task(context, status="FAILED")
    response = client.post("/api/v1/sandbox/agent-tasks/task/retry", headers=context.headers,
        json={"scope": "same", "note": "frontend retry"})
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "QUEUED"
    assert response.json()["latest_job_id"] != old_job_id


@pytest.mark.parametrize("operation", ["cancel", "retry"])
def test_task_card_controls_do_not_cross_owner_boundary(client, context, register_user, auth_headers, operation):
    task_id, _ = add_task(context, status="FAILED")
    token, workspace, *_ = register_user("foreign-agent")
    response = client.post(f"/api/v1/sandbox/agent-tasks/task/{operation}",
        headers=auth_headers(token, workspace), json={"scope": "same"})
    assert response.status_code == 404, response.text
    with SessionLocal() as db:
        assert db.get(SandboxAgentTask, task_id).status == "FAILED"


def test_queue_full_does_not_commit_a_task_without_a_job(context):
    settings = get_settings().model_copy(update={"sandbox_default_queue_depth_per_user": 1})
    request = SandboxAgentSubagentRequest(chat_session_id=context.parent, prompt="answer",
        role_key="reason", tools=[], idempotency_key="queue-atomic-create")
    with SessionLocal() as db:
        blocker = SandboxJob(workspace_id=context.workspace, owner_user_id=context.actor,
            chat_session_id=context.parent, kind="agent_command", status="QUEUED", payload_json={})
        db.add(blocker)
        db.commit()
        blocker_id = blocker.id
        service = SandboxAgentWorkspaceService(db, context.workspace, context.actor, settings)
        with pytest.raises(AppError) as error:
            service.toolkit_subagent(request)
        assert error.value.code == "sandbox_queue_depth_exceeded"
    with SessionLocal() as db:
        assert db.scalar(select(func.count()).select_from(SandboxAgentTask).where(
            SandboxAgentTask.chat_session_id == context.parent)) == 0
        db.get(SandboxJob, blocker_id).status = "CANCELLED"
        db.commit()
        result = SandboxAgentWorkspaceService(db, context.workspace, context.actor, settings).toolkit_subagent(request)
        assert result["job_id"] and result["agent_session_id"]
        child = db.get(ChatSession, result["agent_session_id"])
        assert child.parent_session_id == context.parent


def test_child_binding_failure_rolls_back_task_and_job(context, monkeypatch):
    def fail(*_args, **_kwargs):
        raise RuntimeError("injected child binding failure")
    monkeypatch.setattr("app.services.managed_agent_session.ensure_child_session", fail)
    with SessionLocal() as db:
        service = SandboxAgentWorkspaceService(db, context.workspace, context.actor, get_settings())
        with pytest.raises(RuntimeError, match="binding failure"):
            service.toolkit_subagent(SandboxAgentSubagentRequest(chat_session_id=context.parent,
                prompt="atomic creation", role_key="reason", tools=[]))
    with SessionLocal() as db:
        assert not db.scalar(select(SandboxAgentTask.id).where(SandboxAgentTask.chat_session_id == context.parent))
        assert not db.scalar(select(SandboxJob.id).where(SandboxJob.chat_session_id == context.parent))


def test_legacy_task_without_job_can_be_repaired_by_idempotent_replay(context):
    import hashlib

    key = "legacy-orphan-task"
    public_id = "sa_" + hashlib.sha256(key.encode()).hexdigest()[:16]
    with SessionLocal() as db:
        task = SandboxAgentTask(workspace_id=context.workspace, owner_user_id=context.actor,
            chat_session_id=context.parent, task_id=public_id, role_key="reason", status="QUEUED",
            spec_json={"objective": "repair", "execution_lane": "model_network"})
        db.add(task)
        db.commit()
        identity = task.id
        result = SandboxAgentWorkspaceService(db, context.workspace, context.actor, get_settings()).toolkit_subagent(
            SandboxAgentSubagentRequest(chat_session_id=context.parent, prompt="repair", role_key="reason",
                tools=[], idempotency_key=key))
        assert result["job_id"] and result["agent_session_id"]
        assert db.get(SandboxAgentTask, identity).latest_job_id == result["job_id"]


def test_cancel_before_execution_can_be_retried_repeatedly(client, context):
    add_task(context, status="FAILED")
    identities = set()
    for _ in range(3):
        response = client.post("/api/v1/sandbox/agent-tasks/task/retry", headers=context.headers,
            json={"scope": "same"})
        assert response.status_code == 200, response.text
        assert response.json()["status"] == "QUEUED"
        identities.add(response.json()["latest_job_id"])
        response = client.post("/api/v1/sandbox/agent-tasks/task/cancel", headers=context.headers, json={})
        assert response.status_code == 200 and response.json()["status"] == "CANCELLED"
    assert len(identities) == 3


def test_scoped_retry_sends_revised_instruction_without_replaying_pending_tools(context):
    checkpoint = {"requirement_version": 1, "messages": [
        {"role": "user", "content": "ORIGINAL_INSTRUCTION"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "old-pending", "type": "function",
            "function": {"name": "sandbox_write_file", "arguments": '{"path":"old.txt","content":"old"}'}}]}],
        "completed_operations": {"already-done": {"result": "retained"}}}
    task_id, _ = add_task(context, status="PARTIAL", checkpoint=checkpoint)
    provider = SimpleNamespace(remote_capability=False, last_usage={})
    received = []
    def stream(messages, **_options):
        received.extend(messages)
        yield ProviderStreamEvent("text_delta", content="revised")
        yield ProviderStreamEvent("completed", finish_reason="stop")
    provider.stream_chat = stream
    with SessionLocal() as db:
        service = SandboxAgentWorkspaceService(db, context.workspace, context.actor, get_settings())
        service.toolkit_subagent_retry(SandboxAgentSubagentRetryRequest(chat_session_id=context.parent,
            subagent_id="task", scope="scoped", prompt_override="REVISED_INSTRUCTION"))
        task = db.get(SandboxAgentTask, task_id)
        job = db.get(SandboxJob, task.latest_job_id)
        control = SessionControl(db, task, job, lambda _: None, lambda *_: None)
        events = list(DelegatedProvider(provider, control).stream_chat([
            ProviderChatMessage(role="user", content=control.prompt())]))
        assert any("REVISED_INSTRUCTION" in str(message.content) for message in received)
        assert not any(event.type == "tool_calls" for event in events)
        assert control.state["completed_operations"]["already-done"]["result"] == "retained"


def test_quota_wait_does_not_consume_execution_attempts(context, monkeypatch):
    _, blocker_id = add_task(context, status="RUNNING", key="blocker")
    task_id, job_id = add_task(context)
    settings = get_settings().model_copy(update={"sandbox_subagent_max_concurrent_chat": 1})
    execute = Mock()
    monkeypatch.setattr("app.services.sandbox_agent_executor.execute_subagent_job", execute)
    with SessionLocal() as db:
        service = SandboxSchedulerService(db, settings)
        job = db.get(SandboxJob, job_id)
        for _ in range(MAX_JOB_ATTEMPTS + 2):
            job.status, job.attempt = "STARTING", job.attempt + 1
            db.commit()
            service._run_job(job)
            assert job.status == "QUEUED"
            assert job.attempt == 0
        execute.assert_not_called()
        assert db.get(SandboxAgentTask, task_id).status == "QUEUED"


def test_expired_claims_invalidate_old_and_duplicate_callbacks(context, monkeypatch):
    from app.services import sandbox_scheduler as scheduler

    _, job_id = add_task(context)
    callbacks, executed = [], []
    monkeypatch.setattr(scheduler, "_get_executor", lambda _: SimpleNamespace(
        submit=lambda function, *args: callbacks.append((function, args))))
    with SessionLocal() as db:
        service = SandboxSchedulerService(db, get_settings())
        service.schedule_once()
        job = db.get(SandboxJob, job_id)
        first_token = job.claim_token
        job.worker_lease_until = utc_now() - timedelta(seconds=1)
        db.commit()
        service.schedule_once()
        db.refresh(job)
        assert job.claim_token != first_token
    def execute(self, job):
        executed.append(job.id)
        self._finish(job, "SUCCEEDED", None)
    monkeypatch.setattr(SandboxSchedulerService, "_execute_job", execute)
    own_callbacks = [(function, args) for function, args in callbacks if args[0] == job_id]
    assert len(own_callbacks) == 2
    for function, args in [*own_callbacks, own_callbacks[-1]]:
        function(*args)
    assert executed == [job_id]


def test_waiting_claims_cannot_deadlock_each_others_quota(context, monkeypatch):
    from app.services.sandbox_agent_executor import SubagentRunOutcome

    add_task(context, status="STARTING", key="other-claim")
    task_id, job_id = add_task(context, status="STARTING")
    settings = get_settings().model_copy(update={"sandbox_subagent_max_concurrent_chat": 1})
    execute = Mock(return_value=SubagentRunOutcome(status="SUCCEEDED", event_type="succeeded",
        summary="done", deliverables={}, error_class=None, error_message=None, attempt_record={}))
    monkeypatch.setattr("app.services.sandbox_agent_executor.execute_subagent_job", execute)
    with SessionLocal() as db:
        SandboxSchedulerService(db, settings)._execute_subagent(db.get(SandboxJob, job_id))
        assert db.get(SandboxAgentTask, task_id).status == "SUCCEEDED"
        execute.assert_called_once()


@pytest.mark.parametrize("mode,expected", [
    ("checkpoint", "QUEUED"), ("legacy", "QUEUED"), ("cancel", "CANCELLED"),
    ("pause", "PAUSED"), ("uncertain", "PARTIAL"), ("exhausted", "FAILED"),
])
def test_abandoned_workers_recover_without_repeating_uncertain_effects(context, mode, expected):
    checkpoint = {"requirement_version": 1, "messages": [{"role": "user", "content": "answer"}],
        "completed_operations": {"saved": {"result": "retained"}}}
    if mode == "uncertain":
        checkpoint["inflight_call_id"] = "possibly-executed-write"
    task_id, job_id = add_task(context, status="RUNNING", checkpoint=checkpoint)
    with SessionLocal() as db:
        task, job = db.get(SandboxAgentTask, task_id), db.get(SandboxJob, job_id)
        job.claim_token = None if mode == "legacy" else "dead-worker"
        job.worker_lease_until = None if mode == "legacy" else utc_now() - timedelta(seconds=1)
        job.updated_at = utc_now() - timedelta(days=1)
        if mode == "cancel":
            job.cancel_requested = True
        if mode == "pause":
            task.spec_json = {**task.spec_json, "pause_requested": True}
        if mode == "exhausted":
            job.attempt = MAX_JOB_ATTEMPTS
        db.commit()
    with SessionLocal() as db:
        service = SandboxSchedulerService(db, get_settings())
        assert service._recover_stale_starting_jobs(utc_now()) >= 1
        job, task = db.get(SandboxJob, job_id), db.get(SandboxAgentTask, task_id)
        assert job.status == task.status == expected
        assert job.claim_token is None and job.worker_lease_until is None
        assert job.payload_json["_resume_checkpoint"] == checkpoint
        assert service._recover_stale_starting_jobs(utc_now()) == 0


def test_live_lease_is_renewed_and_never_recovered(context, monkeypatch):
    from app.services import sandbox_scheduler as scheduler

    _, job_id = add_task(context, status="RUNNING")
    with SessionLocal() as db:
        job = db.get(SandboxJob, job_id)
        job.claim_token, job.worker_lease_until = "live-worker", utc_now() + timedelta(seconds=3)
        job.available_at = utc_now() - timedelta(days=1)
        db.commit()
    monkeypatch.setattr(scheduler, "WORKER_HEARTBEAT_SECONDS", 0.02)
    with scheduler._worker_heartbeat(job_id, "live-worker", get_settings()):
        deadline = time.monotonic() + 3
        while True:
            with SessionLocal() as db:
                remaining = db.scalar(select(SandboxJob.worker_lease_until).where(SandboxJob.id == job_id))
            if remaining.replace(tzinfo=utc_now().tzinfo) > utc_now() + timedelta(seconds=30):
                break
            assert time.monotonic() < deadline, "worker lease did not renew"
            time.sleep(0.01)
        with SessionLocal() as db:
            assert SandboxSchedulerService(db, get_settings())._recover_stale_starting_jobs(utc_now()) == 0
    with SessionLocal() as db:
        service = SandboxSchedulerService(db, get_settings())
        assert not service._renew_worker_lease(job_id, "obsolete-worker")
        job = db.get(SandboxJob, job_id)
        job.worker_lease_until = utc_now() - timedelta(seconds=1)
        db.commit()
        assert not service._renew_worker_lease(job_id, "live-worker")


def test_superseded_worker_cannot_overwrite_new_owner(context):
    from app.services.sandbox_scheduler import JobOwnershipLost

    task_id, job_id = add_task(context, status="RUNNING")
    with SessionLocal() as db:
        job = db.get(SandboxJob, job_id)
        job.claim_token, job.worker_lease_until = "new-worker", utc_now() + timedelta(minutes=1)
        db.commit()
        stale = SandboxSchedulerService(db, get_settings())
        stale._claim_token = "old-worker"
        with pytest.raises(JobOwnershipLost):
            stale._finish(job, "FAILED", "old worker error")
        assert db.get(SandboxJob, job_id).status == db.get(SandboxAgentTask, task_id).status == "RUNNING"


def test_old_job_failure_does_not_fail_the_tasks_new_attempt(context):
    task_id, old_job_id = add_task(context, status="RUNNING")
    with SessionLocal() as db:
        task = db.get(SandboxAgentTask, task_id)
        new_job = SandboxJob(workspace_id=context.workspace, owner_user_id=context.actor,
            chat_session_id=context.parent, kind="subagent", status="RUNNING", payload_json={"task_id": task_id})
        db.add(new_job)
        db.flush()
        task.latest_job_id = new_job.id
        db.commit()
        SandboxSchedulerService(db, get_settings())._finish(db.get(SandboxJob, old_job_id), "FAILED", "stale worker")
        assert task.status == new_job.status == "RUNNING"


def test_uncertain_tool_can_be_inspected_through_explicit_human_takeover(client, context, monkeypatch):
    from app.api.routers import chat as chat_router
    from app.services import chat_service_factory as factory
    from app.services.chat import ChatService
    from app.services.managed_agent_session import control_child_session

    checkpoint = {"requirement_version": 1, "inflight_call_id": "uncertain", "messages": [
        {"role": "user", "content": "original task"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "uncertain", "type": "function",
            "function": {"name": "get_current_time", "arguments": "{}"}}]}]}
    task_id, job_id = add_task(context, status="PARTIAL", checkpoint=checkpoint)
    seen = []
    class Provider:
        available = supports_structured_chat = supports_agent_tools = True
        remote_capability = False
        provider_id, model_id, thinking_mode, search_route = "audit", "audit", "off", "disabled"
        actual_reasoning_effort = None
        last_usage = {}
        def stream_chat(self, messages, **_options):
            seen.extend(messages)
            yield ProviderStreamEvent("text_delta", content="Inspect the interrupted operation before continuing")
            yield ProviderStreamEvent("completed", finish_reason="stop")
    def build(db, workspace_context, settings, **_options):
        return ChatService(db, workspace_context.workspace_id, workspace_context.principal.user_id, Provider(),
            agent_tool_runtime=factory.build_agent_tool_runtime(db, workspace_context, settings),
            settings=settings, retry_delays=(0,), retry_jitter_ratio=0)
    monkeypatch.setattr(chat_router, "service", build)
    with SessionLocal() as db:
        result = control_child_session(db, get_settings(), db.get(SandboxAgentTask, task_id), "takeover")
    response = client.post(f'/api/v1/sessions/{result["agent_session_id"]}/messages/stream', headers=context.headers,
        json={"content": "Inspect the interrupted tool's actual effects first", "agent_mode": True})
    assert response.status_code == 200 and "message.completed" in response.text, response.text[-1000:]
    assert any('"status":"unknown"' in str(message.content) for message in seen if message.role == "tool")
    with SessionLocal() as db:
        saved = db.get(SandboxJob, job_id).payload_json["_resume_checkpoint"]
        assert saved["inflight_call_id"] is None
        assert saved["uncertain_operations"] == {"uncertain": "user_takeover"}


@pytest.mark.parametrize("recover", [False, True])
def test_real_parallel_children_complete_and_return_results_to_parent(client, context, monkeypatch, recover):
    from app.domain.models import Message, SandboxAgentEvent
    from app.domain.schemas.sandbox import SandboxAgentSubagentWaitRequest
    from app.services import chat_service_factory as factory, sandbox_scheduler as scheduler
    from app.services.chat import ChatService
    from app.services.managed_agent_session import control_child_session
    from app.services import sandbox_agent_executor

    providers = []
    class Provider:
        available = supports_structured_chat = supports_agent_tools = True
        remote_capability = False
        provider_id, model_id, thinking_mode, search_route = "audit", "audit", "off", "disabled"
        actual_reasoning_effort = None
        last_usage = {}
        def __init__(self):
            self.calls = 0
        def stream_chat(self, messages, **_options):
            self.calls += 1
            if not any(message.role == "tool" for message in messages):
                yield ProviderStreamEvent("tool_calls", tool_calls=[{"id": "clock", "type": "function",
                    "function": {"name": "get_current_time", "arguments": "{}"}}])
                yield ProviderStreamEvent("completed", finish_reason="tool_calls")
            else:
                yield ProviderStreamEvent("text_delta", content="Verified child result")
                yield ProviderStreamEvent("completed", finish_reason="stop")
    def build(db, *, workspace_context, settings, **_options):
        provider = Provider()
        providers.append(provider)
        return ChatService(db, workspace_context.workspace_id, workspace_context.principal.user_id,
            provider, agent_tool_runtime=factory.build_agent_tool_runtime(db, workspace_context, settings),
            settings=settings, retry_delays=(0,), retry_jitter_ratio=0)
    monkeypatch.setattr(factory, "build_chat_service", build)
    settings = get_settings()
    with SessionLocal() as db:
        service = SandboxAgentWorkspaceService(db, context.workspace, context.actor, settings)
        tasks = [service.toolkit_subagent(SandboxAgentSubagentRequest(chat_session_id=context.parent,
            prompt=f"Independent task {index}", title=f"Child {index}", role_key="reason", tools=[]))
            for index in range(2)]
        first = db.scalar(select(SandboxAgentTask).where(SandboxAgentTask.task_id == tasks[0]["task_id"]))
        assert control_child_session(db, settings, first, "pause")["status"] == "paused"
        assert control_child_session(db, settings, first, "resume")["status"] == "queued"
    real_execute = sandbox_agent_executor.execute_subagent_job
    crashed = False
    def execute_with_exit(*args, **kwargs):
        nonlocal crashed
        outcome = real_execute(*args, **kwargs)
        if recover and not crashed and args[2].task_id == tasks[0]["task_id"]:
            crashed = True
            raise SystemExit("injected worker exit before outcome commit")
        return outcome
    monkeypatch.setattr(sandbox_agent_executor, "execute_subagent_job", execute_with_exit)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = []
        def submit(function, *args):
            future = pool.submit(function, *args)
            futures.append(future)
            return future
        monkeypatch.setattr(scheduler, "_get_executor", lambda _: SimpleNamespace(submit=submit))
        with SessionLocal() as db:
            SandboxSchedulerService(db, settings).schedule_once()
        for future in list(futures):
            try:
                future.result(timeout=30)
            except SystemExit:
                assert recover
        if recover:
            assert crashed
            with SessionLocal() as db:
                task = db.scalar(select(SandboxAgentTask).where(SandboxAgentTask.task_id == tasks[0]["task_id"]))
                job = db.get(SandboxJob, task.latest_job_id)
                assert job.status == "RUNNING"
                assert job.payload_json["_resume_checkpoint"]["tool_calls_total"] == 1
                job.worker_lease_until = utc_now() - timedelta(seconds=1)
                db.commit()
                SandboxSchedulerService(db, settings).schedule_once()
            for future in futures[2:]:
                future.result(timeout=30)
    with SessionLocal() as db:
        result = SandboxAgentWorkspaceService(db, context.workspace, context.actor, settings).toolkit_subagent_wait(
            SandboxAgentSubagentWaitRequest(chat_session_id=context.parent,
                subagent_ids=[task["task_id"] for task in tasks], timeout_ms=1000))
        assert all(task["status"] == "succeeded" for task in result["tasks"]), result
        for created in tasks:
            task = db.scalar(select(SandboxAgentTask).where(SandboxAgentTask.task_id == created["task_id"]))
            job = db.get(SandboxJob, task.latest_job_id)
            assert job.status == "SUCCEEDED" and job.claim_token is None
            assert task.attempts_json[-1]["tool_calls"] == 1
            assert task.deliverables_json["agent_result"]["short_answer"] == "Verified child result"
            messages = list(db.scalars(select(Message).where(Message.session_id == created["agent_session_id"])))
            assert any(message.role == "assistant" and message.status == "completed" for message in messages)
            events = list(db.scalars(select(SandboxAgentEvent).where(SandboxAgentEvent.task_id == task.id)))
            assert len({event.seq for event in events}) == len(events)
            response = client.get(f'/api/v1/sandbox/agent-tasks/{task.task_id}', headers=context.headers)
            assert response.status_code == 200 and response.json()["status"] == "SUCCEEDED"
    assert sorted(provider.calls for provider in providers) == ([1, 2, 2] if recover else [2, 2])
