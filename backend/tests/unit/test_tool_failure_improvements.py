"""Focused regression tests for desktop & shared agent tool failure fixes."""
import hashlib
import json
from types import SimpleNamespace as NS

import pytest

from app.core.errors import AppError
from app.services import agent_tool_batch, desktop_source
from app.services.agent_runtime import _classify_tool_failure
from app.services.chat import ChatService


def _source_helpers():
    def relative_name(path, allow_root=False):
        if not path and allow_root:
            return ''
        return str(path).replace('\\', '/').lstrip('/')

    def target_in(root, name):
        return (root / name).resolve() if name else root.resolve()

    def snapshot(root, rel, limit):
        target = (root / rel).resolve()
        data = target.read_bytes()
        return {'sha256': hashlib.sha256(data).hexdigest()}, data

    class _Fail(AppError):
        def __init__(self, code, message, status_code=400):
            super().__init__(status_code, code, message)

    return {
        'relative_name': relative_name,
        'target_in': target_in,
        'snapshot': snapshot,
        'FileFailure': _Fail,
    }


def test_desktop_grep_and_glob_support_single_file_path(tmp_path):
    target = tmp_path / 'sample.py'
    target.write_text('alpha = 1\nbeta = 2\nalpha_two = 3\n', encoding='utf-8')
    helpers = _source_helpers()

    grep_res = desktop_source.search(
        tmp_path,
        {'action': 'grep', 'path': 'sample.py', 'pattern': 'alpha'},
        helpers,
    )
    assert grep_res['scanned'] == 1
    assert [m['line'] for m in grep_res['matches']] == [1, 3]
    assert grep_res['matches'][0]['path'] == 'sample.py'

    glob_res = desktop_source.search(
        tmp_path,
        {'action': 'glob', 'path': 'sample.py', 'glob': '*.py'},
        helpers,
    )
    assert glob_res['matches'] == [{'path': 'sample.py'}]

    with pytest.raises(AppError) as missing_exc:
        desktop_source.search(
            tmp_path,
            {'action': 'grep', 'path': 'does_not_exist.py', 'pattern': 'x'},
            helpers,
        )
    assert missing_exc.value.code == 'native_directory_missing'


def test_desktop_apply_patch_reports_candidate_lines_and_current_sha(tmp_path):
    target = tmp_path / 'dup.py'
    content = 'x = 1\ny = 2\nx = 1\n'
    target.write_text(content, encoding='utf-8')
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    helpers = _source_helpers()

    class _NoopLock:
        def __init__(self, *_a):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

    with pytest.raises(AppError) as amb_exc:
        desktop_source.patch(
            tmp_path,
            {'files': [{'path': 'dup.py', 'expected_sha256': digest, 'edits': [{'old_text': 'x = 1', 'new_text': 'x = 2'}]}]},
            helpers,
            _NoopLock,
        )
    assert amb_exc.value.code == 'native_code_target_ambiguous'
    assert 'lines 1, 3' in amb_exc.value.message

    with pytest.raises(AppError) as zero_exc:
        desktop_source.patch(
            tmp_path,
            {'files': [{'path': 'dup.py', 'expected_sha256': digest, 'edits': [{'old_text': 'not_here', 'new_text': 'z'}]}]},
            helpers,
            _NoopLock,
        )
    assert zero_exc.value.code == 'native_code_target_ambiguous'
    assert 'found 0 matches' in zero_exc.value.message

    with pytest.raises(AppError) as sha_exc:
        desktop_source.patch(
            tmp_path,
            {'files': [{'path': 'dup.py', 'expected_sha256': '0' * 64, 'edits': [{'old_text': 'y = 2', 'new_text': 'y = 3'}]}]},
            helpers,
            _NoopLock,
        )
    assert sha_exc.value.code == 'native_code_changed'
    assert digest in sha_exc.value.message


def test_classify_tool_failure_covers_high_frequency_codes():
    assert _classify_tool_failure('native_directory_missing', 'missing')['recovery']['suggested_tool'] == 'desktop_list_files'
    assert _classify_tool_failure('native_code_target_ambiguous', 'amb')['recovery']['suggested_tool'] == 'desktop_read_file'
    assert _classify_tool_failure('subapp_bundle_output_missing', 'missing')['category'] == 'validation'
    assert _classify_tool_failure('im_send_needs_explicit_request', 'auth')['category'] == 'authorization_required'
    assert _classify_tool_failure('turn_tool_unavailable', 'no')['retryable'] is False
    assert _classify_tool_failure('sandbox_user_concurrency_limit', 'busy')['category'] == 'transient'
    assert _classify_tool_failure('sandbox_workspace_quota_exceeded', 'full')['category'] == 'quota'


def test_agent_tool_batch_failure_outcome_has_structured_fields():
    entry = agent_tool_batch.AgentToolRunEntry(
        position=0,
        tool_call={'id': 'call_1', 'function': {'name': 'fetch_web_page', 'arguments': '{}'}},
        tool_name='fetch_web_page',
        run_id='run_1',
    )
    outcome = agent_tool_batch._failure_outcome(entry, 'fetch_provider_failed', 'Upstream timeout')
    payload = json.loads(outcome.content)
    assert payload['ok'] is False
    assert payload['error'] == 'fetch_provider_failed'
    assert payload['category'] == 'transient'
    assert payload['retryable'] is True
    assert outcome.meta['error_code'] == 'fetch_provider_failed'
    assert outcome.meta['error_category'] == 'transient'


def test_chat_service_guard_failure_and_repeated_failure_blocking():
    svc = ChatService.__new__(ChatService)
    content, meta, sources = svc._tool_guard_failure('turn_tool_unavailable', 'Blocked')
    assert sources == []
    assert meta['error_code'] == 'turn_tool_unavailable'
    assert meta['error_category'] == 'permission'
    assert meta['retryable'] is False
    assert json.loads(content)['ok'] is False

    svc._tool_failure_tracker = {}
    key = svc._tool_failure_key('desktop_grep', {'path': 'a.py'}, assistant_message_id='m1', source_message_id='u1')
    assert key is not None
    assert svc._tool_failure_key('desktop_get_command', {'process_id': 'p1'}, assistant_message_id='m1', source_message_id='u1') is None

    svc._record_tool_outcome_for_guard(key, {'status': 'failed'})
    svc._record_tool_outcome_for_guard(key, {'status': 'failed'})
    assert svc._tool_failure_tracker[key] == 2
    svc._record_tool_outcome_for_guard(key, {'status': 'completed'})
    assert key not in svc._tool_failure_tracker
