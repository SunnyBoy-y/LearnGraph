"""Native specs must never be reinterpreted as container launch envelopes."""
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from app.core.config import Settings
from app.providers.local.mcp import UnavailableStdioMCPAdapter
from app.providers.remote.mcp_stdio import DockerStdioMCPRunner, StdioIsolatedMCPAdapter
from app.services import desktop_shell
from app.services.mcp_skills import MCPAndSkillService


@pytest.mark.parametrize('stage', ['resume', 'write', 'exec_fixed', 'read'])
def test_runner_io_failure_is_reported_as_transport_unavailable(monkeypatch, stage):
    from app.providers.ports.mcp import MCPTransportUnavailable
    from app.providers.remote.sandbox import SandboxBackendUnavailable

    runner = DockerStdioMCPRunner(Settings(_env_file=None))
    backend = Mock()
    backend.exec_fixed.return_value = NS(timed_out=False, exit_code=0)
    getattr(backend, stage).side_effect = SandboxBackendUnavailable('sandboxd offline')
    monkeypatch.setattr(runner, '_backend', lambda: backend)
    spec = {'session_id': 's', 'backend_ref': 'ref', 'command': ['python', 'server.py']}
    with pytest.raises(MCPTransportUnavailable):
        runner.call_jsonrpc(spec, method='tools/list', params={}, request_id=1)


def test_runner_availability_requires_enabled_sandbox_and_pinned_image(monkeypatch):
    settings = Settings(_env_file=None, mcp_stdio_runner_enabled=True, sandbox_enabled=True,
                        sandbox_image='learngraph-sandbox:local')
    monkeypatch.setattr(DockerStdioMCPRunner, '_backend', lambda _: NS(probe=lambda: NS(available=True)))
    assert not DockerStdioMCPRunner(settings).available
    settings.sandbox_image = 'sha256:' + 'a' * 64
    assert DockerStdioMCPRunner(settings).available
    settings.sandbox_enabled = False
    assert not DockerStdioMCPRunner(settings).available


def test_failed_runner_cleanup_retries_with_original_backend(monkeypatch, tmp_path):
    from datetime import timedelta
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.core import scheduler
    from app.domain.extension_models import MCPRunnerSession
    from app.domain.models import utc_now
    from app.providers.ports.sandbox import SandboxSessionHandle

    engine = create_engine('sqlite://')
    MCPRunnerSession.__table__.create(engine)
    factory = sessionmaker(bind=engine)
    settings = Settings(_env_file=None, sandbox_workspace_root=str(tmp_path), sandbox_image='sha256:' + 'a' * 64)
    runner = DockerStdioMCPRunner(settings, session_factory=factory)
    runner._persist_runner_session(workspace_id='ws', server_id='server', session_id='session',
                                   backend_ref='ref', backend_id='sandboxd', ttl_seconds=1)
    backend = Mock()
    backend.delete.side_effect = [OSError(), OSError(), None]
    monkeypatch.setattr(runner, '_backend', lambda: backend)
    runner.terminate({'workspace_id': 'ws', 'session_id': 'session', 'backend_ref': 'ref'})
    registry = Mock()
    registry.for_backend_id.return_value = backend
    monkeypatch.setattr(scheduler, 'SessionLocal', factory)
    monkeypatch.setattr(scheduler, 'get_settings', lambda: settings)
    monkeypatch.setattr(scheduler, 'get_sandbox_backend_registry', lambda: registry)
    monkeypatch.setattr(scheduler, '_should_defer_sweep', lambda _: False)
    monkeypatch.setattr(scheduler, '_note_sweep_ran', lambda _: None)
    now = utc_now() + timedelta(minutes=1)
    assert scheduler.run_mcp_runner_cleanup_sweep(now=now) == {'terminated': 0, 'deleted': 0, 'skipped': 1}
    assert scheduler.run_mcp_runner_cleanup_sweep(now=now) == {'terminated': 1, 'deleted': 1, 'skipped': 0}
    assert scheduler.run_mcp_runner_cleanup_sweep(now=now)['deleted'] == 0
    registry.for_backend_id.assert_called_with('sandboxd', settings, 'python-node')
    backend.delete.assert_called_with(SandboxSessionHandle('session', 'ref'))
    engine.dispose()


def test_cloud_still_selects_isolated_runner_for_digest_pinned_specs(monkeypatch):
    monkeypatch.setattr(desktop_shell,'_login',None)
    settings=Settings(_env_file=None,mcp_stdio_runner_enabled=True)
    server=NS(id='server',workspace_id='ws',transport='stdio',timeout_ms=5000,
        runner_image_digest='sha256:'+'a'*64,launch_command=['python','/opt/server.py'],
        launch_spec_hash='b'*64,launch_status='approved')
    manager=NS(settings=settings,_runner_credential_token=lambda _:None)
    manager._stdio_launch_spec=lambda value:MCPAndSkillService._stdio_launch_spec(manager,value)
    monkeypatch.setattr('app.services.mcp_skills.DockerStdioMCPRunner',lambda _:NS(available=True))
    adapter=MCPAndSkillService._adapter(manager,server)
    assert isinstance(adapter,StdioIsolatedMCPAdapter) and adapter.available
    assert adapter._launch_spec['network_mode']=='none'
    server.runner_image_digest=None
    assert isinstance(MCPAndSkillService._adapter(manager,server),UnavailableStdioMCPAdapter)
