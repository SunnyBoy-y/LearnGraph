"""Regression cases for the installed Windows coding harness; no external network."""
import os
import sys
import time

import pytest

from app.services import desktop_processes
from tests.unit.test_desktop_preview import native, dispatch

pytestmark = pytest.mark.skipif(os.name != 'nt' and sys.platform != 'darwin', reason='Native desktop host (Windows or macOS)')



def test_completed_tests_repeat_history_is_scoped_and_logs_are_incremental(native, monkeypatch):
    runtime, _, root = native
    root.mkdir(exist_ok=True)
    script = root / 'check.py'
    args = {'command': 'python check.py'}
    script.write_text('print("first")\nraise SystemExit(7)')
    def start():
        result, _ = dispatch(runtime, 'desktop_run_command', args)
        return result['process_id']
    def get(pid, **kw):
        return dispatch(runtime, 'desktop_get_command', {'process_id': pid, 'wait_seconds': 5, **kw})[0]
    first = start()
    failure = get(first)
    assert failure['exit_code'] == 7
    script.write_text('print("fixed")')
    second = start()
    assert second != first and get(second)['exit_code'] == 0
    assert get(first)['duration_ms'] == failure['duration_ms']
    assert get(first, offset=failure['next_offset'])['output'] == ''
    assert get(first, offset=2)['output'].startswith('rst')
    jobs, _ = dispatch(runtime, 'desktop_list_processes', {})
    assert {p['process_id'] for p in jobs['processes']} == {first, second}
    assert not desktop_processes.list_processes(runtime, 'other-chat')['processes']
    monkeypatch.setattr(desktop_processes, 'HISTORY_TTL', 0)
    assert get(first)['error'] == 'desktop_process_not_found'


def test_running_job_reuse_and_stable_stop(native):
    runtime, _, _ = native
    args = {'command': 'python -c "import time; time.sleep(15)"'}
    job, _ = dispatch(runtime, 'desktop_run_command', args)
    dup, _ = dispatch(runtime, 'desktop_run_command', args)
    assert dup['reused'] and job['process_id'] == dup['process_id']
    stopped, _ = dispatch(runtime, 'desktop_stop_command', {'process_id': job['process_id']})
    time.sleep(.12)
    assert stopped['canceled'] and stopped['exit_code'] is None
    assert dispatch(runtime, 'desktop_get_command', {'process_id': job['process_id']})[0] == stopped


@pytest.mark.parametrize('code', [0, 3])
def test_long_output_does_not_kill_program_or_strip_status(native, code):
    runtime, _, root = native
    root.mkdir(exist_ok=True)
    script = root / 'long.py'
    script.write_text('print(" M file")\nprint("x"*80000, flush=True)\nimport time\ntime.sleep(.15)\n'
                      'open("done", "w").close()\nprint("end  ")\nraise SystemExit(%d)' % code)
    for _ in range(2):
        result, meta = dispatch(runtime, 'desktop_shell_exec', {'command': 'python long.py'})
        assert result['exit_code'] == code and result['termination_reason'] == 'exited'
        assert result['truncated'] and result['total_output_bytes'] > 80000
        assert result['output'].startswith(' M file') and result['output'].endswith('end  ')
        assert len(result['output'].encode()) <= 65536
        assert (root / 'done').exists() and meta['status'] == ('failed' if code else 'completed')
        (root / 'done').unlink()


@pytest.mark.skipif(os.name != 'nt', reason='PowerShell-only steps')
@pytest.mark.parametrize('tool', ['desktop_run_command', 'desktop_shell_exec'])
def test_explicit_powershell_steps_stop_on_failure(native, tool):
    runtime, _, _ = native
    args = {'command': 'python -c "exit(9)"', 'then': ['echo should-not-run']}
    result, _ = dispatch(runtime, tool, args)
    if tool == 'desktop_run_command':
        result, _ = dispatch(runtime, 'desktop_get_command', {'process_id': result['process_id'], 'wait_seconds': 5})
    assert result['exit_code'] == 9 and 'should-not-run' not in result['output']


def test_native_catalog_defer_and_restore_without_changing_web():
    from app.services.runtime_tool_catalog import compact_definitions
    def catalog(names, active=()):
        items = [{'function': {'name': n, 'description': n}} for n in names]
        visible, _ = compact_definitions(items, management_names=set(), active_ids=set(active),
                                         active_families=set(), progressive=True)
        return [d['function']['name'] for d in visible]
    web = ['lg_capability_activate', 'feishu_doc_manage', 'get_news']
    desktop = web + ['desktop_grep', 'desktop_run_command']
    assert catalog(web) == ['lg_capability_activate']
    assert 'get_news' not in catalog(desktop)
    assert 'get_news' in catalog(desktop, ['runtime:get_news'])
    assert 'desktop_grep' in catalog(desktop)


def test_bounded_search_and_line_scoped_patch(native):
    import hashlib
    runtime, _, root = native
    file = root / 'repeat.py'
    raw = b'flag = True\r\n' * 2
    file.write_bytes(raw)
    (root / 'uv.lock').write_text('marker')
    (root / 'long.txt').write_text(('a' * 1500 + 'marker\n') * 30)
    opts = {'pattern': 'marker', 'exclude_generated': True, 'max_chars': 4096, 'max_line_length': 200}
    page = dispatch(runtime, 'desktop_grep', opts)[0]
    assert page['has_more'] and all('marker' in m['text'] and m['path'] == 'long.txt' for m in page['matches'])
    assert sum(len(m['path']) + len(m['text']) for m in page['matches']) <= 4096
    more = dispatch(runtime, 'desktop_grep', {**opts, 'offset': page['next_offset']})[0]
    assert more['matches'][0]['line'] == len(page['matches']) + 1
    args = {'files': [{'path': file.name, 'expected_sha256': hashlib.sha256(raw).hexdigest(),
                      'edits': [{'old_text': 'True', 'new_text': 'False', 'start_line': 2}]}]}
    assert 'error' not in dispatch(runtime, 'desktop_apply_patch', args)[0]
    assert file.read_bytes() == b'flag = True\r\nflag = False\r\n'
    assert dispatch(runtime, 'desktop_apply_patch', args)[0]['error'] == 'native_code_changed'


def test_project_search_pages_and_patch_preflight(native):
    runtime, _, root = native
    src = root / '中文 dir'
    src.mkdir(parents=True, exist_ok=True)
    for name in ['a.py', 'b.py', '.env', 'node_modules/c.py']:
        file = src / name
        file.parent.mkdir(exist_ok=True)
        file.write_bytes(b'\xef\xbb\xbfdef add():\r\n    return 1\r\n')
    def call(name, **args):
        return dispatch(runtime, 'desktop_' + name, args)[0]
    listing = call('glob', glob='**/*.py')
    assert len(listing['matches']) == 2, listing
    first = call('grep', pattern='add', max_matches=1)
    assert first['has_more'] and first['matches'][0]['line'] == 1
    second = call('grep', path='中文 dir', pattern=r'def\s+add', regex=True,
                  offset=first['next_offset'], context_lines=1)
    assert second['matches'][0]['context'][1] == '    return 1'
    assert 'error' in call('grep', pattern='[', regex=True)
    assert 'error' in call('glob', glob='*', path='../outside')
    files = []
    for entry in listing['matches']:
        page = call('read_file', **entry, start_line=2, end_line=2, include_line_numbers=True)
        assert page['content'] == '2:     return 1\r\n' and page['total_lines'] == 2
        files.append({**entry, 'expected_sha256': page['sha256'], 'edits': [
            {'old_text': 'add', 'new_text': 'sub'}, {'old_text': 'return 1', 'new_text': 'return 2'}]})
    bad = [files[0], {**files[1], 'expected_sha256': '0'*64}]
    assert call('apply_patch', files=bad)['error'] == 'native_code_changed'
    assert '+def sub' in call('apply_patch', files=files, dry_run=True)['files'][0]['diff']
    assert b'add' in (src / 'a.py').read_bytes()
    result = call('apply_patch', files=files)
    assert len(result['files']) == 2, result
    assert all((src / n).read_bytes() == b'\xef\xbb\xbfdef sub():\r\n    return 2\r\n' for n in ('a.py', 'b.py'))
    assert not list(src.glob('.learngraph-edit-*'))
    text = '行' * 45000 + '\nend'
    (root / 'long.txt').write_bytes(text.encode())
    page = call('read_file', path='long.txt')
    rest = call('read_file', path='long.txt', offset=page['next_offset'])
    assert page['content'] + rest['content'] == text and page['sha256'] == rest['sha256']
