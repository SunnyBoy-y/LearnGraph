import json

import httpx
import pytest

from app.providers.ports.model import ProviderChatMessage
from app.providers.remote.openai import OpenAICompatibleChatProvider, OpenAIResponsesProvider, ProviderHTTPError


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
    p = relay(requests, error='unsupported parameter prompt_cache_key')
    for _ in range(2):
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
