from types import SimpleNamespace as NS

import pytest

from app.services.chat import ChatService
from app.services import desktop_shell


@pytest.mark.parametrize(('name','arguments','minimum'),[
    ('desktop_shell_exec','{}',170),
    ('desktop_shell_exec','{"timeout_seconds":3}',113),
    ('desktop_shell_action','{}',193),
    ('lg_skill_run_script','{}',210),
    ('lg_mcp_01234567890123456789','{}',400),
    ('lg_mcp_read_resource','{}',400),
    ('desktop_read_file','{"path":"data.txt"}',35),
    ('desktop_list_files','{}',35),
    ('desktop_publish_file','{"path":"report.txt"}',35),
    ('read_session_file','{"file_id":"attachment","target":"workspace"}',75),
])
def test_native_tool_budget_includes_consent_and_cleanup(monkeypatch,name,arguments,minimum):
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    chat=NS(settings=NS(agent_tool_timeout_seconds=5),agent_tool_runtime=object())
    assert ChatService._agent_tool_time_budget(chat,{'function':{'name':name,'arguments':arguments}})>=minimum


@pytest.mark.parametrize('budget',[0,300])
def test_existing_disabled_or_larger_budget_is_preserved(monkeypatch,budget):
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    chat=NS(settings=NS(agent_tool_timeout_seconds=budget),agent_tool_runtime=object())
    assert ChatService._agent_tool_time_budget(chat,{'function':{'name':'lg_skill_run_script','arguments':'{}'}})==budget


def test_server_skill_budget_is_not_changed(monkeypatch):
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:False)
    chat=NS(settings=NS(agent_tool_timeout_seconds=5),agent_tool_runtime=object())
    assert ChatService._agent_tool_time_budget(chat,{'function':{'name':'lg_skill_run_script','arguments':'{}'}})==5
