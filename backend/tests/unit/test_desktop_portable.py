"""Portable cache settings survive the existing filtered native boundaries."""
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from app.services import desktop_commands, desktop_file_io, desktop_mcp

CACHE_NAMES = ('XDG_CACHE_HOME', 'PIP_CACHE_DIR', 'UV_CACHE_DIR',
               'NPM_CONFIG_CACHE', 'PYTHONPYCACHEPREFIX')


def cache_environment(monkeypatch, tmp_path):
    paths = {name: str(tmp_path / name.lower()) for name in CACHE_NAMES}
    for name, value in paths.items():
        Path(value).mkdir()
        monkeypatch.setenv(name, value)
    monkeypatch.setenv('TEMP', str(tmp_path))
    monkeypatch.setenv('TMP', str(tmp_path))
    monkeypatch.setenv('LEARNGRAPH_MASTER_KEY', 'fixture-private-value')
    return paths


@pytest.mark.skipif(os.name != 'nt', reason='Native Windows command worker')
def test_native_command_receives_cache_paths_but_not_app_secrets(monkeypatch, tmp_path):
    paths = cache_environment(monkeypatch, tmp_path)
    code = "import json,os,tempfile,sys;print(json.dumps({'temp':tempfile.gettempdir(),'cache':{k:os.environ.get(k) for k in " + repr(CACHE_NAMES) + "},'secret':os.environ.get('LEARNGRAPH_MASTER_KEY'),'pycache':sys.pycache_prefix}))"
    result = desktop_commands.run_command(sys.executable, ['-c', code], tmp_path, 10)
    assert result['exit_code'] == 0, result
    value = json.loads(result['output'])
    assert Path(value['temp']) == tmp_path
    assert value['cache'] == paths and value['secret'] is None
    assert Path(value['pycache']) == Path(paths['PYTHONPYCACHEPREFIX'])


def test_isolated_worker_uses_explicit_cache_prefix_before_imports(monkeypatch, tmp_path):
    cache = tmp_path / 'cache 中文'
    cache.mkdir()
    monkeypatch.setattr(sys, 'pycache_prefix', str(cache))
    module = tmp_path / 'portable_fixture.py'
    module.write_text('VALUE = 42\n', encoding='utf-8')
    helper = tmp_path / 'probe.py'
    helper.write_text(
        'import sys,json\n'
        + 'sys.path.insert(0, ' + repr(str(tmp_path)) + ')\n'
        + 'import portable_fixture\n'
        + "print(json.dumps({'prefix':sys.pycache_prefix,'value':portable_fixture.VALUE}))\n",
        encoding='utf-8')
    completed = subprocess.run(desktop_file_io._worker_command(helper),
        capture_output=True, check=True, encoding='utf-8')
    value = json.loads(completed.stdout)
    assert Path(value['prefix']) == cache and value['value'] == 42
    assert not (tmp_path / '__pycache__').exists()
    assert list(cache.rglob('portable_fixture*.pyc'))


def test_native_mcp_inherits_limited_cache_environment(monkeypatch, tmp_path):
    paths = cache_environment(monkeypatch, tmp_path)
    seen = {}
    def capture(payload, **kwargs):
        seen.update(payload['environment'])
        return {'ok': True}, 0
    monkeypatch.setattr(desktop_file_io, 'mcp_request', capture)
    result = desktop_mcp.execute_native(['fixture.exe'], {}, cwd=tmp_path,
        environment={'FIXTURE_SERVER_VALUE': 'fixture'}, timeout=5, max_bytes=1024)
    assert result == {'ok': True}
    for name, value in paths.items():
        assert seen[name] == value
    assert seen['FIXTURE_SERVER_VALUE'] == 'fixture'
    assert 'LEARNGRAPH_MASTER_KEY' not in seen
