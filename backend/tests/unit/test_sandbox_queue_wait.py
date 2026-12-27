from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import threading
import time
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.database import Base
from app.core.errors import AppError
from app.domain.models import ChatSession, SandboxInstance, SandboxSession, utc_now
from app.services.sandbox import SandboxAgentWorkspaceService
from app.services import sandbox_scheduler as scheduler


@pytest.fixture
def context(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path/'queue.db'}", connect_args={"check_same_thread": False})
    @event.listens_for(engine, "connect")
    def configure_test_database(connection, _):
        connection.execute("PRAGMA synchronous=OFF")
    Base.metadata.create_all(engine)
    settings = get_settings().model_copy(update={
        "sandbox_workspace_root": str(tmp_path/'work'), "sandbox_instance_pooling_enabled": True,
        "sandbox_active_per_user": 1, "sandbox_default_max_instances_per_user": 1,
        "sandbox_host_minimum_free_disk_bytes": 0, "sandbox_queue_deadline_seconds": 3,
        "sandbox_wall_time_seconds": 2, "agent_tool_timeout_seconds": 1})
    backend = SimpleNamespace(host_capacity=lambda: (0, 0), observed_pressure=lambda: {})
    from app.providers.sandbox_registry import get_sandbox_backend_registry
    monkeypatch.setattr(get_sandbox_backend_registry(), "default", lambda *a, **k: backend)
    with Session(engine) as db:
        db.add(ChatSession(id="chat", workspace_id="ws", title="queue"))
        db.commit()
        yield db, settings, engine
    engine.dispose()


def pool(db, slots=2, active=1):
    instance = SandboxInstance(workspace_id="ws", owner_user_id="actor", runtime_profile="python-node",
        backend_resource_ref="real-pool", state="BUSY", active_executions=active, max_parallel_execs=slots)
    db.add(instance)
    db.flush()
    db.add(SandboxSession(id="logical", workspace_id="ws", owner_user_id="actor", chat_session_id="chat",
        backend_id="sandboxd", backend_session_ref="real-pool", lifecycle_state="RUNNING",
        manifest_hash="x"*64, expires_at=utc_now()+timedelta(hours=1)))
    db.commit()
    return instance


@pytest.mark.parametrize('status,terminal',[('succeeded','SUCCEEDED'),('timeout','FAILED'),('cancelled','CANCELLED')])
def test_recovered_completion_releases_one_slot_once_with_stale_worker(context,status,terminal):
    from app.domain.models import SandboxAgentCommand, SandboxJob
    db,settings,engine=context
    instance=pool(db,slots=2,active=2)
    job=SandboxJob(workspace_id='ws',owner_user_id='actor',chat_session_id='chat',status='RUNNING')
    db.add(job);db.flush()
    command=SandboxAgentCommand(workspace_id='ws',owner_user_id='actor',sandbox_session_id='logical',
        chat_session_id='chat',job_id=job.id,instance_id=instance.id,status='running',argv_digest='a'*64,
        resource_usage={'execution_id':'ex_'+'b'*32,'owner_session_id':instance.id,'backend_ref':'real-pool'})
    db.add(command);db.flush()
    logical=db.get(SandboxSession,'logical');logical.active_command_id=command.id
    logical.lease_token_hash='lease';logical.lease_expires_at=utc_now()+timedelta(minutes=5)
    db.commit()
    result={'status':status,'exit_code':0 if status=='succeeded' else -15,'stdout':'done','stderr':'',
        'timed_out':status=='timeout','truncated':False,'latency_ms':123}
    backend=SimpleNamespace(execution_result=lambda *args:result)
    def service(session):
        svc=object.__new__(SandboxAgentWorkspaceService);svc.db=session;svc.settings=settings
        svc._runtime_backend=lambda _:backend
        return svc
    with Session(engine,expire_on_commit=False) as stale_db:
        stale=stale_db.get(SandboxAgentCommand,command.id)
        stale_db.commit()
        service(db).reconcile_command(command)
        service(stale_db).reconcile_command(stale)
    db.refresh(instance);db.refresh(job);db.refresh(logical)
    assert instance.active_executions==1 and instance.state=='BUSY'
    assert job.status==terminal and job.finished_at
    assert logical.active_command_id is None and logical.lease_expires_at is None


@pytest.mark.parametrize('scenario', ['deleted', 'deleted_before_replay', 'deleted_before_cancel', 'replay'])
def test_reconcile_missing_remote_execution(context, monkeypatch, scenario):
    from app.domain.models import SandboxAgentCommand, SandboxJob, SandboxReservation
    from app.providers.remote.sandboxd_backend import SandboxdBackend
    from app.providers.remote.sandboxd_client import SandboxdProtocolError

    db, settings, _ = context
    instance = pool(db)
    logical = db.get(SandboxSession, 'logical')
    job = SandboxJob(workspace_id='ws', owner_user_id='actor', chat_session_id='chat',
        kind='agent_command', status='RUNNING', cancel_requested=scenario == 'deleted_before_cancel',
        payload_json={'chat_session_id': 'chat', 'argv': ['echo', 'ok']})
    db.add(job)
    db.flush()
    execution_id = 'ex_' + 'b' * 32
    command = SandboxAgentCommand(workspace_id='ws', owner_user_id='actor', sandbox_session_id=logical.id,
        chat_session_id='chat', job_id=job.id, instance_id=instance.id, status='running', argv_digest='a' * 64,
        resource_usage={'execution_id': execution_id, 'owner_session_id': instance.id,
                        'backend_ref': 'real-pool', 'cwd': '.', 'timeout_seconds': 2})
    reservation = SandboxReservation(workspace_id='ws', job_id=job.id, instance_id=instance.id,
        token_hash='held', expires_at=utc_now() + timedelta(minutes=5))
    db.add_all([command, reservation])
    db.flush()
    logical.active_command_id = command.id
    logical.lease_token_hash = 'lease'
    logical.lease_expires_at = utc_now() + timedelta(minutes=5)
    db.commit()
    calls = []
    owner_id = instance.id

    def get_execution(eid, scope):
        assert (eid, scope) == (execution_id, owner_id)
        calls.append('get')
        if scenario == 'deleted_before_cancel':
            return {'status': 'running'}
        raise SandboxdProtocolError('sandbox_not_found', 'Execution was not found')

    def get_sandbox(ref, scope):
        assert (ref, scope) == ('real-pool', owner_id)
        calls.append('verify')
        if scenario in {'deleted', 'deleted_before_cancel'}:
            raise SandboxdProtocolError('sandbox_not_found', 'Sandbox was not found')
        return {'sandbox_id': ref}

    def start_execution(ref, scope, body):
        assert (ref, scope) == ('real-pool', owner_id)
        assert body['execution_id'] == body['idempotency_key'] == execution_id
        calls.append('start')
        if scenario == 'deleted_before_replay':
            raise SandboxdProtocolError('sandbox_not_found', 'Sandbox was not found')
        return {'status': 'succeeded', 'exit_code': 0, 'stdout': 'ok'}

    def cancel_execution(eid, scope):
        assert (eid, scope) == (execution_id, owner_id)
        calls.append('cancel')
        raise SandboxdProtocolError('sandbox_not_found', 'Execution was not found')

    backend = SandboxdBackend(settings, client=SimpleNamespace(get_execution=get_execution,
        get_sandbox=get_sandbox, start_agent_execution=start_execution, cancel_execution=cancel_execution))
    monkeypatch.setattr(SandboxAgentWorkspaceService, '_runtime_backend', lambda *_: backend)
    service = scheduler.SandboxSchedulerService(db, settings)
    assert service.reconcile_commands() == 1
    assert service.reconcile_commands() == 0

    assert calls == {
        'deleted': ['get', 'verify'],
        'deleted_before_replay': ['get', 'verify', 'start'],
        'deleted_before_cancel': ['get', 'cancel', 'verify'],
        'replay': ['get', 'verify', 'start'],
    }[scenario]
    assert instance.active_executions == 0
    assert logical.active_command_id is None and logical.lease_token_hash is None and logical.lease_expires_at is None
    assert reservation.status == 'RELEASED' and reservation.released_at
    assert job.finished_at
    if scenario == 'replay':
        assert (command.status, job.status) == ('completed', 'SUCCEEDED')
        assert (instance.state, logical.lifecycle_state) == ('READY', 'WARM_IDLE')
    else:
        assert command.status == 'failed' and command.error_class == job.error_class == 'sandbox_execution_lost'
        assert job.status == ('CANCELLED' if scenario == 'deleted_before_cancel' else 'FAILED')
        assert (instance.state, logical.lifecycle_state, logical.backend_session_ref) == ('ERROR', 'COLD', None)


def test_shared_pool_is_counted_once_and_free_slot_reused(context):
    db, settings, _ = context
    pool(db)
    assert scheduler.evaluate_capacity(db, settings, "actor", workspace_id="ws", runtime_kind="python-node")[0]
    assert not scheduler.evaluate_capacity(db, settings, "actor", workspace_id="other", runtime_kind="python-node")[0]


def test_old_pre_dispatch_command_does_not_keep_a_slot_or_lease(context):
    from app.domain.models import SandboxAgentCommand
    db,settings,_=context
    instance=pool(db,active=1)
    command=SandboxAgentCommand(workspace_id='ws',owner_user_id='actor',sandbox_session_id='logical',
        chat_session_id='chat',status='created',argv_digest='a'*64,updated_at=utc_now()-timedelta(hours=1))
    db.add(command);db.flush()
    logical=db.get(SandboxSession,'logical');logical.active_command_id=command.id
    logical.lease_token_hash='orphan';logical.lease_expires_at=utc_now()-timedelta(minutes=5)
    db.commit()
    scheduler.SandboxSchedulerService(db,settings).reconcile_commands()
    db.refresh(instance);db.refresh(command);db.refresh(logical)
    assert command.status=='failed' and command.error_class=='execution_not_started'
    assert instance.active_executions==0 and instance.state=='READY'
    assert logical.active_command_id is None and logical.lease_token_hash is None


def test_saturated_pool_and_different_profile_stay_bounded(context):
    db, settings, _ = context
    pool(db, slots=1)
    assert not scheduler.evaluate_capacity(db, settings, "actor", workspace_id="ws", runtime_kind="python-node")[0]
    assert not scheduler.evaluate_capacity(db, settings, "actor", workspace_id="ws", runtime_kind="python-node-browser")[0]


def test_atomic_slot_claim_cannot_overborrow_or_misrelease(context):
    db, settings, _ = context
    instance = pool(db, slots=1, active=0)
    service = object.__new__(SandboxAgentWorkspaceService)
    service.db, service.settings = db, settings
    logical = db.get(SandboxSession, "logical")
    service._borrow_instance(logical)
    with pytest.raises(AppError) as error:
        service._borrow_instance(logical)
    assert error.value.code == "sandbox_instance_saturated"
    db.refresh(instance)
    assert instance.active_executions == 1
    service._release_instance(instance.id)
    assert instance.active_executions == 0 and instance.state == "READY"


def test_wait_delivers_terminal_state_without_holding_write_lock(context, monkeypatch):
    db, settings, engine = context
    service = scheduler.SandboxSchedulerService(db, settings)
    job = service.submit_job(workspace_id="ws", owner_user_id="actor", chat_session_id="chat",
        kind="agent_command", payload={})
    monkeypatch.setattr(service, "schedule_once", lambda: None)
    job_id, job_type = job.id, type(job)
    waiting = threading.Event()
    condition = threading.Condition()
    original_wait = condition.wait
    waiter_thread = threading.get_ident()

    def observe_wait(timeout=None):
        if threading.get_ident() == waiter_thread:
            assert not db.in_transaction(), "Waiting must release its database transaction"
            waiting.set()
        return original_wait(timeout=timeout)

    monkeypatch.setattr(condition, "wait", observe_wait)
    monkeypatch.setattr(scheduler, "_JOB_CHANGED", condition)

    def complete():
        assert waiting.wait(5), "The caller never entered the transaction-free wait"
        with Session(engine) as worker:
            # Never lazy-load an expired ORM object through the caller's Session
            # from a worker thread while that Session is refreshing the job.
            row = worker.get(job_type, job_id)
            scheduler.SandboxSchedulerService(worker, settings)._finish(row, "SUCCEEDED", None)
            scheduler.notify_job_change()
    with ThreadPoolExecutor(1) as executor:
        future = executor.submit(complete)
        result = service.wait_job(job, 2)
        future.result(timeout=5)
        assert result.status == "SUCCEEDED"


def test_cancelled_queued_job_is_never_dispatched(context, monkeypatch):
    db, settings, _ = context
    service = scheduler.SandboxSchedulerService(db, settings)
    job = service.submit_job(workspace_id="ws", owner_user_id="actor", chat_session_id="chat",
        kind="agent_command", payload={})
    monkeypatch.setattr(service, "schedule_once", lambda: pytest.fail("cancelled job dispatched"))
    assert service.wait_job(job, 2, cancel_check=lambda: True).status == "CANCELLED"
    monkeypatch.setattr(service, "_execute_job", lambda *a: pytest.fail("cancelled job executed"))
    assert service._run_job(job) == "failed"


def test_queue_deadline_returns_expired_without_model_poll(context):
    db, settings, _ = context
    service = scheduler.SandboxSchedulerService(db, settings)
    job = service.submit_job(workspace_id="ws", owner_user_id="actor", chat_session_id="chat",
        kind="agent_command", payload={})
    job.deadline_at = utc_now()-timedelta(seconds=1)
    db.commit()
    assert service.wait_job(job, 2).status == "EXPIRED"


def test_subagents_have_no_queue_deadline_including_historical_jobs(context, monkeypatch):
    db, settings, _ = context
    service = scheduler.SandboxSchedulerService(db, settings)
    child = service.submit_job(workspace_id="ws", owner_user_id="actor", chat_session_id="chat",
        kind="subagent", payload={}, deadline_seconds=1)
    assert child.deadline_at is None
    # Historical rows can retain an old deadline without expiring on upgrade.
    child.deadline_at = utc_now() - timedelta(days=1)
    command = service.submit_job(workspace_id="ws", owner_user_id="actor", chat_session_id="chat",
        kind="agent_command", payload={})
    command.deadline_at = utc_now() - timedelta(days=1)
    db.commit()
    dispatched = []
    monkeypatch.setattr(scheduler, '_get_executor', lambda *_: SimpleNamespace(
        submit=lambda function, job_id, token: dispatched.append(job_id)))
    service.schedule_once()
    db.refresh(child); db.refresh(command)
    assert child.status == 'STARTING' and child.id in dispatched
    assert command.status == 'EXPIRED' and command.id not in dispatched


def test_foreground_tool_budget_includes_queue_but_explicit_background_stays_short(context):
    from app.services.chat import ChatService
    _, settings, _ = context
    chat = object.__new__(ChatService)
    chat.settings = settings
    assert chat._agent_tool_time_budget({"function":{"name":"sandbox_exec","arguments":'{}'}}) >= 20
    assert chat._agent_tool_time_budget({"function":{"name":"sandbox_exec","arguments":'{"yield_time_ms":0}'}}) == 1


def test_waiting_sandbox_does_not_block_unrelated_tool_executor():
    import threading
    from app.services.chat import _tool_executor_for_call
    release = threading.Event()
    pool = _tool_executor_for_call({"function":{"name":"sandbox_exec"}})
    held = pool.submit(lambda: release.wait(3))
    try:
        other = _tool_executor_for_call({"function":{"name":"search"}})
        assert other is not pool
        assert other.submit(lambda: "available").result(timeout=1) == "available"
    finally:
        release.set()
        held.result(timeout=2)


def test_startup_recovers_before_waiting_for_dead_process_advisory_lease(monkeypatch):
    import asyncio
    from app.core import scheduler as core_scheduler
    async def scenario():
        stop = asyncio.Event()
        called = []
        def recover():
            called.append("recovered")
            stop.set()
            return {}
        monkeypatch.setattr(scheduler, "run_scheduler_tick", recover)
        monkeypatch.setattr(core_scheduler, "_acquire_advisory_lock_in_worker",
            lambda *a, **kw: pytest.fail("Waited for a stale lock before startup recovery"))
        await core_scheduler.sandbox_execution_scheduler(stop, interval_seconds=1)
        assert called == ["recovered"]
    asyncio.run(scenario())


@pytest.mark.parametrize('backend_ref',[None,'real-pool'])
def test_error_instance_counter_is_repaired_without_resurrecting_runtime(context,backend_ref):
    db,settings,_=context
    instance=pool(db,active=2)
    instance.state='ERROR';instance.backend_resource_ref=backend_ref
    db.commit()
    scheduler.SandboxSchedulerService(db,settings).reconcile_commands()
    db.refresh(instance)
    assert instance.active_executions==0 and instance.state=='ERROR'


@pytest.mark.parametrize('high_pressure',[False,True])
def test_admission_uses_one_combined_host_snapshot_without_weakening_pressure_gate(context,monkeypatch,high_pressure):
    from app.providers.sandbox_registry import get_sandbox_backend_registry
    db,settings,_=context;calls=[]
    def sample():
        calls.append(1)
        return {'cpu_count':64,'memory_bytes':64*1024**3,
                'observed_memory_bytes':64*1024**3 if high_pressure else 0}
    def duplicate():pytest.fail('Repeated the combined capacity request')
    backend=SimpleNamespace(host_capacity_snapshot=sample,host_capacity=duplicate,observed_pressure=duplicate)
    monkeypatch.setattr(get_sandbox_backend_registry(),'default',lambda *a,**kw:backend)
    ok,reason,_=scheduler.evaluate_capacity(db,settings,'actor',workspace_id='ws',runtime_kind='python-node')
    assert calls==[1]
    assert ok is not high_pressure
    assert reason==('waiting_resource_pressure' if high_pressure else None)


def test_slot_release_wakes_only_this_users_capacity_waiters(context):
    from app.domain.models import SandboxJob
    db,settings,_=context
    instance=pool(db,slots=1,active=1)
    later=utc_now()+timedelta(seconds=30)
    rows=[]
    for owner,reason in [('actor','waiting_capacity'),('actor','backend_unavailable'),('other','waiting_capacity')]:
        row=SandboxJob(workspace_id='ws',owner_user_id=owner,chat_session_id='chat',status='QUEUED',reason=reason,available_at=later)
        db.add(row);rows.append(row)
    db.commit()
    service=object.__new__(SandboxAgentWorkspaceService);service.db=db;service.settings=settings
    service._release_instance(instance.id)
    for row in rows:db.refresh(row)
    assert rows[0].available_at.replace(tzinfo=None)<later.replace(tzinfo=None)-timedelta(seconds=20)
    assert all(r.available_at.replace(tzinfo=None)==later.replace(tzinfo=None) for r in rows[1:])


def test_pressure_hysteresis_counts_distinct_samples(context):
    _, settings, _ = context
    settings = settings.model_copy(update={'sandboxd_url': 'test-pressure', 'sandbox_probe_low_recovery_rounds': 2})
    assert scheduler.pressure_limited(settings, {'sample_time': 1, 'io_pressure': 48})
    for _ in range(3):
        assert scheduler.pressure_limited(settings, {'sample_time': 2, 'observed_cpu_percent': 10})
    assert not scheduler.pressure_limited(settings, {'sample_time': 3, 'observed_cpu_percent': 10})


def test_weighted_candidates_and_borrowing(context):
    db, settings, _ = context
    service = scheduler.SandboxSchedulerService(db, settings)
    for owner in ('one', 'one', 'one', 'two'):
        service.submit_job(workspace_id='ws', owner_user_id=owner, chat_session_id='chat',
                           kind='agent_command', payload={})
    assert [job.owner_user_id for job in service._fair_candidates(utc_now(), 3)] == ['one', 'two', 'one']


def test_job_reservations_bind_release_and_protect_idle_volume(context, monkeypatch):
    from app.core import scheduler as sweep
    from app.providers.sandbox_registry import get_sandbox_backend_registry
    db, settings, engine = context
    instance = pool(db, active=0)
    instance.state = 'READY'
    db.commit()
    scheduler_service = scheduler.SandboxSchedulerService(db, settings)
    job = scheduler_service.submit_job(workspace_id='ws', owner_user_id='actor', chat_session_id='chat',
                                       kind='agent_command', workload_class='build', payload={})
    reservation = scheduler_service._reserve(job)
    service = object.__new__(SandboxAgentWorkspaceService)
    service.db, service.settings = db, settings
    service._scheduled_job_id = job.id
    session = db.get(SandboxSession, 'logical')
    totals = service._bind_capacity(instance, session)
    assert totals == job.request_vector and reservation.instance_id == instance.id
    instance.idle_since = utc_now() - timedelta(minutes=10)
    db.commit()
    stops = []
    backend = SimpleNamespace(suspend_idle=lambda handle: stops.append(handle.backend_ref) or True)
    monkeypatch.setattr(sweep, 'SessionLocal', lambda: Session(engine))
    monkeypatch.setattr(sweep, 'get_settings', lambda: settings)
    monkeypatch.setattr(get_sandbox_backend_registry(), 'for_backend_id', lambda *args: backend)
    assert sweep.run_execution_pool_sweep()['instances_suspended'] == 0
    scheduler_service._release_reservation(reservation.id)
    assert sweep.run_execution_pool_sweep()['instances_suspended'] == 1
    db.refresh(instance)
    assert instance.state == 'SUSPENDED' and stops == ['real-pool']
    assert instance.backend_resource_ref == 'real-pool'
    assert sweep.run_execution_pool_sweep()['instances_suspended'] == 0


def test_node_routing_persists_after_drain(context, monkeypatch):
    from app.providers.remote.sandboxd_backend import SandboxdBackend
    from app.providers.ports.sandbox import SandboxSessionHandle
    _, settings, _ = context
    settings = settings.model_copy(update={'sandboxd_nodes': {'west': 'http://west'},
                                           'sandboxd_draining_nodes': ['west']})
    calls = []
    def client(node):
        return SimpleNamespace(resume_sandbox=lambda ref, owner: calls.append((node.settings.sandboxd_url, ref, owner)),
                               get_execution=lambda execution, owner: {'status': 'running'},
                               stop_sandbox=lambda ref, owner: calls.append((node.settings.sandboxd_url, ref, owner)))
    monkeypatch.setattr(SandboxdBackend, '_daemon', client)
    backend = SandboxdBackend(settings)
    handle = backend.resume('owner', 'west:sb_id')
    assert handle == SandboxSessionHandle('owner', 'west:sb_id')
    assert backend.execution_result(handle, 'exec')['status'] == 'running'
    backend.stop(handle)
    assert calls == [('http://west', 'sb_id', 'owner')] * 2


def test_node_scaling_never_drains_retained_volumes(context, monkeypatch):
    from app.providers.remote import sandboxd_backend as remote
    import httpx
    _, settings, _ = context
    settings = settings.model_copy(update={'sandboxd_nodes': {'west': 'http://west'},
        'sandboxd_scale_url': 'https://scheduler.internal/desired', 'sandboxd_scale_idle_seconds': 120})
    cluster = remote.SandboxdBackend(settings)
    rows = [('local', None, {'active_sandboxes': 2, 'max_active': 2, 'memory_bytes': 8 * 1024**3, 'cpu_count': 8})]
    monkeypatch.setattr(cluster, '_samples', lambda: rows)
    calls = []
    def record(url, *, json, **kwargs):
        calls.append((json['node'], json['desired_state']))
        return SimpleNamespace(raise_for_status=lambda: None)
    monkeypatch.setattr(httpx, 'put', record)
    monkeypatch.setattr(remote, '_idle_nodes', {})
    cluster.reconcile_node_scale(True)
    assert calls == [('west', 'running')]
    west = {'retained_sandboxes': 1, 'active_sandboxes': 0, 'memory_bytes': 8 * 1024**3, 'cpu_count': 8}
    rows.append(('west', None, west))
    cluster.reconcile_node_scale(False)
    assert not remote._idle_nodes
    west['retained_sandboxes'] = 0
    cluster.reconcile_node_scale(False)
    remote._idle_nodes['west', 'http://west'] -= 121
    cluster.reconcile_node_scale(False)
    assert calls[-1] == ('west', 'drain_if_empty')


def test_fuller_node_packs_first_and_retries_only_capacity(context, monkeypatch):
    from app.providers.remote.sandboxd_backend import SandboxdBackend
    from app.providers.ports.sandbox import SandboxSessionHandle
    _, settings, _ = context
    cluster = SandboxdBackend(settings)
    calls = []
    def make_node(name, used):
        def create(spec):
            calls.append(name)
            if name == 'local':
                raise AppError(429, 'sandbox_host_capacity_exhausted', 'full')
            return SandboxSessionHandle('owner', 'sandbox')
        return name, SimpleNamespace(probe=lambda: SimpleNamespace(available=True), create=create), {
            'memory_bytes': 100, 'allocated_memory_bytes': used}
    rows = [make_node('west', 10), make_node('local', 50)]
    monkeypatch.setattr(cluster, '_samples', lambda: rows)
    handle = cluster._place(SimpleNamespace(session_id='owner', runtime_kind='python-node', egress=None))
    assert handle.backend_ref == 'west:sandbox' and calls == ['local', 'west']


def test_model_waiters_leave_a_bounded_command_lane(context, monkeypatch):
    from concurrent.futures import Future
    db, settings, _ = context
    settings = settings.model_copy(update={'sandbox_scheduler_workers': 1})
    service = scheduler.SandboxSchedulerService(db, settings)
    submitted = []
    def dispatch(fn, job_id, token):
        submitted.append(job_id)
        return Future()
    monkeypatch.setattr(scheduler, '_IN_FLIGHT', {Future(): 'subagent'})
    monkeypatch.setattr(scheduler, '_NESTED_COMMAND', SimpleNamespace(submit=dispatch))
    for kind in ('subagent', 'agent_command', 'agent_command'):
        service.submit_job(workspace_id='ws', owner_user_id='actor', chat_session_id='chat', kind=kind, payload={})
    assert service.schedule_once(maintain=False)['claimed'] == 1
    assert db.get(scheduler.SandboxJob, submitted[0]).kind == 'agent_command'
    assert service.schedule_once(maintain=False)['claimed'] == 0


@pytest.mark.parametrize('command,expected', [
    ('ls work', 'read_only'), ('ls work && npm run build', 'build'),
    ('cat file | python work/main.py', 'default'), ('npx playwright test', 'browser'),
    ('ffmpeg -i inputs/video.mp4 outputs/audio.mp3', 'media'),
])
def test_workload_classification_for_canonical_shell(command, expected):
    from app.services.sandbox import _workload_class_for_argv
    assert _workload_class_for_argv(['bash', '-lc', command]) == expected



def test_rapid_resumes_extend_retention_and_backlog_wins(context):
    from app.services.sandbox_thermal import record_use, retention
    _, settings, _ = context
    settings = settings.model_copy(update={'sandbox_container_idle_ttl_seconds': 120, 'sandbox_adaptive_idle': True})
    now = utc_now()
    row = SimpleNamespace(state='SUSPENDED', runtime_profile='python-node',
        observed_metrics={'stopped_at': now.timestamp()-30, 'used_at': now.timestamp()-150})
    row.observed_metrics = record_use(row, now)
    assert retention(settings, row, .15, False) == 300
    row.observed_metrics['stopped_at'] = now.timestamp()+305
    row.observed_metrics = record_use(row, now+timedelta(seconds=330))
    assert retention(settings, row, .15, False) == 600
    assert retention(settings, row, .15, True) == 10
    assert retention(settings, row, .85, False) == 5
    assert retention(settings, row, .65, False) == 30
    fixed = settings.model_copy(update={'sandbox_container_idle_ttl_seconds': 600, 'sandbox_adaptive_idle': False})
    assert retention(fixed, row, .85, True) == 600


def test_predictive_hint_only_for_authorized_cloud_work(context, monkeypatch):
    from app.services import sandbox_thermal as heat
    _, settings, _ = context
    settings = settings.model_copy(update={'sandbox_enabled':True, 'sandbox_backend':'sandboxd',
        'sandbox_agent_enabled':True, 'deployment_profile':'self_hosted_team'})
    rt = SimpleNamespace(settings=settings, workspace_id='ws', actor_id='actor', sandbox_authorized=False,
                         sandbox=object())
    calls = []
    monkeypatch.setattr(heat, '_PENDING', set())
    monkeypatch.setattr(heat, '_WORKERS', SimpleNamespace(submit=lambda *args: calls.append(args)))
    def send(text):
        heat.hint(rt, 'chat', {'sandbox_exec'}, text=text)
    send('分析 Excel')
    rt.sandbox_authorized = True
    send('你好')
    rt.settings = settings.model_copy(update={'deployment_profile':'personal_desktop'})
    send('分析 Excel')
    assert not calls
    rt.settings = settings
    send('分析 Excel')
    send('运行 Python')
    assert len(calls) == 1
