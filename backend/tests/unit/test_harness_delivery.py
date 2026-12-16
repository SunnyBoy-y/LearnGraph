from types import SimpleNamespace as NS
from hashlib import sha256
import time
import pytest
from app.core.errors import AppError
from app.services.execution_control import Control,task_directory,persist
from app.services.frontend_evidence import receipt
from app.services.code_symbols import index
from app.services.frontend_pack import source


def test_receipt(tmp_path):
    settings=NS(storage_root=tmp_path)
    root=task_directory(settings,'w','a','s')
    key='a'*32
    data=b'original'
    row=dict(verification_id=key,offline_smoke='passed',expires=time.time()+300,path='demo.html',sha256=sha256(data).hexdigest())
    persist(root/(key+'.json'),row)
    assert receipt(settings,'w','a','s','demo.html',data,key)==row
    for s,p,d,k in [('s','demo.html',b'changed',key),('s','other.html',data,key),('other','demo.html',data,key),('s','demo.html',data,None)]:
        with pytest.raises(AppError):
            receipt(settings,'w','a',s,p,d,k)
    for update in [dict(expires=0),dict(offline_smoke='failed'),dict(visual='issues_found')]:
        persist(root/(key+'.json'),dict(row,**update))
        with pytest.raises(AppError):
            receipt(settings,'w','a','s','demo.html',data,key)


def test_restore_and_protect(tmp_path):
    c=Control('create project',directory=tmp_path)
    c.checkpoint('desktop_write_file',dict(path='a/index.html'),{})
    d=Control('发我',directory=tmp_path)
    assert d.frozen and d.entry=='a/index.html'
    d.observe('desktop_read_file',{'path':'a/index.html'},'{}',True)
    for name in ['desktop_run_command','desktop_shell_exec','sandbox_exec','sandbox_apply_patch','desktop_replace_symbol','sandbox_write_file','desktop_edit_file']:
        assert d.block(name,{})
    assert not d.block('frontend_build',{'path':d.entry})
    assert not Control('重新做',directory=tmp_path).frozen


def test_stop_and_change_strategy():
    c=Control('')
    for i in range(5):
        c.observe('sandbox_exec',{'command':'test'},'{}',True)
    assert c.block('sandbox_exec',{'command':'test'})
    assert not c.block('sandbox_exec',{'command':'different'})
    c.count=120
    assert c.limited()


def test_index_and_bundle():
    assert list(index('@dec\ndef f():\n    pass\n','main.py'))==[('f',1,3)]
    assert list(index('<script>\nfunction race(){\n  drive();\n}\n</script>','race.html'))==[('race',2,4)]
    script,root,out=source('app/index.html')
    assert root=='app' and out.startswith('app/single-') and 'mkdirSync(' in script
    with pytest.raises(AppError):
        source('../other/index.html')


@pytest.mark.parametrize('platform', ['macos', 'windows'])
def test_skill_bundle_uses_supported_native_shell(monkeypatch, platform):
    from app.services import desktop_commands, desktop_platform, frontend_pack

    monkeypatch.setattr(desktop_platform, 'runtime', lambda: platform)
    def execute(runtime, arguments, *, turn_id, cancel_check):
        assert arguments['cwd'] == 'project' and turn_id == 'turn'
        assert arguments['shell'] in desktop_commands.shells()
        assert 'node --input-type=module' in arguments['command']
        assert ('[Convert]' in arguments['command']) == (platform == 'windows')
        return '', {'status': 'completed'}, []

    monkeypatch.setattr(desktop_commands, 'execute', execute)
    runtime = NS(_success=lambda data, meta, sources: data)
    result = frontend_pack.package(runtime, 'session', 'project/index.html', True, 'turn', None)
    assert result['entry'].startswith('project/single-')
