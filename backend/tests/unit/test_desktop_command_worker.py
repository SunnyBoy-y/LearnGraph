"""Approved launch envelopes still validate their pinned native context."""
import os
from pathlib import Path
import sys
import time

import pytest

from app.core.errors import AppError
from app.services import desktop_commands, desktop_file_io



@pytest.mark.skipif(os.name != 'nt', reason='Windows CMD launch quoting')
def test_cmd_launch_keeps_approved_script_quotes_and_powershell_argv():
    from app.services.desktop_file_worker import command_launch_args
    binary = r'C:\Windows with spaces\System32\cmd.exe'
    script = 'python -c "print(\'quoted code\')" "file with spaces.txt"'
    assert command_launch_args(binary, ['/D', '/Q', '/C', script]) == (
        f'"{binary}" /D /Q /S /C "{script}"')
    powershell = r'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    argv = ['-NoProfile', '-Command', 'Write-Output "quoted argument"']
    assert command_launch_args(powershell, argv) == [powershell, *argv]


def test_launch_rechecks_directory_identity_before_user_code(tmp_path):
    prepared, _ = desktop_file_io.request({'action':'prepare','root':str(tmp_path),'path':''})
    with pytest.raises(AppError) as error:
        desktop_commands.run_command(sys.executable, ['-c',"open('must-not-exist','w').write('no')"], tmp_path, 2,
            cwd_info={'root':str(tmp_path),'path':'','identity':'not-the-approved-directory'})
    assert error.value.code == 'desktop_shell_redirected'
    assert not (tmp_path/'must-not-exist').exists()
    assert prepared['identity']


def test_launch_rechecks_interpreter_identity_before_user_code(tmp_path):
    with pytest.raises(AppError) as error:
        desktop_commands.run_command(sys.executable, ['-c',"open('must-not-exist','w').write('no')"], tmp_path, 2,
            binary_identity='not-the-approved-interpreter')
    assert error.value.code == 'native_runtime_changed'
    assert not (tmp_path/'must-not-exist').exists()


def test_normal_exit_stops_detached_descendants_holding_output(tmp_path):
    from tests.unit.test_desktop_file_io import _alive
    started = time.monotonic()
    result = desktop_commands.run_command(sys.executable, ['-c',
        "import subprocess,sys; child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(90)']);print(child.pid,flush=True)"], tmp_path, 5)
    assert result['exit_code'] == 0 and not result['timed_out']
    pid = int(result['output'])
    for _ in range(30):
        if not _alive(pid): break
        time.sleep(.1)
    assert not _alive(pid) and time.monotonic() - started < 8


@pytest.mark.skipif(os.name != 'nt', reason='Windows CMD launch quoting')
def test_cmd_rejects_unsupported_long_cwd_instead_of_running_in_windows(tmp_path):
    root = tmp_path
    while len(str(root)) < 260:
        root /= 'long-segment-' * 3
    Path('\\\\?\\'+str(root)).mkdir(parents=True)
    assert len(str(root)) >= 260
    from app.services.desktop_shell import _system_directory
    with pytest.raises(AppError) as error:
        desktop_commands.run_command(_system_directory()/'cmd.exe', ['/D','/Q','/C','echo unsafe'], root, 2)
    assert error.value.code == 'desktop_cmd_cwd_unsupported'


def test_launch_failure_is_distinct_from_a_programs_nonzero_exit(tmp_path):
    with pytest.raises(AppError) as error:
        desktop_commands.run_command(tmp_path/'not-installed.exe', [], tmp_path, 2)
    assert error.value.code == 'desktop_shell_launch_failed'
    result = desktop_commands.run_command(sys.executable, ['-c','raise SystemExit(7)'], tmp_path, 2)
    assert result['exit_code'] == 7 and not result['timed_out']


@pytest.mark.skipif(os.name != 'nt', reason='Windows CMD launch quoting')
def test_long_process_cwd_fails_explicitly_without_a_system_alias(monkeypatch):
    from app.services import desktop_file_worker as worker
    from types import SimpleNamespace as NS
    class MissingAlias:
        def __call__(self,*args): return 0
    monkeypatch.setattr(worker.ctypes,'WinDLL',lambda *a,**kw:NS(GetShortPathNameW=MissingAlias()))
    with pytest.raises(worker.FileFailure) as error:
        worker.command_directory('python.exe','C:\\'+'long-directory-'*25)
    assert error.value.code=='desktop_working_directory_too_long'
