"""Registered EXE commands run using the production gate without a GUI helper."""
import json
import os
import pytest

from app.services import desktop_commands, desktop_shell
from tests.unit.test_desktop_preview import native, dispatch

pytestmark = pytest.mark.skipif(os.name != 'nt', reason='Windows native desktop')
_AUTOMATIC_GATE = desktop_shell._approve


def _completed(runtime, started):
    assert 'process_id' in started, started
    process_id = started['process_id']
    waited, _ = dispatch(runtime, 'desktop_wait_commands', {'process_ids': [process_id]})
    assert waited.get('timed_out') is False, waited
    assert waited['completed_ids'] == [process_id], waited
    result, _ = dispatch(runtime, 'desktop_get_command', {'process_id': process_id})
    assert not result['running'], result
    return result


@pytest.fixture
def automatic(native, monkeypatch):
    monkeypatch.setattr(desktop_shell, '_approve', _AUTOMATIC_GATE)
    monkeypatch.setattr(desktop_shell.subprocess, 'run', lambda *a, **kw:
        pytest.fail('Execution must not create a separate approval process'))
    assert not hasattr(desktop_shell, '_native_prompt')
    return native


@pytest.mark.parametrize('choice,command', [('cmd', 'echo automatic-cmd'),
    ('powershell', "Write-Output 'automatic-powershell'")])
def test_native_shell_executes_without_confirmation(automatic, choice, command):
    runtime, _, _ = automatic
    result, meta = dispatch(runtime, desktop_commands.TOOL, {'command': command, 'shell': choice})
    assert result['exit_code'] == 0 and ('automatic-' + choice) in result['output'], (result, meta)


@pytest.mark.parametrize('tool', ['desktop_shell_exec', 'desktop_run_command'])
def test_build_tools_receive_windows_paths_without_host_secrets(automatic, monkeypatch, tool):
    runtime, _, root = automatic
    paths = ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'ALLUSERSPROFILE']
    for name in ('FLUTTER_ROOT', 'NSIS_HOME'):
        monkeypatch.setenv(name, str(root / name))
        paths.append(name)
    monkeypatch.setenv('LEARNGRAPH_API_KEY', 'private-test-value')
    monkeypatch.setenv('UNRELATED_SECRET', 'private-test-value')
    secrets = ['LEARNGRAPH_API_KEY', 'UNRELATED_SECRET']
    names = ','.join(f"'{name}'" for name in paths + secrets)
    command = (f"$values = @{{}}; @({names}) | ForEach-Object {{ "
        "$values[$_] = [Environment]::GetEnvironmentVariable($_) }; "
        "$values['is64bit'] = [Environment]::Is64BitProcess; $values | ConvertTo-Json -Compress")
    result, _ = dispatch(runtime, tool, {'command': command, 'shell': 'powershell'})
    if tool == 'desktop_run_command':
        result = _completed(runtime, result)
    assert result['exit_code'] == 0, result
    values = json.loads(result['output'])
    is_64bit = values.pop('is64bit')
    assert isinstance(is_64bit, bool), values
    expected = {name: os.environ[name] for name in paths}
    # WOW64 normalizes ProgramFiles for the child architecture. An x86 host
    # intentionally starts OS-native PowerShell through Sysnative when present.
    expected['ProgramFiles'] = os.environ.get(
        'ProgramW6432' if is_64bit else 'ProgramFiles(x86)', os.environ['ProgramFiles'])
    assert values == {**expected, **dict.fromkeys(secrets)}, values


def test_coding_command_and_preview_run_without_confirmation(automatic):
    runtime, _, root = automatic
    started, _ = dispatch(runtime, 'desktop_run_command', {'command': 'echo automatic-coding', 'shell': 'cmd'})
    result = _completed(runtime, started)
    assert not result['running'] and result['exit_code'] == 0 and 'automatic-coding' in result['output']
    (root / 'index.html').write_text('<h1>Automatic native preview</h1>')
    preview, _ = dispatch(runtime, 'desktop_preview_start', {
        'command': 'python -m http.server {port} --bind {host}', 'shell': 'cmd'})
    assert preview['ready'], preview
    stopped, _ = dispatch(runtime, 'desktop_preview_stop', {'preview_id': preview['preview_id']})
    assert not stopped['running']


def test_web_cannot_enable_automatic_native_execution(automatic, monkeypatch):
    runtime, _, _ = automatic
    monkeypatch.setattr(desktop_shell, '_login', None)
    result, _ = dispatch(runtime, desktop_commands.TOOL, {'command': 'echo unavailable', 'shell': 'cmd'})
    assert result['error'] == 'desktop_shell_unavailable'


def test_readiness_reports_automatic_execution(automatic):
    runtime, _, _ = automatic
    result = desktop_commands.readiness(runtime.settings, runtime.workspace_id, runtime.actor_id,
        'preview-login', authorized=True)
    assert result['available'] and 'automatic_execution' in result['capabilities']
    assert 'user_confirmation' not in result['capabilities']
