"""Native specs must never be reinterpreted as container launch envelopes."""
from types import SimpleNamespace as NS

from app.core.config import Settings
from app.providers.local.mcp import UnavailableStdioMCPAdapter
from app.providers.remote.mcp_stdio import StdioIsolatedMCPAdapter
from app.services import desktop_shell
from app.services.mcp_skills import MCPAndSkillService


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
