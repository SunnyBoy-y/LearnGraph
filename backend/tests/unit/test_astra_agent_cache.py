import json

import httpx
import pytest

from app.providers.ports.model import ProviderChatMessage
from app.providers.remote.openai import OpenAICompatibleChatProvider, OpenAIResponsesProvider, ProviderHTTPError


@pytest.fixture(autouse=True)
def isolate_endpoint_negotiation(monkeypatch):
    from app.providers.remote.openai import _StreamingHTTPProvider
    monkeypatch.setattr(_StreamingHTTPProvider, "_cache_rejections", {})


def relay(requests, provider=OpenAICompatibleChatProvider, *, error=None, capabilities=None):
    def handle(request):
        body = json.loads(request.content)
        requests.append(body)
        if error and 'prompt_cache_key' in body:
            return httpx.Response(422, json={'error': error})
        if 'messages' in body:
            data = {'choices': [{'index': 0, 'delta': {'content': 'ok'}, 'finish_reason': 'stop'}],
                    'usage': {'prompt_tokens': 2000, 'completion_tokens': 1, 'input_tokens_details': {'cached_tokens': 1024}}}
        else:
            data = {'type': 'response.completed', 'response': {'output': [], 'status': 'completed',
                    'usage': {'input_tokens': 2000, 'output_tokens': 1, 'input_tokens_details': {'cached_tokens': 1024}}}}
        return httpx.Response(200, text=f'data: {json.dumps(data)}\n\ndata: [DONE]\n\n')

    p = provider(provider_id='relay', model_id='gpt-6.3-astra', base_url='https://example.invalid/v1',
                 api_key='fixture', transport=httpx.MockTransport(handle), capabilities=capabilities)
    p.bind_prompt_cache_scope('workspace', 'actor', 'session-a')
    return p


@pytest.mark.parametrize('provider', [OpenAICompatibleChatProvider, OpenAIResponsesProvider])
def test_astra_incremental_wire(provider):
    requests = []
    p = relay(requests, provider)
    history = [ProviderChatMessage('user', 'first')]
    list(p.stream_chat(history))
    history.extend([ProviderChatMessage('assistant', 'ok'), ProviderChatMessage('user', 'second')])
    list(p.stream_chat(history))
    assert p.last_usage['cached_input_tokens'] == 1024
    assert p.last_prompt_cache_diagnostics['cache_key_sent']
    assert requests[0]['prompt_cache_key'] == requests[1]['prompt_cache_key']
    field = 'messages' if 'messages' in requests[0] else 'input'
    assert requests[1][field][:len(requests[0][field])] == requests[0][field]
    p.bind_prompt_cache_scope('workspace', 'actor', 'session-b')
    list(p.stream_chat(history))
    assert requests[2]['prompt_cache_key'] != requests[0]['prompt_cache_key']


def test_rejection_falls_back_only_once():
    requests = []
    for _ in range(2):
        p = relay(requests, error='unsupported parameter prompt_cache_key')
        list(p.stream_chat([ProviderChatMessage('user', 'hello')]))
        assert p.last_prompt_cache_diagnostics['cache_key_fallback']
    assert ['prompt_cache_key' in body for body in requests] == [True, False, False]


def test_no_retry_on_other_errors():
    requests = []
    with pytest.raises(ProviderHTTPError):
        list(relay(requests, error='unknown model').stream_chat([ProviderChatMessage('user', 'hello')]))
    assert len(requests) == 1


def test_opt_out():
    requests = []
    list(relay(requests, capabilities={'prompt_cache_key': False}).stream_chat([ProviderChatMessage('user', 'hello')]))
    assert 'prompt_cache_key' not in requests[0]


def test_relay_system_rejection_and_tool_continuation(monkeypatch):
    monkeypatch.setattr(OpenAIResponsesProvider, '_developer_relays', {})
    requests = []
    output = [
        {'type': 'reasoning', 'id': 'rs_1', 'encrypted_content': 'opaque', 'summary': []},
        {'type': 'function_call', 'call_id': 'call_1', 'name': 'lg_goal_read', 'arguments': '{}'},
    ]

    def handle(request):
        body = json.loads(request.content)
        requests.append(body)
        if body['input'][0]['role'] == 'system':
            return httpx.Response(400, json={'error': {'message': 'System messages are not allowed'}})
        items = [] if body['input'][-1]['type'] == 'function_call_output' else output
        event = {'type': 'response.completed', 'response': {'status': 'completed', 'output': items}}
        return httpx.Response(200, text=f'data: {json.dumps(event)}\n\n')

    def provider(model='gpt-6.3-astra'):
        p = OpenAIResponsesProvider(provider_id='relay', model_id=model, api_key='fixture',
                                   base_url='https://relay.invalid/v1', transport=httpx.MockTransport(handle))
        p.bind_prompt_cache_scope('w', 'a', 's')
        return p

    messages = [ProviderChatMessage('system', 'stable'),
                ProviderChatMessage('system', 'runtime', context_kind='turn_runtime_policy'),
                ProviderChatMessage('user', 'question')]
    tools = [{'type': 'function', 'function': {'name': 'lg_goal_read', 'parameters': {'type': 'object'}}}]
    events = list(provider().stream_chat(messages, tools=tools))
    first, retry = requests
    assert retry['input'][0]['role'] == 'developer'
    assert retry['input'][0]['content'][0]['text'] == 'stable'
    assert retry['instructions'] == 'runtime'
    assert retry['input'][1:] == first['input'][2:]
    assert first['prompt_cache_key'] == retry['prompt_cache_key']
    assert first['tools'] == retry['tools']
    assert 'prompt_cache_options' not in retry
    assert events[-2].tool_calls[0]['id'] == 'call_1'
    messages.extend([ProviderChatMessage('assistant', response_items=events[-1].response_items),
                     ProviderChatMessage('tool', 'confirmed', tool_call_id='call_1')])
    list(provider().stream_chat(messages, tools=tools))
    assert len(requests) == 3
    assert requests[-1]['input'] == retry['input'] + output + [
        {'type': 'function_call_output', 'call_id': 'call_1', 'output': 'confirmed'}]
    list(provider('another-model').stream_chat(messages, tools=tools))
    assert len(requests) == 5


@pytest.mark.parametrize('status,error,count', [(422, 'System messages are not allowed', 2),
                                               (400, 'Invalid tool schema', 1),
                                               (503, 'System messages are not allowed', 1)])
def test_role_retry_is_bounded_and_failed_attempts_are_not_cached(monkeypatch, status, error, count):
    monkeypatch.setattr(OpenAIResponsesProvider, '_developer_relays', {})
    requests = []

    def handle(request):
        requests.append(json.loads(request.content))
        return httpx.Response(status, json={'error': error})

    p = OpenAIResponsesProvider(provider_id='relay', model_id='model', api_key='fixture',
                                base_url='https://relay.invalid/v1', transport=httpx.MockTransport(handle))
    for _ in range(2):
        with pytest.raises(ProviderHTTPError):
            list(p.stream_chat([ProviderChatMessage('system', 'policy'), ProviderChatMessage('user', 'hi')]))
    assert len(requests) == count * 2
    assert requests[count]['input'][0]['role'] == 'system'
