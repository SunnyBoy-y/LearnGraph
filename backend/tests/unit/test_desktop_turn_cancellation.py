"""Native chat cancellation uses host-owned versions and disposable Windows jobs."""
import json
import os
import sys

import pytest

from tests.unit.test_desktop_skill_runs import native
from app.domain.models import Message, MessageControl, MessageVersion
from app.services import desktop_shell
from app.services.agent_runtime import AgentToolRuntime

pytestmark = pytest.mark.skipif(os.name != 'nt' and sys.platform != 'darwin', reason='Native desktop host (Windows or macOS)')

@pytest.fixture
def turn(native):
    db,settings,workspace,principal,skill,manager,*_=native
    message=Message(id='cancel-assistant',workspace_id=workspace.id,session_id='native-skill-chat',
        role='assistant',status='streaming')
    version=MessageVersion(id='cancel-version',workspace_id=workspace.id,message_id=message.id,
        status='streaming',version=1)
    db.add_all([message,version]);db.flush()
    control=MessageControl(workspace_id=workspace.id,message_version_id=version.id,cancel_requested=False)
    db.add(control);db.commit()
    runtime=AgentToolRuntime(workspace_id=workspace.id,actor_id=principal.user_id,settings=settings,
        extensions=manager,sandbox=None,sandbox_authorized=False,search_provider=None)
    return native,runtime,message,version,control


def dispatch(turn,name,arguments):
    _,runtime,message,version,_=turn
    text,meta,sources=runtime.execute({'id':'native-cancel-proof','function':{'name':name,'arguments':json.dumps(arguments)}},
        allowed_domains=[],chat_session_id='native-skill-chat',source_message_id='host-user-turn',
        assistant_message_id=message.id,assistant_version_id=version.id,disclosed_tool_names={name})
    return json.loads(text),meta,sources


def test_stopped_turn_never_opens_a_native_confirmation(turn,monkeypatch):
    native,_,_,_,control=turn
    db,*_=native
    control.cancel_requested=True
    db.commit()
    monkeypatch.setattr(desktop_shell,'_approve',lambda *a:pytest.fail('A stopped turn must not prompt'))
    result,meta,_=dispatch(turn,'desktop_shell_exec',{'command':'Write-Output SHOULD-NOT-RUN'})
    assert result['error']=='desktop_turn_cancelled'
    assert meta['status']=='cancelled'


def test_inflight_desktop_shell_exec_honors_turn_cancellation(turn,monkeypatch):
    from app.services import desktop_commands

    native,_,_,_,control=turn
    db,*_=native
    monkeypatch.setattr(desktop_shell,'_approve',lambda *a:True)

    def fake_run_command(binary,argv,cwd,timeout_seconds,**kwargs):
        assert kwargs['cancel_check']() is False
        control.cancel_requested=True
        db.commit()
        assert kwargs['cancel_check']() is True
        return {'output':'','exit_code':-1,'timed_out':False,'termination_reason':'canceled'}

    monkeypatch.setattr(desktop_commands,'run_command',fake_run_command)
    result,meta,_=dispatch(turn,'desktop_shell_exec',{'command':'Write-Output RUNNING'})
    assert result['error']=='desktop_turn_cancelled'
    assert meta['status']=='cancelled'


def test_inflight_desktop_get_command_wait_honors_turn_cancellation(turn,monkeypatch):
    from app.services import desktop_coding, desktop_processes

    native,runtime,message,version,control=turn
    db,settings,*_=native
    monkeypatch.setattr(desktop_shell,'is_native_host',lambda _settings:True)
    polls=0

    def fake_status(_runtime,_process_id,**_kwargs):
        nonlocal polls
        polls+=1
        if polls==1:
            control.cancel_requested=True
            db.commit()
        return {'running':True,'output':'','exit_code':None}

    monkeypatch.setattr(desktop_processes,'status',fake_status)
    text,meta,_=desktop_coding.execute(
        runtime,
        desktop_coding.GET,
        {'process_id':'proc-1','wait_seconds':5},
        'native-skill-chat',
        turn_id='host-user-turn',
        cancel_check=lambda:bool(db.get(MessageControl,version.id,populate_existing=True).cancel_requested),
    )
    assert json.loads(text)['error']=='desktop_turn_cancelled'
    assert meta['status']=='cancelled'
    assert polls==1
