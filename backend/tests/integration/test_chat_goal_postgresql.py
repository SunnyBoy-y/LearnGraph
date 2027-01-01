"""Opt-in real PostgreSQL concurrency checks; never adopt an existing server."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import hashlib
import os
import threading
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select, text
from sqlalchemy.engine import URL
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import sessionmaker

from app.core.database import Base
from app.core.database_routing import install_postgres_writer_order, postgres_engine
from app.core.migrations.chat_goal_checkpoint import apply_chat_goal_checkpoint
from app.domain.models import ChatGoalRun, ChatSession, DurableJob, Message, MessagePartRecord, MessageSubmission, MessageVersion, SandboxJob, Workspace, utc_now
from app.domain.schemas.chat_goals import ChatGoalControl, ChatGoalVerdict
from app.domain.task_reliability_models import DurableJobAttempt
from app.domain.queued_turn_models import QueuedChatTurn
from app.services import chat_goals
from app.services.durable_queue import CHAT_GOAL_JOB_KIND, DurableQueue

pytestmark = pytest.mark.integration


@pytest.fixture(scope="module")
def owned_postgres():
    if os.environ.get("LEARNGRAPH_TEST_CHAT_GOAL_POSTGRES") != "1":
        pytest.skip("opt in with LEARNGRAPH_TEST_CHAT_GOAL_POSTGRES=1; creates a private PostgreSQL fixture")
    import docker
    from docker_test_safety import OWNER, endpoint, owned_container

    client = docker.from_env()
    owner = uuid4().hex
    project = "lg-pg-maintenance-" + uuid4().hex[:10]
    labels = {OWNER: owner, "com.docker.compose.project": project}
    network = volume = container = None
    password = uuid4().hex

    def check_labels(resource, *, container_resource=False):
        resource.reload()
        actual = resource.attrs["Config"].get("Labels", {}) if container_resource else resource.attrs.get("Labels", {})
        if any(actual.get(key) != value for key, value in labels.items()):
            raise RuntimeError("Refusing to adopt or remove a foreign Docker resource")

    try:
        image = client.images.get("postgres:18-alpine")
        if "/var/lib/postgresql" not in (image.attrs["Config"].get("Volumes") or {}):
            raise RuntimeError("Unsupported PostgreSQL fixture volume layout")
        network = client.networks.create(project + "_default", labels=labels, internal=False)
        volume = client.volumes.create(project + "_postgres", labels=labels)
        check_labels(network)
        check_labels(volume)
        container = client.containers.run(
            image.id, name=project + "-postgres", detach=True, labels=labels,
            network=network.name, volumes={volume.name: {"bind": "/var/lib/postgresql", "mode": "rw"}},
            ports={"5432/tcp": ("127.0.0.1", None)}, mem_limit="256m",
            environment={"POSTGRES_USER": "goal_test", "POSTGRES_PASSWORD": password, "POSTGRES_DB": "migration_test"},
            command=["postgres", "-c", "max_connections=40", "-c", "shared_buffers=32MB"],
        )
        with pytest.MonkeyPatch.context() as patch:
            patch.setenv("LEARNGRAPH_TEST_DOCKER_PROJECT", project)
            patch.setenv("LEARNGRAPH_TEST_DOCKER_OWNER", owner)
            patch.setenv("LEARNGRAPH_TEST_POSTGRES_CONTAINER", container.id)
            attrs = owned_container(container.id)
            port = int(attrs["NetworkSettings"]["Ports"]["5432/tcp"][0]["HostPort"])
            url = URL.create("postgresql+psycopg", username="goal_test", password=password,
                             host="127.0.0.1", port=port, database="migration_test")
            endpoint(url.render_as_string(hide_password=False), "LEARNGRAPH_TEST_POSTGRES_CONTAINER", postgres=True)
            deadline = time.monotonic() + 60
            probe = postgres_engine(url)
            try:
                while time.monotonic() < deadline:
                    try:
                        with probe.connect() as connection:
                            assert connection.exec_driver_sql("SELECT 1").scalar_one() == 1
                        break
                    except DBAPIError:
                        container.reload()
                        if container.status in {"exited", "dead"}:
                            raise RuntimeError("Owned PostgreSQL fixture exited before readiness")
                        time.sleep(0.2)
                else:
                    raise RuntimeError("Owned PostgreSQL fixture did not become ready over its published test port")
            finally:
                probe.dispose()
            yield url
            owned_container(container.id)
    finally:
        if container is not None:
            with pytest.MonkeyPatch.context() as patch:
                patch.setenv("LEARNGRAPH_TEST_DOCKER_PROJECT", project)
                patch.setenv("LEARNGRAPH_TEST_DOCKER_OWNER", owner)
                owned_container(container.id)
                container.remove(force=True)
        if volume is not None:
            check_labels(volume)
            volume.remove()
        if network is not None:
            check_labels(network)
            network.remove()
        client.close()


@pytest.fixture(params=[False, True], ids=["native", "ordered"])
def pg_goal(owned_postgres, request):
    admin = postgres_engine(owned_postgres)
    schema = "lggoaltest_" + uuid4().hex
    with admin.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
    url = admin.url.update_query_dict({"options": f"-csearch_path={schema},public -cstatement_timeout=10000"})
    engine = postgres_engine(url.render_as_string(hide_password=False))
    if request.param:
        install_postgres_writer_order(engine)
    factory = sessionmaker(engine, expire_on_commit=False)
    tables = [model.__table__ for model in (Workspace, ChatSession, Message, MessageVersion, MessagePartRecord,
                                            MessageSubmission, ChatGoalRun, DurableJob, DurableJobAttempt, SandboxJob, QueuedChatTurn)]
    try:
        Base.metadata.create_all(engine, tables=tables)
        with factory() as db:
            db.add(Workspace(id="pg-workspace", tenant_id="pg-tenant", owner_user_id="pg-actor", name="Goal integration"))
            db.add(ChatSession(id="pg-session", workspace_id="pg-workspace", title="Goal integration", status="active"))
            db.flush()
            job = DurableJob(workspace_id="pg-workspace", kind=CHAT_GOAL_JOB_KIND, payload={"session_id": "pg-session"})
            db.add(job)
            db.flush()
            goal = ChatGoalRun(session_id="pg-session", workspace_id="pg-workspace", id=str(uuid4()), actor_id="pg-actor",
                               job_id=job.id, objective="Verify durable progress", options={"objective": "Verify durable progress"})
            db.add(goal)
            db.commit()
            job_id, goal_id = job.id, goal.id
        yield SimpleNamespace(factory=factory, engine=engine, admin=admin, schema=schema, job_id=job_id, goal_id=goal_id,
                              ordered=request.param)
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA "{schema}" CASCADE')
        admin.dispose()


def _claim(env, worker="pg-worker"):
    with env.factory() as db:
        job = DurableQueue(db, worker_id=worker).claim_next(kind=CHAT_GOAL_JOB_KIND)
        assert job is not None
        db.expunge(job)
        return job


def _completed_reply(env, job, *, index=1):
    with env.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        user = Message(workspace_id=row.workspace_id, session_id=row.session_id, role="user", content=row.objective)
        reply = Message(workspace_id=row.workspace_id, session_id=row.session_id, role="assistant", status="completed", content="Persisted verified output")
        db.add_all([user, reply])
        db.flush()
        version = MessageVersion(workspace_id=row.workspace_id, message_id=reply.id, status="completed")
        db.add(version)
        db.flush()
        key = f"goal:{row.id}:{index}:{job.id}"
        db.add(MessageSubmission(workspace_id=row.workspace_id, session_id=row.session_id, user_message_id=user.id,
            assistant_message_id=reply.id, message_version_id=version.id, status="completed", request_hash="fixture",
            idempotency_key_hash=hashlib.sha256(key.encode()).hexdigest()))
        row.status = "running"
        row.rounds_used, row.last_message_id = index, reply.id
        row.checkpoint = chat_goals._verification_checkpoint(row, index, key, SimpleNamespace(
            assistant_message_id=reply.id, message_version_id=version.id))
        db.commit()
        return reply.id


@pytest.mark.parametrize("change", ["delete_goal", "replace_goal", "archive_session", "delete_session"])
def test_execution_guard_observes_committed_scope_loss_with_a_live_lease(pg_goal, change):
    from app.core.errors import AppError

    job = _claim(pg_goal)
    with pg_goal.factory() as worker:
        row = worker.get(ChatGoalRun, "pg-session")
        row.status = "running"
        worker.commit()
        cached_session = worker.get(ChatSession, row.session_id)
        scope = {"goal_id": row.id, "session_id": row.session_id}
        chat_goals._check_execution_context(worker, job, "pg-worker", **scope)
        with pg_goal.factory() as other:
            current = other.get(ChatGoalRun, row.session_id)
            if change == "delete_goal":
                other.delete(current)
            elif change == "replace_goal":
                current.id, current.job_id = str(uuid4()), str(uuid4())
            elif change == "archive_session":
                other.get(ChatSession, row.session_id).status = "archived"
            else:
                other.delete(other.get(ChatSession, row.session_id))
            other.commit()
        # Cached ORM state and a valid lease are insufficient authority for a new dispatch.
        assert row.id == scope["goal_id"] and cached_session.status == "active"
        chat_goals._check_execution_lease(worker, job, "pg-worker")
        with pytest.raises(AppError) as error:
            chat_goals._check_execution_context(worker, job, "pg-worker", **scope)
        assert error.value.code == "chat_goal_context_lost"


@pytest.mark.parametrize("change", ["deleted", "replacement", "same_scope"])
def test_late_round_failure_rechecks_scope_before_capturing_recovery(pg_goal, monkeypatch, change):
    job = _claim(pg_goal)
    builds, executions = [], []
    replacement_id, replacement_job = str(uuid4()), str(uuid4())
    monkeypatch.setattr(chat_goals, "SessionLocal", pg_goal.factory)
    monkeypatch.setattr(chat_goals, "_actor_context", lambda *args: object())
    monkeypatch.setattr(chat_goals, "acquire_agent_stream_slot", lambda: SimpleNamespace(release=lambda: None))

    def fail_in_flight(*args, **kwargs):
        executions.append(True)
        with pg_goal.factory() as other:
            if change == "deleted":
                other.delete(other.get(ChatSession, "pg-session"))
            elif change == "replacement":
                current = other.get(ChatGoalRun, "pg-session")
                current.id, current.job_id, current.status = replacement_id, replacement_job, "queued"
                current.objective, current.options = "Replacement goal", {"objective": "Replacement goal"}
                current.checkpoint = {"replacement_only": True}
                other.add(DurableJob(id=replacement_job, workspace_id="pg-workspace", kind=CHAT_GOAL_JOB_KIND,
                                    payload={"session_id": "pg-session"}))
            other.commit()
        raise RuntimeError("Injected execution failure after scope mutation")

    def build(*args, **kwargs):
        assert kwargs.get("agent_mode", True), "An unfinished work round must not reach verification"
        builds.append(True)
        return SimpleNamespace(preflight_create_stream=lambda *args, **kwargs: None, create_stream=fail_in_flight)

    monkeypatch.setattr(chat_goals, "build_chat_service", build)
    chat_goals.run_goal_round(job, "pg-worker")
    assert builds == executions == [True]
    with pg_goal.factory() as db:
        original = db.get(DurableJob, job.id)
        current = db.get(ChatGoalRun, "pg-session")
        if change == "deleted":
            assert db.get(ChatSession, "pg-session") is None and current is None
            assert original.status == "completed"
        elif change == "replacement":
            assert current.id == replacement_id and current.job_id == replacement_job and current.status == "queued"
            assert current.objective == "Replacement goal" and current.checkpoint == {"replacement_only": True}
            assert current.rounds_used == 0 and current.last_message_id is None
            assert db.get(DurableJob, replacement_job).status == "queued" and original.status == "completed"
        else:
            assert current.id == pg_goal.goal_id and current.status == original.status == "failed"
            assert current.rounds_used == 0 and current.checkpoint == {}


@pytest.mark.parametrize("source", ["present", "version", "message", "session"])
def test_stream_source_check_does_not_flush_stale_output_or_discard_existing_source(pg_goal, source):
    from sqlalchemy import delete
    from app.services.chat import ChatService

    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    with pg_goal.factory() as worker:
        message = worker.get(Message, message_id)
        version_id = worker.scalar(select(MessageVersion.id).where(MessageVersion.message_id == message_id))
        message.content = "Uncommitted late output"
        checkpoint = lambda: None
        buffered = [{"message_id": message_id}]
        service = ChatService.__new__(ChatService)
        service.db, service.workspace_id = worker, "pg-workspace"
        service._pending_event_snapshots = list(buffered)
        service._stream_checkpoint_fn, service._event_commit_batching, service._event_commit_count = checkpoint, True, 2
        if source != "present":
            with pg_goal.factory() as other:
                other.execute(delete(MessageSubmission).where(MessageSubmission.session_id == "pg-session"))
                other.execute(delete(MessageVersion).where(MessageVersion.id == version_id))
                if source in {"message", "session"}:
                    other.execute(delete(Message).where(Message.id == message_id))
                if source == "session":
                    other.execute(delete(Message).where(Message.session_id == "pg-session"))
                    other.delete(other.get(ChatSession, "pg-session"))
                other.commit()
        assert service._discard_deleted_stream_source("pg-session", message_id, version_id) is (source != "present")
        if source == "present":
            assert worker.is_modified(message) and service._stream_checkpoint_fn is checkpoint
            assert service._pending_event_snapshots == buffered and service._event_commit_batching is True
        else:
            assert not worker.new and not worker.dirty
            assert service._pending_event_snapshots == [] and service._stream_checkpoint_fn is None
            assert service._event_commit_batching is False and service._event_commit_count == 0
        worker.rollback()
    with pg_goal.factory() as db:
        current = db.get(Message, message_id)
        if source in {"present", "version"}:
            assert current.content == "Persisted verified output"
        else:
            assert current is None
        assert (db.get(MessageVersion, version_id) is not None) == (source == "present")


def test_verifier_uses_canonical_parts_and_rechecks_version_in_postgresql(pg_goal):
    from app.core.errors import AppError

    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    prompts, preflights = [], []

    def generate(prompt, *_):
        prompts.append(prompt)
        return {"verdict": "continue", "summary": "Inspect the remaining evidence", "evidence": "", "next_step": "Check receipt"}

    with pg_goal.factory() as db:
        message = db.get(Message, message_id)
        version = db.scalar(select(MessageVersion).where(MessageVersion.message_id == message_id))
        data = {"provider_assistant": {"reasoning_content": "PRIVATE_PROVIDER_STATE", "tool_calls": [
            {"id": "check", "function": {"name": "inspect"}}]},
            "tool_results": [{"tool_call_id": "check", "content": "CANONICAL_PG_RECEIPT"}]}
        message.parts = [{"type": "tool_call", "data": {"output": "STALE_PG_SNAPSHOT"}}]
        db.add(MessagePartRecord(workspace_id="pg-workspace", message_version_id=version.id, ordinal=1,
            part_type="agent_step", status="completed", data=data))
        db.commit()
        chat = SimpleNamespace(db=db, workspace_id="pg-workspace", model_provider=SimpleNamespace(generate_json=generate, last_usage={}),
            _preflight_model_call=lambda *_: preflights.append(True), billing=SimpleNamespace(record_usage=lambda *args, **kwargs: None))
        chat_goals._evaluate(chat, "Verify the original result", "Previous", message)
        assert "CANONICAL_PG_RECEIPT" in prompts[0]
        assert "PRIVATE_PROVIDER_STATE" not in prompts[0] and "STALE_PG_SNAPSHOT" not in prompts[0]
        with pg_goal.factory() as other:
            other.get(Message, message_id).version = 2
            other.commit()
        assert message.version == 1  # Retained identity-map object must not authorize a second stale assessment.
        with pytest.raises(AppError) as error:
            chat_goals._evaluate(chat, "Verify the original result", "Previous", message)
        assert error.value.code == "chat_goal_evidence_unavailable" and len(prompts) == len(preflights) == 1


@pytest.mark.parametrize("change", ["insert", "edit"])
def test_postgresql_input_arriving_during_assessment_rechecks_the_same_reply(pg_goal, monkeypatch, change):
    job = _claim(pg_goal)
    _completed_reply(pg_goal, job)
    assessed = []

    def evaluate(*args):
        assessed.append(args[6])
        if len(assessed) == 1:
            with pg_goal.factory() as other:
                if change == "insert":
                    other.add(Message(workspace_id="pg-workspace", session_id="pg-session", role="user", content="PG_LATE_INPUT"))
                else:
                    original = other.scalar(select(Message).where(Message.workspace_id == "pg-workspace",
                        Message.session_id == "pg-session", Message.role == "user"))
                    original.content = "PG_LATE_INPUT"
                other.commit()
            return ChatGoalVerdict(verdict="completed", summary="Old assessment", evidence="Old reply")
        return ChatGoalVerdict(verdict="continue", summary="Need the extra receipt", evidence="", next_step="Inspect the added requirement")

    def factory(*args, **kwargs):
        assert kwargs.get("agent_mode") is False, "A changed input must not replay completed work"
        return SimpleNamespace()

    monkeypatch.setattr(chat_goals, "SessionLocal", pg_goal.factory)
    monkeypatch.setattr(chat_goals, "_actor_context", lambda *args: SimpleNamespace())
    monkeypatch.setattr(chat_goals, "build_chat_service", factory)
    monkeypatch.setattr(chat_goals, "_evaluate", evaluate)
    chat_goals.run_goal_round(job, "pg-worker")
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == "queued" and row.rounds_used == 1 and row.checkpoint["phase"] == "verification"
        db.get(DurableJob, job.id).available_at = utc_now() - timedelta(seconds=1)
        db.commit()
    chat_goals.run_goal_round(_claim(pg_goal, "pg-input-recheck"), "pg-input-recheck")
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == "queued" and row.rounds_used == 1 and row.checkpoint["phase"] == "ready"
        assert db.scalar(select(func.count()).select_from(Message).where(Message.role == "assistant")) == 1
    assert len(assessed) == 2 and any(message["content"] == "PG_LATE_INPUT" for message in assessed[1]["messages"])


def test_postgresql_card_receipt_keeps_its_source_after_settlement(pg_goal):
    from app.core.errors import AppError
    from app.services.chat_goal_cards import CARD_REFS, card_digest, goal_card_results

    job = _claim(pg_goal)
    card_message_id = _completed_reply(pg_goal, job)
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        version = db.scalar(select(MessageVersion).where(MessageVersion.message_id == card_message_id))
        resource = {"kind": "review", "title": "PG choice", "fields": [], "goal_id": row.id, "goal_job_id": job.id}
        result = {"action": "edit", "values": {"name": "PG_RECORDED_CHOICE"}, "note": ""}
        part = MessagePartRecord(workspace_id=row.workspace_id, message_version_id=version.id, ordinal=1,
            part_type="widget", status="completed", data={"widget": "card.review", "resource": resource,
                "receipt": {"actor_id": row.actor_id, "resumed": True, "digest": "a" * 64, "result": result}})
        db.add(part)
        db.flush()
        ref = {"part_id": part.id, "message_id": card_message_id, "message_version_id": version.id,
            "goal_id": row.id, "actor_id": row.actor_id, "source_job_id": job.id, "resume_job_id": "recorded-resume",
            "receipt_digest": "a" * 64, "definition_digest": card_digest(resource), "result_digest": card_digest(result)}
        row.checkpoint = {**row.checkpoint, CARD_REFS: [ref]}
        db.get(Message, card_message_id).version = 2
        db.add(MessageVersion(workspace_id=row.workspace_id, message_id=card_message_id, version=2, status="completed"))
        db.commit()
        part_id = part.id
    final_message_id = _completed_reply(pg_goal, job, index=2)
    with pg_goal.factory() as db:
        chat_goals._finish(db, DurableQueue(db, worker_id="pg-worker"), job, "pg-session", status="completed",
            summary="Recorded decision retained", used=2, message_id=final_message_id, checkpoint={"phase": "ready"})
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == "completed" and row.checkpoint[CARD_REFS] == [ref]
        source = goal_card_results(db, row)[0]
        assert source["source_version"] == 1 and source["current_version"] == 2
        assert source["result"]["values"]["name"] == "PG_RECORDED_CHOICE"
        assert source["recorded_at"] is None and source["recorded_at_source"] == "unavailable"
        retained = db.get(MessagePartRecord, part_id)
        with pg_goal.factory() as other:
            changed = other.get(MessagePartRecord, part_id)
            changed.data = {**changed.data, "receipt": {**changed.data["receipt"], "result": {
                "action": "approve", "values": {}, "note": "changed"}}}
            other.commit()
        assert retained.data["receipt"]["result"]["action"] == "edit"
        with pytest.raises(AppError) as error:
            goal_card_results(db, row)
        assert error.value.code == "chat_goal_card_source_unavailable"


def test_card_acceptance_serializes_a_concurrent_source_retry(pg_goal, monkeypatch):
    from app.domain.models import AuditEvent
    from app.services import card_actions
    from app.services.card_protocol import CardAction
    from app.services.chat_goal_cards import goal_card_results
    from app.services.chat_goal_inputs import goal_input_snapshot
    from app.services.chat_goal_timing import normalized_time

    Base.metadata.create_all(pg_goal.engine, tables=[AuditEvent.__table__])
    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        version = db.scalar(select(MessageVersion).where(MessageVersion.message_id == message_id))
        part = MessagePartRecord(workspace_id=row.workspace_id, message_version_id=version.id, ordinal=1,
            part_type="widget", status="completed", data={"widget": "card.review", "resource": {
                "kind": "review", "title": "Confirm original version", "fields": [],
                "goal_id": row.id, "goal_job_id": job.id}})
        db.add(part)
        row.status, row.checkpoint = "blocked", {"phase": "ready"}
        db.commit()
        assert DurableQueue(db, worker_id="pg-worker").complete(job)
        part_id = part.id
    locked, release, editor_ready = threading.Event(), threading.Event(), threading.Event()
    pids = {}
    context = SimpleNamespace(workspace_id="pg-workspace", principal=SimpleNamespace(user_id="pg-actor"))
    original_lock = card_actions._lock_action_source

    def hold_source(db, context, record):
        original_lock(db, context, record)
        pids["holder"] = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
        locked.set()
        assert release.wait(timeout=15)

    monkeypatch.setattr(card_actions, "_lock_action_source", hold_source)

    def approve():
        with pg_goal.factory() as db:
            record = card_actions.lookup(db, "pg-workspace", part_id)
            return card_actions.act(db, context, record, CardAction(action="approve", revision=1,
                request_id="pg-source-approval"), queue_enabled=True)

    def retry_source():
        with pg_goal.factory() as db:
            pids["editor"] = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
            editor_ready.set()
            db.get(Message, message_id).version = 2
            db.add(MessageVersion(workspace_id="pg-workspace", message_id=message_id, version=2, status="completed"))
            db.commit()

    with ThreadPoolExecutor(max_workers=2) as executor:
        approval = executor.submit(approve)
        try:
            assert locked.wait(timeout=10)
            editor = executor.submit(retry_source)
            assert editor_ready.wait(timeout=10)
            deadline = time.monotonic() + 5
            with pg_goal.admin.connect() as observer:
                while time.monotonic() < deadline:
                    blocked = observer.execute(text("SELECT :holder = ANY(pg_blocking_pids(CAST(:editor AS integer)))"), pids).scalar_one()
                    observer.rollback()
                    if blocked:
                        break
                    if editor.done():
                        pytest.fail("The source retry passed the held card-acceptance fence")
                    time.sleep(0.02)
                else:
                    pytest.fail("No authoritative lock wait was observed for the source retry")
        finally:
            release.set()
        assert approval.result(timeout=15)["status"] == "recorded"
        editor.result(timeout=15)
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == "queued" and row.rounds_used == 1 and row.job_id != job.id
        assert db.get(Message, message_id).version == 2
        receipt = db.get(MessagePartRecord, part_id).data["receipt"]
        assert receipt["result"]["action"] == "approve"
        assert row.checkpoint["card_receipts"][0]["message_version_id"] == version.id
        recorded = row.checkpoint["card_receipts"][0]["recorded_at"]
        assert recorded == receipt["recorded_at"]
        card = goal_card_results(db, row)[0]
        assert card["recorded_at"] == normalized_time(recorded) and card["recorded_at_source"] == "anchored_server_receipt"
        order = goal_input_snapshot(db, row)["input_order"]
        assert any(event["kind"] == "card_result" and event["part_id"] == part_id
                   and event["stored_at"] == card["recorded_at"] for event in order["events"])
        assert db.scalar(select(func.count()).select_from(AuditEvent).where(
            AuditEvent.resource_id == part_id, AuditEvent.action == "native_card.approve")) == 1


@pytest.mark.parametrize("first", ["settlement", "input"])
@pytest.mark.parametrize("input_kind", ["message", "queued"])
def test_input_publication_and_settlement_share_a_commit_boundary(pg_goal, monkeypatch, first, input_kind):
    from app.services.chat_goal_inputs import goal_input_snapshot

    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    with pg_goal.factory() as db:
        snapshot = goal_input_snapshot(db, db.get(ChatGoalRun, "pg-session"))
    entered, published, publisher_ready = threading.Event(), threading.Event(), threading.Event()
    release = threading.Event()
    pids = {}
    original_cas, original_leased = chat_goals._cas, chat_goals._leased

    def record_finisher(db, claimed, worker):
        pids["settlement"] = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
        entered.set()
        return original_leased(db, claimed, worker)

    def hold_final_write(db, row, **values):
        if first == "settlement" and values.get("status") == "completed":
            published.set()
            assert release.wait(timeout=15)
        return original_cas(db, row, **values)

    monkeypatch.setattr(chat_goals, "_leased", record_finisher)
    monkeypatch.setattr(chat_goals, "_cas", hold_final_write)

    def settle():
        with pg_goal.factory() as db:
            chat_goals._finish(db, DurableQueue(db, worker_id="pg-worker"), job, "pg-session",
                status="completed", summary="Assessed original input", used=1, message_id=message_id,
                checkpoint={"phase": "ready"}, assessed_input_fingerprint=snapshot["fingerprint"],
                assessed_ordering_fingerprint=snapshot["ordering_fingerprint"])

    def publish_input():
        with pg_goal.factory() as db:
            pids["input"] = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
            publisher_ready.set()
            if input_kind == "message":
                db.add(Message(workspace_id="pg-workspace", session_id="pg-session", role="user",
                               status="completed", content="INPUT_AT_COMMIT_BOUNDARY"))
            else:
                db.add(QueuedChatTurn(workspace_id="pg-workspace", session_id="pg-session", created_by="pg-actor",
                    client_request_id="input-at-commit-boundary", status="queued", content="INPUT_AT_COMMIT_BOUNDARY"))
            db.flush()
            if first == "input":
                published.set()
                assert release.wait(timeout=15)
            db.commit()

    with ThreadPoolExecutor(max_workers=2) as executor:
        if first == "settlement":
            leader = executor.submit(settle)
            assert entered.wait(timeout=10)
            assert published.wait(timeout=10)
            follower = executor.submit(publish_input)
            ready, holder, waiter = publisher_ready, "settlement", "input"
        else:
            leader = executor.submit(publish_input)
            assert published.wait(timeout=10)
            follower = executor.submit(settle)
            ready, holder, waiter = entered, "input", "settlement"
        try:
            assert ready.wait(timeout=10)
            deadline = time.monotonic() + 5
            with pg_goal.admin.connect() as observer:
                while time.monotonic() < deadline:
                    blocked = observer.execute(text("SELECT :holder = ANY(pg_blocking_pids(CAST(:waiter AS integer)))"),
                        {"holder": pids[holder], "waiter": pids[waiter]}).scalar_one()
                    observer.rollback()
                    if blocked:
                        break
                    if follower.done():
                        pytest.fail("Input publication crossed the held goal commit boundary")
                    time.sleep(0.02)
                else:
                    pytest.fail("No database lock wait protected the input/settlement boundary")
        finally:
            release.set()
        leader.result(timeout=15)
        follower.result(timeout=15)
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        if first == "settlement":
            assert row.status == "completed" and db.get(DurableJob, job.id).status == "completed"
        else:
            assert row.status == "queued" and row.checkpoint["phase"] == "verification"
            assert db.get(DurableJob, job.id).status == "queued"
        assert row.rounds_used == 1 and row.last_message_id == message_id
        assert db.scalar(select(func.count()).select_from(Message).where(Message.role == "assistant")) == 1


def test_only_one_worker_claims_the_same_ready_goal(pg_goal):
    barrier = threading.Barrier(2)

    def claim(worker):
        with pg_goal.factory() as db:
            barrier.wait(timeout=5)
            job = DurableQueue(db, worker_id=worker).claim_next(kind=CHAT_GOAL_JOB_KIND)
            return job.lease_token if job is not None else None

    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [executor.submit(claim, worker) for worker in ("pg-worker-a", "pg-worker-b")]
        results = [future.result(timeout=15) for future in futures]
    assert sum(token is not None for token in results) == 1
    with pg_goal.factory() as db:
        assert db.scalar(select(func.count()).select_from(DurableJobAttempt)) == 1


def test_expired_owner_cannot_commit_over_a_reclaimed_lease(pg_goal):
    old = _claim(pg_goal, "old-owner")
    with pg_goal.factory() as db:
        db.get(DurableJob, old.id).lease_expires_at = utc_now() - timedelta(seconds=1)
        db.commit()
    current = _claim(pg_goal, "new-owner")
    with pg_goal.factory() as db:
        assert not chat_goals._leased(db, old, "old-owner")
        db.rollback()
        assert not DurableQueue(db, worker_id="old-owner").complete(old)
        assert DurableQueue(db, worker_id="new-owner").complete(current)


def test_checkpoint_and_queue_completion_commit_together(pg_goal):
    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    with pg_goal.factory() as db:
        chat_goals._finish(db, DurableQueue(db, worker_id="pg-worker"), job, "pg-session", status="completed",
                           summary="Verified", used=1, message_id=message_id,
                           checkpoint={"phase": "ready", "last_verified_round": 1})
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == "completed" and row.rounds_used == 1 and row.last_message_id == message_id
        assert db.get(DurableJob, job.id).status == "completed"
        assert db.get(DurableJobAttempt, job.lease_token).outcome == "succeeded"


@pytest.mark.parametrize("action,expected", [("pause", "paused"), ("clear", "cleared")])
def test_control_racing_a_ready_checkpoint_is_not_lost(pg_goal, monkeypatch, action, expected):
    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    read = threading.Event()
    release = threading.Event()
    original = chat_goals._goal

    def snapshot_before_control(db, workspace_id, session_id, **kwargs):
        row = original(db, workspace_id, session_id, **kwargs)
        if threading.current_thread().name == "pg-control":
            read.set()
            assert release.wait(timeout=10)
        return row

    monkeypatch.setattr(chat_goals, "_goal", snapshot_before_control)
    context = SimpleNamespace(workspace_id="pg-workspace", principal=SimpleNamespace(user_id="pg-actor"))

    def control():
        threading.current_thread().name = "pg-control"
        with pg_goal.factory() as db:
            return chat_goals.control_goal(db, context, "pg-session", ChatGoalControl(goal_id=pg_goal.goal_id, action=action))

    with ThreadPoolExecutor(max_workers=1) as executor:
        future = executor.submit(control)
        assert read.wait(timeout=10)
        with pg_goal.factory() as db:
            chat_goals._finish(db, DurableQueue(db, worker_id="pg-worker"), job, "pg-session", status="queued",
                               summary="Next step", used=1, message_id=message_id,
                               checkpoint={"phase": "ready", "last_verified_round": 1})
        release.set()
        try:
            future.result(timeout=15)
        except Exception as error:
            from app.core.errors import AppError
            assert isinstance(error, AppError) and error.code == "chat_goal_changed"
            with pg_goal.factory() as db:
                chat_goals.control_goal(db, context, "pg-session", ChatGoalControl(goal_id=pg_goal.goal_id, action=action))
    with pg_goal.factory() as db:
        assert db.get(ChatGoalRun, "pg-session").status == expected


def test_connection_loss_before_settlement_rolls_back_the_checkpoint(pg_goal, monkeypatch):
    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    with pg_goal.factory() as db:
        queue = DurableQueue(db, worker_id="pg-worker")
        complete = queue.complete

        def disconnect_before_commit(leased):
            pid = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
            with pg_goal.admin.connect().execution_options(isolation_level="AUTOCOMMIT") as admin:
                assert admin.execute(text("SELECT pg_terminate_backend(:pid)"), {"pid": pid}).scalar_one()
            return complete(leased)

        monkeypatch.setattr(queue, "complete", disconnect_before_commit)
        with pytest.raises(DBAPIError):
            chat_goals._finish(db, queue, job, "pg-session", status="completed", summary="Must not survive",
                               used=1, message_id=message_id, checkpoint={"phase": "ready"})
        db.rollback()
        row = db.get(ChatGoalRun, "pg-session")
        row.summary = "Uncommitted reconnection probe"
        db.flush()
        with pg_goal.admin.connect() as observer:
            acquired = observer.exec_driver_sql("SELECT pg_try_advisory_xact_lock(684728190123)").scalar_one()
            assert acquired is (not pg_goal.ordered)
        db.rollback()
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == "running" and row.rounds_used == 1 and row.checkpoint["phase"] == "verification"
        assert db.get(DurableJob, job.id).status == "leased"
        assert db.get(DurableJobAttempt, job.lease_token).finished_at is None
        db.get(DurableJob, job.id).lease_expires_at = utc_now() - timedelta(seconds=1)
        db.commit()
    recovered = _claim(pg_goal, "after-disconnect")
    with pg_goal.factory() as db:
        chat_goals._finish(db, DurableQueue(db, worker_id="after-disconnect"), recovered, "pg-session",
                           status="completed", summary="Recovered", used=1, message_id=message_id,
                           checkpoint={"phase": "ready", "last_verified_round": 1})
    with pg_goal.factory() as db:
        assert db.get(ChatGoalRun, "pg-session").status == "completed"
        assert db.get(DurableJobAttempt, job.lease_token).outcome == "lease_expired"
        assert db.get(DurableJobAttempt, recovered.lease_token).outcome == "succeeded"


def test_completed_reply_is_reverified_after_a_worker_restart_without_work_replay(pg_goal, monkeypatch):
    old = _claim(pg_goal, "dead-worker")
    _completed_reply(pg_goal, old)
    with pg_goal.factory() as db:
        db.get(DurableJob, old.id).lease_expires_at = utc_now() - timedelta(seconds=1)
        db.commit()
    job = _claim(pg_goal, "recovery-worker")
    calls = []

    def evaluator_only(*args, **kwargs):
        assert kwargs.get("agent_mode") is False
        calls.append("verify")
        return SimpleNamespace()

    monkeypatch.setattr(chat_goals, "SessionLocal", pg_goal.factory)
    monkeypatch.setattr(chat_goals, "_actor_context", lambda *args: SimpleNamespace())
    monkeypatch.setattr(chat_goals, "build_chat_service", evaluator_only)
    monkeypatch.setattr(chat_goals, "_evaluate", lambda *args: ChatGoalVerdict(verdict="completed", summary="Verified", evidence="Saved output"))
    chat_goals.run_goal_round(job, "recovery-worker")
    with pg_goal.factory() as db:
        assert db.get(ChatGoalRun, "pg-session").status == "completed"
        assert db.scalar(select(func.count()).select_from(Message)) == 2
    assert calls == ["verify"]


def test_legacy_checkpoint_column_migrates_idempotently_on_postgresql(pg_goal):
    with pg_goal.engine.begin() as connection:
        connection.exec_driver_sql("ALTER TABLE chat_goal_runs DROP COLUMN checkpoint")
        apply_chat_goal_checkpoint(connection)
        apply_chat_goal_checkpoint(connection)
        row = connection.execute(text("SELECT id, objective, checkpoint FROM chat_goal_runs")).one()
        assert row.id == pg_goal.goal_id and row.objective == "Verify durable progress" and row.checkpoint == {}


@pytest.mark.parametrize("foreign_owner", [False, True], ids=["scoped-child", "foreign-child"])
def test_background_wait_restores_from_postgresql_without_new_model_rounds(pg_goal, monkeypatch, foreign_owner):
    from datetime import timezone

    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    with pg_goal.factory() as db:
        child = SandboxJob(workspace_id="pg-workspace", owner_user_id="other-actor" if foreign_owner else "pg-actor",
                           chat_session_id="pg-session", status="RUNNING", claim_token="child-worker",
                           worker_lease_until=(utc_now() + timedelta(minutes=2)).astimezone(timezone(timedelta(hours=-8))))
        db.add(child)
        db.flush()
        version = db.scalar(select(MessageVersion).where(MessageVersion.message_id == message_id))
        db.add(MessagePartRecord(workspace_id="pg-workspace", message_version_id=version.id, ordinal=1,
            part_type="tool_call", status="completed", data={"tool_name": "sandbox_get_job", "output": {
                "status": "completed", "sandbox": True, "summary": {
                    "type": "sandbox_status", "data": {"job_id": child.id},
                },
            }}))
        db.commit()
        child_id = child.id
    evaluations = []

    def evaluate(*args):
        evaluations.append(args[4])
        return ChatGoalVerdict(verdict="continue", summary="Waiting", evidence="Existing handle",
                               made_progress=False, wait_for_background=True)

    monkeypatch.setattr(chat_goals, "SessionLocal", pg_goal.factory)
    monkeypatch.setattr(chat_goals, "_actor_context", lambda *args: SimpleNamespace())
    monkeypatch.setattr(chat_goals, "build_chat_service", lambda *args, **kwargs: SimpleNamespace())
    monkeypatch.setattr(chat_goals, "_evaluate", evaluate)
    chat_goals.run_goal_round(job, "pg-worker")
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        if foreign_owner:
            assert row.status == "failed" and evaluations == [[]]
            assert row.checkpoint["phase"] == "verification"
            return
        assert row.status == "queued" and row.checkpoint["phase"] == "waiting"
        assert evaluations[0][0]["observation"] == "active"
    monkeypatch.setattr(chat_goals, "acquire_agent_stream_slot", lambda: pytest.fail("Waiting cannot take a model slot"))
    for index in range(2):
        with pg_goal.factory() as db:
            db.get(DurableJob, job.id).available_at = utc_now() - timedelta(seconds=1)
            if index == 1:
                db.get(SandboxJob, child_id).status = "SUCCEEDED"
            db.commit()
        waiting = _claim(pg_goal, "pg-observer")
        chat_goals.run_goal_round(waiting, "pg-observer")
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == "queued" and row.rounds_used == 1 and row.checkpoint["phase"] == "ready"
        assert row.checkpoint["wait_results"][0]["status"] == "SUCCEEDED"
        assert db.scalar(select(func.count()).select_from(Message)) == 2
    assert len(evaluations) == 1


@pytest.mark.parametrize("control_process", [False, True], ids=["in-process", "process"])
def test_native_command_ack_loss_and_controller_restart_do_not_replay_goal_work(pg_goal, monkeypatch, tmp_path, control_process):
    import httpx
    from goal_native_runtime import owned_goal_runner
    from app.core.config import get_settings
    from app.domain.migration_models import InfrastructureBinding
    from app.domain.models import SandboxAgentCommand, SandboxInstance, SandboxReservation, SandboxSession
    from app.providers.ports.sandbox import SandboxSessionHandle
    from app.providers.remote.sandbox import SandboxBackendUnavailable
    from app.providers.remote.sandboxd_backend import SandboxdBackend
    from app.providers.sandbox_registry import get_sandbox_backend_registry
    from app.services.sandbox import SandboxAgentWorkspaceService
    from app.services.sandbox_scheduler import SandboxSchedulerService

    with owned_goal_runner(tmp_path, monkeypatch, control_process=control_process) as runner:
        tables = [model.__table__ for model in (SandboxSession, SandboxInstance, SandboxReservation, SandboxAgentCommand, InfrastructureBinding)]
        Base.metadata.create_all(pg_goal.engine, tables=tables)
        command_timeout = 90 if control_process else 45
        settings = get_settings().model_copy(update={"sandbox_wall_time_seconds": command_timeout, "sandbox_output_bytes": 65536,
            "storage_root": tmp_path / "storage", "sandbox_workspace_root": tmp_path / "workspaces"})
        execution_id = "ex_" + uuid4().hex
        daemon = runner.restart(block_execution=execution_id if control_process else None)
        transport = daemon._client

        class LostAcknowledgement:
            lost = False

            def request(self, method, path, **kwargs):
                response = transport.request(method, path, **kwargs)
                if not self.lost and method == "POST" and path.endswith("/executions/agent/start"):
                    assert response.status_code == 200
                    self.lost = True
                    raise httpx.ReadTimeout("Injected after native dispatch", request=response.request)
                return response

        if not control_process:
            daemon._client = LostAcknowledgement()
        backend = SandboxdBackend(settings, client=daemon)
        handle = SandboxSessionHandle(runner.owner_session, runner.sandbox_id)
        script = (
            "import os,time\nfrom pathlib import Path\n"
            "fd=os.open('/workspace/receipt',os.O_WRONLY|os.O_APPEND|os.O_CREAT,0o600)\n"
            "os.write(fd,b'APPLIED\\n');os.fsync(fd);os.close(fd)\n"
            f"deadline=time.monotonic()+{command_timeout - 5}\n"
            "while not Path('/workspace/release').exists() and time.monotonic()<deadline: time.sleep(0.05)\n"
            "assert Path('/workspace/release').exists(),'release was not received'\nprint('NATIVE_COMPLETE',flush=True)\n"
        )
        argv = ("python", "-c", script)

        def command_dispatches():
            return [item["execution_id"] for item in runner.read_dispatches() if item["argv"] == argv]

        def wait_for_receipt(client):
            deadline = time.monotonic() + 15
            while True:
                index = client.file_index(runner.sandbox_id, runner.owner_session, prefix="", limit=20, cursor=None)
                if any(entry["path"] == "receipt" for entry in index["entries"]):
                    break
                assert time.monotonic() < deadline, "The original native command did not reach its recorded effect"
                time.sleep(0.1)
            assert client.get_file(runner.sandbox_id, runner.owner_session, "receipt", 4096) == b"APPLIED\n"

        job = _claim(pg_goal)
        message_id = _completed_reply(pg_goal, job)
        with pg_goal.factory() as db:
            child = SandboxJob(workspace_id="pg-workspace", owner_user_id="pg-actor", chat_session_id="pg-session",
                kind="agent_command", status="RUNNING", claim_token="native-worker",
                worker_lease_until=utc_now() + timedelta(minutes=2),
                payload_json={"chat_session_id": "pg-session", "argv": list(argv), "cwd": "."})
            instance = SandboxInstance(id=runner.owner_session, workspace_id="pg-workspace", owner_user_id="pg-actor",
                state="BUSY", backend_resource_ref=runner.sandbox_id, active_executions=1, max_parallel_execs=1)
            logical = SandboxSession(workspace_id="pg-workspace", owner_user_id="pg-actor", chat_session_id="pg-session",
                backend_id="sandboxd", backend_session_ref=runner.sandbox_id, manifest_hash="a" * 64,
                status="running", lifecycle_state="RUNNING", expires_at=utc_now() + timedelta(hours=1),
                absolute_expires_at=utc_now() + timedelta(hours=1))
            db.add_all([child, instance, logical])
            db.flush()
            command = SandboxAgentCommand(workspace_id="pg-workspace", owner_user_id="pg-actor",
                sandbox_session_id=logical.id, chat_session_id="pg-session", instance_id=instance.id,
                job_id=child.id, status="running", argv_digest=hashlib.sha256("\0".join(argv).encode()).hexdigest(),
                resource_usage={"execution_id": execution_id, "owner_session_id": runner.owner_session,
                    "backend_ref": runner.sandbox_id, "cwd": ".", "timeout_seconds": command_timeout})
            db.add(command)
            db.flush()
            logical.active_command_id, logical.lease_token_hash = command.id, "native-lease"
            logical.lease_expires_at = utc_now() + timedelta(minutes=2)
            reservation = SandboxReservation(workspace_id="pg-workspace", instance_id=instance.id, job_id=child.id,
                token_hash="native-reservation", expires_at=utc_now() + timedelta(minutes=2))
            db.add(reservation)
            version = db.scalar(select(MessageVersion).where(MessageVersion.message_id == message_id))
            db.add(MessagePartRecord(workspace_id="pg-workspace", message_version_id=version.id, ordinal=1,
                part_type="tool_call", status="completed", data={"tool_name": "sandbox_exec", "output": {
                    "status": "completed", "sandbox": True, "summary": {
                        "type": "sandbox_status", "data": {"job_id": child.id}}}}))
            db.commit()  # Reconstruct the actual committed pre-dispatch crash boundary.
            child_id, command_id, logical_id, reservation_id = child.id, command.id, logical.id, reservation.id

        if control_process:
            import json

            old_process = runner.control_handle()
            assert old_process.poll() is None
            with ThreadPoolExecutor(max_workers=1) as executor:
                future = executor.submit(backend.start_agent_execution, handle, execution_id, argv,
                                         cwd=".", timeout_seconds=command_timeout, output_limit=65536)
                try:
                    deadline = time.monotonic() + 15
                    while not runner.ack_path.exists():
                        assert old_process.poll() is None, "The owned control process exited before fault injection"
                        assert not future.done(), "The start request must remain pending until its controller is killed"
                        assert time.monotonic() < deadline, "The native dispatch did not reach its acknowledgement boundary"
                        time.sleep(0.05)
                    marker = json.loads(runner.ack_path.read_text(encoding="utf-8"))
                    assert marker == {"pid": old_process.pid, "execution_id": execution_id}
                    wait_for_receipt(daemon)
                    assert not future.done()
                finally:
                    runner.kill_control()
                assert old_process.poll() is not None
                with pytest.raises(SandboxBackendUnavailable):
                    future.result(timeout=10)
        else:
            with pytest.raises(SandboxBackendUnavailable):
                backend.start_agent_execution(handle, execution_id, argv, cwd=".", timeout_seconds=command_timeout, output_limit=65536)
        assert command_dispatches() == [execution_id]
        # A fresh store/controller/runtime has no process-local execution map.
        daemon = runner.restart()
        if control_process:
            assert runner.control_handle().pid != old_process.pid and runner.control_handle().poll() is None
        backend = SandboxdBackend(settings, client=daemon)
        wait_for_receipt(daemon)
        evaluations = []

        def evaluate(*args):
            evaluations.append(args[4])
            return ChatGoalVerdict(verdict="continue", summary="Wait for native receipt", evidence="Owned job handle",
                                   made_progress=True, wait_for_background=True)

        monkeypatch.setattr(chat_goals, "SessionLocal", pg_goal.factory)
        monkeypatch.setattr(chat_goals, "_actor_context", lambda *args: SimpleNamespace())
        monkeypatch.setattr(chat_goals, "build_chat_service", lambda *args, **kwargs: SimpleNamespace())
        monkeypatch.setattr(chat_goals, "_evaluate", evaluate)
        chat_goals.run_goal_round(job, "pg-worker")
        assert len(evaluations) == 1 and evaluations[0][0]["observation"] == "active"
        monkeypatch.setattr(chat_goals, "acquire_agent_stream_slot", lambda: pytest.fail("Native waiting cannot acquire a model slot"))
        monkeypatch.setattr(chat_goals, "build_chat_service", lambda *args, **kwargs: pytest.fail("Native waiting cannot build a model service"))
        monkeypatch.setattr(SandboxAgentWorkspaceService, "_runtime_backend", lambda *_: backend)
        monkeypatch.setattr(get_sandbox_backend_registry(), "default", lambda *args, **kwargs: backend)

        def poll_goal():
            with pg_goal.factory() as db:
                db.get(DurableJob, job.id).available_at = utc_now() - timedelta(seconds=1)
                db.commit()
            chat_goals.run_goal_round(_claim(pg_goal, "native-observer"), "native-observer")

        # The command outlives its worker. A lease timeout is not proof of termination.
        with pg_goal.factory() as db:
            db.get(SandboxJob, child_id).worker_lease_until = utc_now() - timedelta(seconds=1)
            db.commit()
        poll_goal()
        with pg_goal.factory() as db:
            row = db.get(ChatGoalRun, "pg-session")
            assert row.checkpoint["phase"] == "waiting" and row.rounds_used == 1
            assert row.checkpoint["last_observed"][0]["observation"] == "unconfirmed"
        current_transport = daemon._client

        class UnavailableObservation:
            failed = False

            def request(self, method, path, **kwargs):
                if not self.failed and method == "GET" and path == "/v1/executions/" + execution_id:
                    self.failed = True
                    raise httpx.ReadTimeout("Injected observation timeout")
                return current_transport.request(method, path, **kwargs)

        if control_process:
            observing_process = runner.control_handle()
            assert observing_process.poll() is None
            runner.kill_control()
            assert observing_process.poll() is not None
        else:
            observation = UnavailableObservation()
            daemon._client = observation
        with pg_goal.factory() as db:
            assert SandboxSchedulerService(db, settings).reconcile_commands() == 0
            assert db.get(SandboxJob, child_id).status == "RUNNING"
            if not control_process:
                assert observation.failed
        poll_goal()
        if control_process:
            daemon = runner.restart()
            backend = SandboxdBackend(settings, client=daemon)
        with pg_goal.factory() as db:
            row = db.get(ChatGoalRun, "pg-session")
            assert row.checkpoint["phase"] == "waiting" and row.rounds_used == 1
            assert row.checkpoint["waits"][0]["job_id"] == child_id
            assert SandboxSchedulerService(db, settings).reconcile_commands() == 1
            assert db.get(SandboxJob, child_id).status == "RUNNING"
        assert command_dispatches() == [execution_id]  # File-index helper commands are separate executions.
        # Explicit retry of ambiguous admission uses the same stable native ID.
        backend.start_agent_execution(handle, execution_id, argv, cwd=".", timeout_seconds=command_timeout, output_limit=65536)
        assert command_dispatches() == [execution_id, execution_id]
        daemon.put_file(runner.sandbox_id, runner.owner_session, "release", b"continue", mode=0o600)
        deadline = time.monotonic() + 15
        while True:
            with pg_goal.factory() as db:
                SandboxSchedulerService(db, settings).reconcile_commands()
                if db.get(SandboxJob, child_id).status == "SUCCEEDED":
                    break
            assert time.monotonic() < deadline, "The native command did not settle after release"
            time.sleep(0.1)
        poll_goal()
        with pg_goal.factory() as db:
            row = db.get(ChatGoalRun, "pg-session")
            assert row.status == "queued" and row.rounds_used == 1 and row.checkpoint["phase"] == "ready"
            assert row.checkpoint["wait_results"][0]["status"] == "SUCCEEDED"
            assert db.get(SandboxAgentCommand, command_id).stdout_summary.strip() == "NATIVE_COMPLETE"
            assert db.get(SandboxSession, logical_id).active_command_id is None
            assert db.get(SandboxInstance, runner.owner_session).active_executions == 0
            assert db.get(SandboxReservation, reservation_id).status == "RELEASED"
            assert db.scalar(select(func.count()).select_from(Message)) == 2
            assert db.scalar(select(func.count()).select_from(SandboxAgentCommand)) == 1
            assert SandboxSchedulerService(db, settings).reconcile_commands() == 0
        assert daemon.get_file(runner.sandbox_id, runner.owner_session, "receipt", 4096) == b"APPLIED\n"
        completed = backend.execution_result(handle, execution_id)
        daemon = runner.restart()
        backend = SandboxdBackend(settings, client=daemon)
        assert backend.execution_result(handle, execution_id) == completed
        assert backend.start_agent_execution(handle, execution_id, argv, cwd=".", timeout_seconds=command_timeout,
                                             output_limit=65536) == completed
        assert len(evaluations) == 1 and command_dispatches() == [execution_id, execution_id]


def test_message_version_is_locked_until_the_goal_verdict_commits(pg_goal, monkeypatch):
    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    checked = threading.Event()
    release = threading.Event()
    editor_ready = threading.Event()
    pids = {}
    original = chat_goals._verification_version_current

    def hold_after_validation(db, row):
        result = original(db, row)
        pids["holder"] = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
        checked.set()
        assert release.wait(timeout=15)
        return result

    monkeypatch.setattr(chat_goals, "_verification_version_current", hold_after_validation)

    def finish():
        with pg_goal.factory() as db:
            chat_goals._finish(db, DurableQueue(db, worker_id="pg-worker"), job, "pg-session", status="completed",
                               summary="Version-locked verdict", used=1, message_id=message_id,
                               checkpoint={"phase": "ready"})

    def edit():
        with pg_goal.factory() as db:
            pids["editor"] = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
            editor_ready.set()
            message = db.get(Message, message_id)
            message.version += 1
            db.commit()

    with ThreadPoolExecutor(max_workers=2) as executor:
        finishing = executor.submit(finish)
        try:
            assert checked.wait(timeout=10)
            editing = executor.submit(edit)
            assert editor_ready.wait(timeout=10)
            deadline = time.monotonic() + 5
            with pg_goal.admin.connect() as observer:
                while time.monotonic() < deadline:
                    blocked = observer.execute(text("SELECT :holder = ANY(pg_blocking_pids(CAST(:editor AS integer)))"), pids).scalar_one()
                    observer.rollback()
                    if blocked:
                        break
                    if editing.done():
                        pytest.fail("Reply edit committed before its checked goal verdict")
                    time.sleep(0.01)
                else:
                    pytest.fail("The reply edit never waited for the goal verdict transaction")
        finally:
            release.set()
        finishing.result(timeout=15)
        editing.result(timeout=15)
    with pg_goal.factory() as db:
        assert db.get(ChatGoalRun, "pg-session").status == "completed"
        assert db.get(Message, message_id).version == 2


@pytest.mark.parametrize("resource", ["session", "project"])
def test_session_cleanup_and_goal_settlement_do_not_invert_source_locks(pg_goal, monkeypatch, resource):
    from app.domain.models import ContentBlob, SessionWorkspaceEntry
    from app.services import workflow

    # detach_session_paths serializes storage and checks the directory even
    # when no attachments exist. Neither table is reachable from message FKs.
    models = (ContentBlob, SessionWorkspaceEntry, workflow.FileReference, workflow.GraphChangeSet, workflow.FetchAuthorizationRequest,
              workflow.ImageGenerationTask, workflow.MessageControl, workflow.MessageStreamEvent,
              workflow.ProviderAttempt, workflow.ProviderResponseState, workflow.ContextSummary, workflow.CompositeDraft,
              workflow.Project, workflow.ActionItem, workflow.SourceLink)
    tables = {model.__table__ for model in models}
    while parents := {fk.column.table for table in tables for fk in table.foreign_keys} - tables:
        tables.update(parents)
    Base.metadata.create_all(pg_goal.engine, tables=list(tables))
    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    if resource == "project":
        with pg_goal.factory() as db:
            db.add(workflow.Project(id="cleanup-project", workspace_id="pg-workspace", title="Cleanup project"))
            db.get(ChatSession, "pg-session").project_id = "cleanup-project"
            db.commit()
    source_deleted, settlement_ready = threading.Event(), threading.Event()
    release_cleanup, inspect_source = threading.Event(), threading.Event()
    pids = {}
    original_guard, original_leased = chat_goals._verification_version_current, chat_goals._leased

    def check_source(db, row):
        if not pg_goal.ordered:
            settlement_ready.set()
            assert inspect_source.wait(timeout=15)
        return original_guard(db, row)

    def record_settlement(db, claimed, worker):
        pids["settlement"] = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
        if pg_goal.ordered:
            settlement_ready.set()
        return original_leased(db, claimed, worker)

    monkeypatch.setattr(chat_goals, "_verification_version_current", check_source)
    monkeypatch.setattr(chat_goals, "_leased", record_settlement)

    def hold_deleted_source(connection, _cursor, statement, _parameters, _context, _many):
        if statement.lstrip().upper().startswith("DELETE FROM MESSAGES"):
            source_deleted.set()
            assert release_cleanup.wait(timeout=15)

    event.listen(pg_goal.engine, "after_cursor_execute", hold_deleted_source)

    def cleanup():
        with pg_goal.factory() as db:
            pids["cleanup"] = db.connection().exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
            service = workflow.WorkflowService.__new__(workflow.WorkflowService)
            service.db, service.workspace_id, service.actor_id = db, "pg-workspace", "pg-actor"
            service.audit = SimpleNamespace(record=lambda **kwargs: None)
            service._suggested_prompt_batch_ids_for_session_deletion = lambda *args, **kwargs: []
            # Keep the actual relational cleanup; memory side effects are outside this lock test.
            service._session_memory_deletion = lambda: SimpleNamespace(delete=lambda *args, **kwargs:
                SimpleNamespace(memory_ids=[], draft_ids=[], episode_ids=[]))
            if resource == "session":
                service._delete_session_records(["pg-session"])
                db.commit()
            else:
                service._project = lambda project_id: db.get(workflow.Project, project_id)
                service.delete_project("cleanup-project", "Cleanup project")

    def settle():
        with pg_goal.factory() as db:
            chat_goals._finish(db, DurableQueue(db, worker_id="pg-worker"), job, "pg-session",
                status="completed", summary="Verdict raced with cleanup", used=1, message_id=message_id,
                checkpoint={"phase": "ready"})

    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            cleaning = executor.submit(cleanup)
            finishing = None
            try:
                assert source_deleted.wait(timeout=10)
                finishing = executor.submit(settle)
                assert settlement_ready.wait(timeout=10)
                if not pg_goal.ordered:
                    release_cleanup.set()
                holder, waiter = ("cleanup", "settlement") if pg_goal.ordered else ("settlement", "cleanup")
                deadline = time.monotonic() + 5
                with pg_goal.admin.connect() as observer:
                    while time.monotonic() < deadline:
                        blocked = observer.execute(text("SELECT :holder = ANY(pg_blocking_pids(CAST(:waiter AS integer)))"),
                            {"holder": pids[holder], "waiter": pids[waiter]}).scalar_one()
                        observer.rollback()
                        if blocked:
                            break
                        if cleaning.done() or finishing.done():
                            pytest.fail("The controlled cleanup/settlement interleaving did not reach its database lock")
                        time.sleep(0.01)
                    else:
                        pytest.fail("No database lock evidence for the cleanup/settlement boundary")
            finally:
                release_cleanup.set()
                inspect_source.set()
            cleaning.result(timeout=15)
            finishing.result(timeout=15)
    finally:
        event.remove(pg_goal.engine, "after_cursor_execute", hold_deleted_source)
    with pg_goal.factory() as db:
        assert db.get(ChatSession, "pg-session") is None and db.get(ChatGoalRun, "pg-session") is None
        assert db.get(Message, message_id) is None
        assert db.get(DurableJob, job.id).status in {"queued", "completed"}


@pytest.mark.parametrize("release", ["unchanged", "edited"])
def test_busy_reply_defers_before_admission_and_preserves_source_identity(pg_goal, monkeypatch, release):
    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    slots, builds, evaluations = [], [], []
    monkeypatch.setattr(chat_goals, "SessionLocal", pg_goal.factory)
    monkeypatch.setattr(chat_goals, "_actor_context", lambda *args: object())

    def acquire():
        # A successful admission probe must release its read lock before any model work.
        with pg_goal.factory() as independent:
            assert independent.scalar(select(Message.id).where(Message.id == message_id).with_for_update(nowait=True)) == message_id
        slots.append(True)
        return SimpleNamespace(release=lambda: None)

    def build(*args, **kwargs):
        assert kwargs.get("agent_mode") is False, "Deferral must not rebuild the work service"
        builds.append(kwargs)
        return object()

    def evaluate(*args):
        evaluations.append(args[3].id)
        return ChatGoalVerdict(verdict="completed", summary="Original reply checked after contention", evidence="Saved reply")

    monkeypatch.setattr(chat_goals, "acquire_agent_stream_slot", acquire)
    monkeypatch.setattr(chat_goals, "build_chat_service", build)
    monkeypatch.setattr(chat_goals, "_evaluate", evaluate)

    def ready():
        with pg_goal.factory() as db:
            db.get(DurableJob, job.id).available_at = utc_now() - timedelta(seconds=1)
            db.commit()

    with pg_goal.factory() as holder:
        holder.scalar(select(Message.id).where(Message.id == message_id).with_for_update())
        with pg_goal.factory() as db:
            saved = dict(db.get(ChatGoalRun, "pg-session").checkpoint)
            chat_goals._finish(db, DurableQueue(db, worker_id="pg-worker"), job, "pg-session",
                status="completed", summary="Do not publish this contended verdict", used=1, message_id=message_id,
                checkpoint={"phase": "ready"})
        ready()
        deferred_job = _claim(pg_goal, "pg-busy-recheck")
        chat_goals.run_goal_round(deferred_job, "pg-busy-recheck")
        assert not slots and not builds and not evaluations
        with pg_goal.factory() as db:
            row, pending = db.get(ChatGoalRun, "pg-session"), db.get(DurableJob, job.id)
            assert row.status == pending.status == "queued" and pending.attempt_count == 0
            assert row.checkpoint == saved and row.rounds_used == 1 and row.last_message_id == message_id
            assert db.scalar(select(func.count()).select_from(Message).where(Message.role == "assistant")) == 1
        if release == "edited":
            holder.get(Message, message_id).version = 2
            holder.add(MessageVersion(workspace_id="pg-workspace", message_id=message_id, version=2, status="completed"))
            holder.commit()
    ready()
    released_job = _claim(pg_goal, "pg-source-released")
    chat_goals.run_goal_round(released_job, "pg-source-released")
    assert len(slots) == 1
    assert len(builds) == (1 if release == "unchanged" else 0)
    assert evaluations == ([message_id] if release == "unchanged" else [])
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == db.get(DurableJob, job.id).status == ("completed" if release == "unchanged" else "failed")
        assert row.rounds_used == 1 and row.last_message_id == message_id
        assert db.scalar(select(func.count()).select_from(Message).where(Message.role == "assistant")) == 1
        if release == "edited":
            assert row.checkpoint["message_version_id"] == saved["message_version_id"]


@pytest.mark.parametrize("control", ["pausing", "clearing"])
def test_busy_reply_deferral_preserves_pending_control(pg_goal, control):
    job = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, job)
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        saved = dict(row.checkpoint)
        row.status = control
        db.commit()
    with pg_goal.factory() as holder:
        holder.scalar(select(Message.id).where(Message.id == message_id).with_for_update())
        with pg_goal.factory() as db:
            chat_goals._finish(db, DurableQueue(db, worker_id="pg-worker"), job, "pg-session",
                status="completed", summary="Do not bypass the control while source is busy", used=1,
                message_id=message_id, checkpoint={"phase": "ready"})
    with pg_goal.factory() as db:
        row = db.get(ChatGoalRun, "pg-session")
        assert row.status == ("paused" if control == "pausing" else "cleared")
        assert row.checkpoint == (saved if control == "pausing" else {})
        assert db.get(DurableJob, job.id).status == "completed"
        assert db.scalar(select(func.count()).select_from(Message).where(Message.role == "assistant")) == 1


@pytest.mark.parametrize("mutation", ["clear", "replace"])
def test_goal_scope_rehydration_does_not_reuse_a_stale_postgresql_identity_map(pg_goal, monkeypatch, mutation):
    from app.core.errors import AppError
    from app.services.chat import ChatService

    objective = "Inspect. " + "x" * 1800 + " Preserve every source and require owner approval."
    with pg_goal.factory() as db:
        cached = db.get(ChatGoalRun, "pg-session")
        cached.status, cached.objective, cached.options = "running", objective, {"objective": objective}
        db.commit()
        service = ChatService.__new__(ChatService)
        service.db, service.workspace_id = db, "pg-workspace"
        service._durable_goal_round = True
        service.turn_origin = {"kind": "goal_continuation", "goal_id": pg_goal.goal_id, "round": 2}
        service._observed_sandbox_paths = lambda *args: []
        monkeypatch.setattr("app.services.session_files.collect_session_files", lambda *args, **kwargs: [])
        assert objective in service._rehydration_note_for_session("pg-session")
        with pg_goal.factory() as other:
            changed = other.get(ChatGoalRun, "pg-session")
            if mutation == "clear":
                changed.status, changed.objective = "cleared", ""
            else:
                changed.id, changed.objective = str(uuid4()), "A different objective"
            other.commit()
        assert cached.id == pg_goal.goal_id and cached.status == "running"
        with pytest.raises(AppError) as error:
            service._rehydration_note_for_session("pg-session")
        assert error.value.code == "chat_goal_context_changed"


def test_incomplete_execution_handoff_survives_resume_and_later_settlement(pg_goal, monkeypatch):
    import json
    from app.services.chat_goal_recovery import read_recovery, recovery_summary

    original = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, original)
    with pg_goal.factory() as db:
        goal = db.get(ChatGoalRun, "pg-session")
        goal.rounds_used, goal.last_message_id, goal.checkpoint = 0, None, {"phase": "ready"}
        submission = db.scalar(select(MessageSubmission).where(MessageSubmission.assistant_message_id == message_id))
        submission.status = "interrupted"
        db.get(Message, message_id).status = "interrupted"
        db.get(MessageVersion, submission.message_version_id).status = "interrupted"
        db.add(MessagePartRecord(workspace_id="pg-workspace", message_version_id=submission.message_version_id,
            ordinal=1, part_type="tool_call", status="completed", data={"tool_name": "sandbox_write_file",
                "input": {"path": "native.txt", "content": "NATIVE_PAYLOAD"}, "output": {"status": "completed"}}))
        db.add(MessagePartRecord(workspace_id="pg-workspace", message_version_id=submission.message_version_id,
            ordinal=2, part_type="tool_call", status="failed", data={"tool_name": "sandbox_exec",
                "input": {"command": "inspect state"}, "output": {"status": "failed", "reason": "agent_tool_timeout"}}))
        db.commit()
    monkeypatch.setattr(chat_goals, "SessionLocal", pg_goal.factory)
    monkeypatch.setattr(chat_goals, "_actor_context", lambda *args: SimpleNamespace())
    monkeypatch.setattr(chat_goals, "build_chat_service", lambda *args, **kwargs: pytest.fail("Incomplete execution must not replay tools"))
    chat_goals.run_goal_round(original, "pg-worker")
    context = SimpleNamespace(workspace_id="pg-workspace", principal=SimpleNamespace(user_id="pg-actor"))
    with pg_goal.factory() as db:
        goal = db.get(ChatGoalRun, "pg-session")
        summary = recovery_summary(db, goal)
        assert goal.status == "failed" and summary["recorded_completed"] == summary["unconfirmed"] == 1
        chat_goals.control_goal(db, context, "pg-session", ChatGoalControl(goal_id=pg_goal.goal_id, action="resume"))
    current = _claim(pg_goal, "next-worker")
    next_message_id = _completed_reply(pg_goal, current, index=2)
    with pg_goal.factory() as db:
        page = read_recovery(db, workspace_id="pg-workspace", session_id="pg-session", actor_id="pg-actor",
                             goal_id=pg_goal.goal_id, job_id=current.id, arguments={"round": 1})
        assert json.loads(page["content"])["tool_records"][0]["input"]["content"] == "NATIVE_PAYLOAD"
        chat_goals._finish(db, DurableQueue(db, worker_id="next-worker"), current, "pg-session", status="completed",
                           summary="Later verified checkpoint", used=2, message_id=next_message_id,
                           checkpoint={"phase": "ready", "last_verified_round": 2})
    with pg_goal.factory() as db:
        assert len(db.get(ChatGoalRun, "pg-session").checkpoint["incomplete_rounds"]) == 1


def test_resume_recovers_completed_submission_before_changing_dispatch_identity(pg_goal, monkeypatch):
    original = _claim(pg_goal)
    message_id = _completed_reply(pg_goal, original)
    with pg_goal.factory() as db:
        goal = db.get(ChatGoalRun, "pg-session")
        goal.rounds_used, goal.last_message_id, goal.checkpoint = 0, None, {}
        db.commit()
        assert DurableQueue(db, worker_id="pg-worker").fail(original, "queue stopped", retryable=False)
    context = SimpleNamespace(workspace_id="pg-workspace", principal=SimpleNamespace(user_id="pg-actor"))
    with pg_goal.factory() as db:
        state = chat_goals.control_goal(db, context, "pg-session", ChatGoalControl(goal_id=pg_goal.goal_id, action="resume"))
        assert state.rounds_used == 1 and state.last_message_id == message_id
    current = _claim(pg_goal, "resumed-worker")
    monkeypatch.setattr(chat_goals, "SessionLocal", pg_goal.factory)
    monkeypatch.setattr(chat_goals, "_actor_context", lambda *args: SimpleNamespace())

    def evaluator(*args, **kwargs):
        assert kwargs.get("agent_mode") is False
        return SimpleNamespace()

    monkeypatch.setattr(chat_goals, "build_chat_service", evaluator)
    monkeypatch.setattr(chat_goals, "_evaluate", lambda *args: ChatGoalVerdict(verdict="completed", summary="Recovered", evidence="Saved reply"))
    chat_goals.run_goal_round(current, "resumed-worker")
    with pg_goal.factory() as db:
        assert db.get(ChatGoalRun, "pg-session").status == "completed"
        assert db.scalar(select(func.count()).select_from(Message)) == 2


def test_cluster_generation_budget_is_atomic_and_reclaims_crashed_workers(pg_goal):
    from app.core.admission import AgentStreamAdmissionGate
    from app.core.cluster_admission import ClusterAdmission

    with pg_goal.engine.connect() as connection:
        slots = connection.exec_driver_sql("""SELECT current_setting('max_connections')::int
            - current_setting('superuser_reserved_connections')::int
            - coalesce(current_setting('reserved_connections', true)::int, 0)""").scalar_one()
    settings = SimpleNamespace(agent_stream_pool_reserve=slots - 2, agent_stream_connections_per_stream=1)
    other = postgres_engine(pg_goal.engine.url.render_as_string(hide_password=False))
    gates = [AgentStreamAdmissionGate(8, cluster=ClusterAdmission(engine, settings))
             for engine in (pg_goal.engine, other)]
    try:
        with ThreadPoolExecutor(8) as executor:
            tickets = list(executor.map(lambda i: gates[i % 2].try_acquire(), range(8)))
        admitted = [ticket for ticket in tickets if ticket]
        assert len(admitted) == 2
        assert sum(g.in_flight() for g in gates) == 2
        assert gates[0].try_acquire() is None
        admitted[0].release()
        admitted[0].release()
        replacement = gates[1].try_acquire()
        assert replacement and gates[0].try_acquire() is None
        with pg_goal.engine.begin() as connection:
            connection.execute(text("UPDATE lg_stream_leases SET expires_at=now() WHERE token=:token"),
                               {"token": admitted[1]._cluster_token})
        recovered = gates[0].try_acquire()
        assert recovered
        for ticket in (recovered, replacement, admitted[1]):
            ticket.release()
        with pg_goal.engine.connect() as connection:
            assert connection.exec_driver_sql("SELECT count(*) FROM lg_stream_leases").scalar_one() == 0
    finally:
        other.dispose()
