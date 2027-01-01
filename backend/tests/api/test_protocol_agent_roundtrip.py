"""Drive the real chat loop and clock tool, with deterministic upstream HTTP only."""

import json

import httpx
import pytest

from app.providers.remote.anthropic import AnthropicMessagesProvider
from app.providers.remote.dashscope import DashScopeNativeProvider
from app.providers.remote.gemini import GeminiProvider
from app.providers.remote.ollama_cloud import OllamaCloudChatProvider
from app.providers.remote.openai import OpenAICompatibleChatProvider, OpenAIResponsesProvider, QwenChatProvider
from app.services.agent_tool_schemas.context import clock_tool_definitions


COMPAT = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
NAME = 'get_current_time'
ARGS = {'timezone': 'UTC'}
CALL = {'id': 'clock_1', 'type': 'function', 'function': {'name': NAME, 'arguments': json.dumps(ARGS)}}
ANSWER = 'The clock reported UTC.'


def upstream_turn(protocol, first):
    if protocol == 'openai_responses':
        item = ({'type': 'function_call', 'id': 'fc_1', 'call_id': CALL['id'], 'name': NAME,
                 'arguments': json.dumps(ARGS)} if first else
                {'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': ANSWER}]})
        events = [{'type': 'response.output_item.done', 'item': item},
                  {'type': 'response.completed', 'response': {'status': 'completed', 'output': [item]}}]
    elif protocol == 'gemini_native':
        part = {'functionCall': {'name': NAME, 'args': ARGS}, 'thoughtSignature': 'opaque'} if first else {'text': ANSWER}
        events = [{'candidates': [{'content': {'role': 'model', 'parts': [part]}, 'finishReason': 'STOP'}]}]
    elif protocol == 'anthropic_messages':
        events = [{'type': 'message_start', 'message': {'usage': {'input_tokens': 42}}}]
        if first:
            events.extend([
                {'type': 'content_block_start', 'index': 0,
                 'content_block': {'type': 'tool_use', 'id': CALL['id'], 'name': NAME, 'input': {}}},
                {'type': 'content_block_delta', 'index': 0,
                 'delta': {'type': 'input_json_delta', 'partial_json': json.dumps(ARGS)}},
            ])
        else:
            events.append({'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': ANSWER}})
        events.extend([{'type': 'message_delta', 'delta': {'stop_reason': 'tool_use' if first else 'end_turn'}},
                       {'type': 'message_stop'}])
    elif protocol == 'ollama_cloud':
        content = {'tool_calls': [{'function': {'name': NAME, 'arguments': ARGS}}]} if first else {'content': ANSWER}
        return httpx.Response(200, json={'message': {'role': 'assistant', **content}, 'done': True, 'done_reason': 'stop'})
    else:
        content = {'tool_calls': [{**CALL, 'index': 0}]} if first else {'content': ANSWER}
        finish = 'tool_calls' if first else 'stop'
        if protocol == 'dashscope_native':
            events = [{'output': {'choices': [{'message': content, 'finish_reason': finish}]}}]
        else:
            events = [{'choices': [{'delta': content, 'finish_reason': finish}]}]
    return httpx.Response(200, text=''.join(f'data: {json.dumps(event)}\n\n' for event in events),
                          headers={'content-type': 'text/event-stream'})


@pytest.mark.parametrize('protocol,adapter,url,suffix', [
    ('openai_responses', OpenAIResponsesProvider, 'https://api.openai.com/v1', '/responses'),
    ('openai_compatible_chat', OpenAICompatibleChatProvider, 'https://api.openai.com/v1', '/chat/completions'),
    ('qwen', QwenChatProvider, COMPAT, '/chat/completions'),
    ('openai_responses', OpenAIResponsesProvider, COMPAT, '/responses'),
    ('dashscope_native', DashScopeNativeProvider, COMPAT, '/generation'),
    ('anthropic_messages', AnthropicMessagesProvider, 'https://api.anthropic.com', '/messages'),
    ('gemini_native', GeminiProvider, 'https://generativelanguage.googleapis.com/v1beta', ':streamGenerateContent'),
    ('ollama_cloud', OllamaCloudChatProvider, 'https://ollama.com/v1', '/api/chat'),
])
def test_clock_tool_roundtrip_and_reload(
    client, register_user, auth_headers, stub_chat_service, monkeypatch, protocol, adapter, url, suffix,
):
    from app.api.routers import chat as router
    from app.services.chat import ChatService
    from app.services.agent_runtime import AgentToolRuntime

    requests = []
    executions = []
    clock = AgentToolRuntime._get_current_time

    def observe_clock(arguments):
        result = clock(arguments)
        executions.append(result)
        return result

    def send(request):
        requests.append(request)
        assert len(requests) <= 2 and request.url.path.endswith(suffix)
        return upstream_turn(protocol, len(requests) == 1)

    def service(*args, **kwargs):
        instance = stub_chat_service(*args, **kwargs)
        instance.model_provider = adapter(
            provider_id=instance.model_provider.provider_id, provider_type=protocol,
            model_id=instance.model_provider.model_id, base_url=url, api_key='fixture', transport=httpx.MockTransport(send),
        )
        return instance

    monkeypatch.setattr(AgentToolRuntime, '_get_current_time', staticmethod(observe_clock))
    monkeypatch.setattr(router, 'service', service)
    monkeypatch.setattr(ChatService, '_agent_tool_definitions', lambda *_a, **_k: clock_tool_definitions())
    token, workspace, *_ = register_user()
    headers = auth_headers(token, workspace)
    sid = client.post('/api/v1/sessions', headers=headers, json={'title': 'Clock'}).json()['id']
    path = f'/api/v1/sessions/{sid}/messages'
    response = client.post(f'{path}/stream', headers=headers, json={'content': 'What time is it in UTC?', 'agent_mode': True})
    assert response.status_code == 200, response.text[-1500:]
    events = [json.loads(line[5:])['type'] for line in response.text.splitlines() if line.startswith('data:')]
    assert 'message.failed' not in events and events.count('message.completed') == 1, response.text[-2000:]
    assert len(requests) == 2 and len(executions) == 1
    first, second = [json.loads(request.content) for request in requests]
    assert NAME in json.dumps(first.get('parameters', first)['tools'])
    assert executions[0]['timezone'] == 'UTC'
    assert json.dumps(second).count('unix_timestamp') == 1
    assert str(executions[0]['unix_timestamp']) in json.dumps(second)
    rows = client.get(path, headers=headers).json()['items']
    assert [row['content'] for row in rows if row['role'] == 'assistant'] == [ANSWER]
