import json

import httpx
import pytest
from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.models import ChatSession, Goal, Message, MessagePartRecord, MessageVersion, ProviderAttempt, UsageEvent
from app.providers.ports.model import ProviderStreamEvent
from app.providers.remote.openai import ProviderTransportError
from app.services.chat import ChatService


class ToolContinuationProvider:
    available = True
    remote_capability = True
    provider_id = 'stub-provider'
    model_id = 'stub-model'
    supports_structured_chat = True
    supports_agent_tools = True
    thinking_mode = 'medium'
    actual_reasoning_effort = 'medium'
    search_route = 'disabled'
    last_usage = {}

    def __init__(self, *, tool_rounds=1, permanent=False):
        self.tool_rounds = tool_rounds
        self.permanent = permanent
        self.calls = 0
        self.histories = []

    def stream_chat(self, messages, **kwargs):
        self.calls += 1
        self.histories.append([message.as_payload() for message in messages])
        if self.calls <= self.tool_rounds:
            yield ProviderStreamEvent('reasoning_delta', content='Read the goal state.')
            yield ProviderStreamEvent('text_delta', content='准备学习目标。')
            yield ProviderStreamEvent('tool_calls', tool_calls=[{
                'id': f'call_{self.calls}', 'type': 'function',
                'function': {'name': 'lg_goal_create', 'arguments': json.dumps({'title': f'RAG {self.calls}'})},
            }])
            yield ProviderStreamEvent('completed', finish_reason='tool_calls')
            return
        if self.permanent or self.calls == self.tool_rounds + 1:
            raise ProviderTransportError('DeepSeek chat stream transport failed (RemoteProtocolError)') from httpx.RemoteProtocolError('Server disconnected without sending a response.')
        yield ProviderStreamEvent('text_delta', content='目标草稿已创建，请确认。')
        yield ProviderStreamEvent('completed', finish_reason='stop')


def _events(body):
    return [json.loads(line[5:]) for line in body.splitlines() if line.startswith('data:')]


def _install(monkeypatch, provider, *, real_goals=False, tool_name='lg_goal_create', tool_result=None):
    from app.api.routers import chat as router
    executed = []

    def factory(db, context, settings, **kwargs):
        service = ChatService(db, context.workspace_id, context.principal.user_id,
            provider, settings=settings, retry_delays=(0,), retry_jitter_ratio=0)
        service._agent_skill_package_instructions = lambda **kwargs: 'goal-learning-route'
        service._agent_tool_definitions = lambda *args, **kwargs: [{'type': 'function', 'function': {'name': tool_name, 'parameters': {'type': 'object'}}}]

        def execute(call, domains, session_id, **kwargs):
            executed.append(call['id'])
            if tool_result is not None:
                return json.dumps(tool_result), dict(tool_result), []
            session = db.get(ChatSession, session_id)
            if not session.goal_id:
                goal = Goal(workspace_id=context.workspace_id, title='RAG', raw_prompt='学习 RAG', status='clarifying')
                db.add(goal)
                db.flush()
                session.goal_id = goal.id
                db.commit()
            return json.dumps({'goal_id': session.goal_id}), {'status': 'completed'}, []

        if real_goals:
            from app.services.chat_service_factory import build_agent_tool_runtime
            service.agent_tool_runtime = build_agent_tool_runtime(db, context, settings)
        else:
            service._execute_agent_tool = execute
        return service

    monkeypatch.setattr(router, 'service', factory)
    return executed


def _start(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    sid = client.post('/api/v1/sessions', headers=headers, json={'title': 'transport regression'}).json()['id']
    return headers, sid


@pytest.mark.parametrize('succeeds', [True, False])
@pytest.mark.parametrize('tool_name,part_type', [
    ('generate_image', 'image'),
    ('sandbox_publish_image', 'image'),
    ('sandbox_publish_web_app', 'subapp_artifact'),
    ('sandbox_publish_file', 'sandbox_artifact'),
    ('desktop_publish_file', 'sandbox_artifact'),
])
def test_tool_placeholder_has_one_live_terminal_event_per_version(
    client, register_user, auth_headers, monkeypatch, succeeds, tool_name, part_type,
):
    class ArtifactProvider(ToolContinuationProvider):
        def stream_chat(self, messages, **kwargs):
            self.calls += 1
            if self.calls % 2:
                yield ProviderStreamEvent('tool_calls', tool_calls=[{
                    'id': f'image-{self.calls}', 'type': 'function',
                    'function': {'name': tool_name, 'arguments': json.dumps({'prompt': 'square', 'title': 'Preview'})},
                }])
                yield ProviderStreamEvent('completed', finish_reason='tool_calls')
                return
            yield ProviderStreamEvent('text_delta', content='after tool')
            yield ProviderStreamEvent('completed', finish_reason='stop')

    result = ({'status': 'completed', 'artifact': {'type': part_type, 'data': {'title': 'Square'}}}
              if succeeds else {'status': 'failed', 'error_code': 'test_error', 'message': 'test failure'})
    provider = ArtifactProvider()
    executed = _install(monkeypatch, provider, tool_name=tool_name, tool_result=result)
    headers, sid = _start(client, register_user, auth_headers)
    path = f'/api/v1/sessions/{sid}/messages'
    message_id = None
    versions = set()
    for call_count in (2, 4):
        url = f'{path}/{message_id}/retry' if message_id else f'{path}/stream'
        payload = {'agent_mode': True}
        if not message_id:
            payload['content'] = 'Draw a square'
        response = client.post(url, headers=headers, json=payload)
        assert response.status_code == 200, response.text
        events = _events(response.text)
        parts = [e for e in events if (e['payload'].get('part') or {}).get('type') == part_type]
        status = 'completed' if succeeds else 'failed'
        # File cards are repositioned at finalization, not created a second time.
        moved = part_type == 'sandbox_artifact'
        expected = ['part.started', f'part.{status}'] + (['part.replaced'] if moved else [])
        assert [e['type'] for e in parts] == expected
        opened, closed = parts[:2]
        if moved:
            assert parts[2]['part_id'] == closed['part_id']
            assert parts[2]['payload']['answer_finalizing'] is True
            assert parts[2]['payload']['part']['status'] == status
            assert parts[2]['sequence'] > closed['sequence']
        assert opened['part_id'] == closed['part_id']
        assert opened['sequence'] < closed['sequence']
        assert opened['payload']['part']['content'] == 'Preview'
        assert opened['payload']['part']['sequence'] == closed['payload']['part']['sequence']
        assert closed['payload']['part']['status'] == status
        assert closed['payload']['part']['data']['progress_mode'] == status
        if succeeds:
            assert closed['payload']['part']['content'] == 'Square'
        else:
            assert closed['payload']['part']['data']['error_message'] == 'test failure'
        if tool_name == 'generate_image' and not succeeds:
            assert closed['payload']['part']['data']['error_code'] == 'test_error'
        if tool_name != 'generate_image':
            assert closed['payload']['part']['data']['phase'] == ('ready' if succeeds else 'failed')
        end = next(e for e in events if e['type'] == 'message.completed')
        assert closed['sequence'] < end['sequence']
        assert end['message_version_id'] not in versions
        versions.add(end['message_version_id'])
        message_id = end['message_id']
        with SessionLocal() as db:
            part = db.get(MessagePartRecord, closed['part_id'])
            assert part.message_version_id == end['message_version_id']
            assert part.status == status
            # The final answer registers placement after the tool terminal event.
            terminal_data = closed['payload']['part']['data']
            assert 'artifact_registry' not in terminal_data
            assert {k: v for k, v in part.data.items() if k != 'artifact_registry'} == terminal_data
            if moved:
                assert part.data == parts[2]['payload']['part']['data']
            else:
                assert part.data['artifact_registry']['placement'] == 'anchored'
        assert provider.calls == call_count
    assert executed == ['image-1', 'image-3']


def test_retry_events_match_attempts_and_versions_on_both_paths(client, register_user, auth_headers, monkeypatch):
    headers, sid = _start(client, register_user, auth_headers)
    path = f'/api/v1/sessions/{sid}/messages'
    version_ids = set()
    message_id = None
    for permanent in (False, False, True):
        provider = ToolContinuationProvider(tool_rounds=0, permanent=permanent)
        executed = _install(monkeypatch, provider)
        url = f'{path}/{message_id}/retry' if message_id else f'{path}/stream'
        response = client.post(url, headers=headers, json={} if message_id else {'content': 'retry contract'})
        assert response.status_code == 200, response.text
        events = _events(response.text)
        terminal = 'message.failed' if permanent else 'message.completed'
        assert [e['type'] for e in events if e['type'] in {'message.failed', 'message.completed', 'message.cancelled'}] == [terminal]
        end = next(e for e in events if e['type'] == terminal)
        if message_id:
            assert end['message_id'] == message_id
        message_id = end['message_id']
        version_id = end['message_version_id']
        assert version_id not in version_ids
        version_ids.add(version_id)
        retry = [e for e in events if e['type'].startswith('provider.retry.')]
        phases = ['scheduled', 'started'] + (['exhausted'] if permanent else [])
        assert [e['type'] for e in retry] == [f'provider.retry.{phase}' for phase in phases]
        assert all(e['message_id'] == message_id and e['message_version_id'] == version_id for e in retry)
        assert all(left['sequence'] < right['sequence'] for left, right in zip(retry, retry[1:] + [end]))
        budget = {'attempt_no': 2, 'max_retries': 1, 'max_attempts': None}
        error = 'DeepSeek chat stream transport failed (RemoteProtocolError)'
        assert retry[0]['payload'] == {**budget, 'error_category': 'upstream_transport', 'backoff_ms': 0, 'error_message': error}
        assert retry[1]['payload'] == budget
        if permanent:
            assert retry[2]['payload'] == {**budget, 'error_category': 'upstream_transport'}
        assert provider.calls == 2 and executed == []
        with SessionLocal() as db:
            version = db.get(MessageVersion, version_id)
            assert version.message_id == message_id
            assert version.status == terminal.split('.')[1]
            attempts = db.scalars(select(ProviderAttempt).where(
                ProviderAttempt.message_version_id == version_id,
            ).order_by(ProviderAttempt.attempt_no)).all()
            assert [(a.attempt_no, a.status) for a in attempts] == [(1, 'failed'), (2, version.status)]


def test_attempt_cap_and_retry_budget_remain_distinct_on_initial_and_manual_send(
    client, register_user, auth_headers, monkeypatch,
):
    from app.services import chat

    monkeypatch.setattr(chat, 'MAX_PROVIDER_STREAM_ATTEMPTS', 1)
    provider = ToolContinuationProvider(tool_rounds=0, permanent=True)
    _install(monkeypatch, provider)
    headers, sid = _start(client, register_user, auth_headers)
    path = f'/api/v1/sessions/{sid}/messages'
    first = client.post(f'{path}/stream', headers=headers, json={'content': 'cap contract'})
    assert first.status_code == 200
    initial = _events(first.text)
    message_id = next(e['message_id'] for e in initial if e['type'] == 'message.failed')
    again = client.post(f'{path}/{message_id}/retry', headers=headers, json={})
    assert again.status_code == 200
    assert provider.calls == 2
    # Historical contract: the initial call reports the global cap here;
    # regeneration reports the size of its transport-only retry budget.
    for events, reported_retries in [(initial, 0), (_events(again.text), 1)]:
        retry_events = [e for e in events if e['type'].startswith('provider.retry.')]
        assert [e['type'] for e in retry_events] == ['provider.retry.exhausted']
        assert retry_events[0]['payload'] == {
            'attempt_no': 1, 'max_attempts': 1, 'max_retries': reported_retries,
            'error_category': 'upstream_transport',
        }
        terminal = [e for e in events if e['type'] == 'message.failed']
        assert len(terminal) == 1 and terminal[0]['sequence'] > retry_events[0]['sequence']


def test_partial_stream_retries_roll_back_text_but_keep_usage_and_boundary(client, register_user, auth_headers, monkeypatch):
    class PartialProvider(ToolContinuationProvider):
        def stream_chat(self, messages, **kwargs):
            self.calls += 1
            self.last_request_id = f'call-{self.calls}'
            self.last_usage = {
                'input_tokens': 50 + self.calls, 'output_tokens': 10 + self.calls,
                'cached_input_tokens': 4, 'cache_creation_input_tokens': 3, 'reasoning_tokens': 2,
            }
            if self.calls % 2:
                yield ProviderStreamEvent('text_delta', content='discard-this-partial')
                raise ProviderTransportError('transient disconnect')
            yield ProviderStreamEvent('text_delta', content=f'completed-{self.calls}')
            yield ProviderStreamEvent('completed', finish_reason='stop')

    provider = PartialProvider()
    executed = _install(monkeypatch, provider)
    headers, sid = _start(client, register_user, auth_headers)
    path = f'/api/v1/sessions/{sid}/messages'
    message_id = None
    for calls in (2, 4):
        url = f'{path}/{message_id}/retry' if message_id else f'{path}/stream'
        response = client.post(url, headers=headers, json={} if message_id else {'content': 'partial stream'})
        assert response.status_code == 200, response.text
        events = _events(response.text)
        types = [event['type'] for event in events]
        assert types.count('message.completed') == types.count('answer.started') == 1
        assert 'message.failed' not in types and 'message.cancelled' not in types
        boundary = events[types.index('answer.started')]
        part_id = boundary['payload']['final_part_id']
        assert part_id == boundary['part_id']
        assert boundary['payload']['data'] == {'kind': 'final_answer'}
        assert boundary['payload']['thinking_duration_ms'] >= 0
        replaced = next(e for e in events if e['type'] == 'part.replaced' and e['part_id'] == part_id)
        assert replaced['payload']['reason'] == 'upstream_transport_retry'
        assert replaced['payload']['part']['content'] == ''
        assert types.index('answer.started') < events.index(replaced) < types.index('provider.retry.scheduled')
        assert types.index('provider.retry.scheduled') < types.index('provider.retry.started') < types.index('message.completed')
        message_id = boundary['message_id']
        assert provider.calls == calls and not executed
        with SessionLocal() as db:
            message = db.get(Message, message_id)
            assert message.content == f'completed-{calls}'
            assert message.provider_trace['final_answer_started_at'] == boundary['payload']['started_at']
            assert message.provider_trace['thinking_duration_ms'] == boundary['payload']['thinking_duration_ms']
            assert db.get(MessagePartRecord, part_id).data['kind'] == 'final_answer'
            usage = db.scalars(select(UsageEvent).where(
                UsageEvent.workspace_id == message.workspace_id, UsageEvent.provider_id == provider.provider_id,
            )).all()
            assert len(usage) == calls
            assert sorted((u.attempt, u.input_tokens, u.output_tokens, u.cached_input_tokens,
                           u.cache_creation_input_tokens, u.reasoning_tokens, u.pricing_snapshot['remote_request_id'])
                          for u in usage) == sorted((1 if i % 2 else 2, 50 + i, 10 + i, 4, 3, 2, f'call-{i}')
                                                   for i in range(1, calls + 1))


def test_goal_continuation_recovers_without_reexecuting_tools(client, register_user, auth_headers, monkeypatch):
    provider = ToolContinuationProvider()
    executed = _install(monkeypatch, provider)
    headers, sid = _start(client, register_user, auth_headers)
    response = client.post(f'/api/v1/sessions/{sid}/messages/stream', headers=headers,
        json={'content': '学习 RAG', 'agent_mode': True, 'goal_mode': True})
    assert response.status_code == 200, response.text
    types = [event['type'] for event in _events(response.text)]
    assert 'provider.retry.scheduled' in types
    assert 'message.completed' in types
    assert executed == ['call_1']
    assert provider.histories[1] == provider.histories[2]
    with SessionLocal() as db:
        assert db.get(ChatSession, sid).goal_id is not None
        mid = _events(response.text)[-1]['message_id']
        assert db.get(Message, mid).provider_trace['attempts'] == 3
    assistant = client.get(f'/api/v1/sessions/{sid}/messages', headers=headers).json()['items'][-1]
    assert all(part['status'] == 'completed' for part in assistant['parts'])


def test_real_goal_tool_binds_one_draft_across_transport_retry(client, register_user, auth_headers, monkeypatch):
    provider = ToolContinuationProvider()
    _install(monkeypatch, provider, real_goals=True)
    headers, sid = _start(client, register_user, auth_headers)
    response = client.post(f'/api/v1/sessions/{sid}/messages/stream', headers=headers,
        json={'content': '学习 RAG', 'agent_mode': True, 'goal_mode': True})
    assert response.status_code == 200, response.text
    assert any(event['type'] == 'message.completed' for event in _events(response.text))
    with SessionLocal() as db:
        session = db.get(ChatSession, sid)
        goal = db.get(Goal, session.goal_id)
        assert goal.title == 'RAG 1'
        assert goal.raw_prompt == '学习 RAG'
        assert goal.status == 'clarifying'
        assert len(list(db.scalars(select(Goal).where(Goal.workspace_id == session.workspace_id)))) == 1


def test_exhausted_connection_error_keeps_completed_parts_terminal(client, register_user, auth_headers, monkeypatch):
    provider = ToolContinuationProvider(permanent=True)
    executed = _install(monkeypatch, provider)
    headers, sid = _start(client, register_user, auth_headers)
    response = client.post(f'/api/v1/sessions/{sid}/messages/stream', headers=headers,
        json={'content': '学习 RAG', 'agent_mode': True, 'goal_mode': True})
    assert response.status_code == 200, response.text
    events = _events(response.text)
    assert any(e['type'] == 'provider.retry.exhausted' for e in events)
    assert any(e['type'] == 'message.failed' for e in events)
    assert executed == ['call_1']
    assistant = client.get(f'/api/v1/sessions/{sid}/messages', headers=headers).json()['items'][-1]
    assert assistant['status'] == 'failed'
    with SessionLocal() as db:
        parts = list(db.scalars(select(MessagePartRecord).where(MessagePartRecord.message_version_id == events[-1]['message_version_id'])))
        assert not any(part.status in {'pending', 'streaming'} for part in parts)
        assert all(part.status == 'completed' for part in parts if part.part_type in {'tool_call', 'agent_step', 'reasoning_content'})


def test_manual_retry_tool_rounds_do_not_spend_connection_retry_budget(client, register_user, auth_headers, monkeypatch):
    provider = ToolContinuationProvider(permanent=True)
    _install(monkeypatch, provider)
    headers, sid = _start(client, register_user, auth_headers)
    initial = client.post(f'/api/v1/sessions/{sid}/messages/stream', headers=headers,
        json={'content': '学习 RAG', 'agent_mode': True, 'goal_mode': True})
    mid = _events(initial.text)[-1]['message_id']
    provider = ToolContinuationProvider(tool_rounds=6)
    executed = _install(monkeypatch, provider)
    response = client.post(f'/api/v1/sessions/{sid}/messages/{mid}/retry', headers=headers, json={})
    assert response.status_code == 200, response.text
    types = [event['type'] for event in _events(response.text)]
    assert 'provider.retry.scheduled' in types
    assert 'message.completed' in types
    assert len(executed) == 6
    assert provider.histories[-2] == provider.histories[-1]
    assistant = client.get(f'/api/v1/sessions/{sid}/messages', headers=headers).json()['items'][-1]
    with SessionLocal() as db:
        assert db.get(Message, mid).provider_trace['attempts'] == 8
        assert db.get(Message, mid).content == '目标草稿已创建，请确认。'
    texts = [p for p in assistant['parts'] if p['type'] == 'text']
    assert [p['content'] for p in texts if p['data'].get('kind') == 'plan_narration'] == ['准备学习目标。'] * 6
    assert [p['content'] for p in texts if p['data'].get('kind') == 'final_answer'] == ['目标草稿已创建，请确认。']
    assert sum(e['type'] == 'part.replaced' and e['payload'].get('reason') == 'agent_tool_round'
               for e in _events(response.text)) == 6
    assert all(part['status'] == 'completed' for part in assistant['parts'])


def test_agent_commentary_send_retry_reload(client, register_user, auth_headers, monkeypatch):
    class ProgressProvider(ToolContinuationProvider):
        def stream_chat(self, messages, **kwargs):
            self.calls += 1
            yield ProviderStreamEvent('commentary', content='我先核对目标。')
            yield ProviderStreamEvent('text_delta', content='目标已确认。')
            yield ProviderStreamEvent('completed', finish_reason='stop')

    provider = ProgressProvider()
    _install(monkeypatch, provider)
    headers, sid = _start(client, register_user, auth_headers)
    path = f'/api/v1/sessions/{sid}/messages'

    def check(response):
        events = _events(response.text)
        assert 'message.completed' in [event['type'] for event in events], response.text[-1000:]
        parts = [event['payload']['part'] for event in events
                 if event['type'] in ('part.completed', 'part.delta') and event['payload']['part']['type'] == 'text']
        assert parts[0]['data']['kind'] == 'commentary'
        answer = client.get(path, headers=headers).json()['items'][-1]
        assert answer['content'] == '目标已确认。'
        assert [p['content'] for p in answer['parts'] if p['type'] == 'text'] == ['我先核对目标。', '目标已确认。']
        return answer['id']

    mid = check(client.post(f'{path}/stream', headers=headers, json={'content': '核对目标', 'agent_mode': True}))
    check(client.post(f'{path}/{mid}/retry', headers=headers, json={'agent_mode': True}))
    assert provider.calls == 2
