import json
from dataclasses import replace

import httpx
import pytest

from app.providers.model_options import resolve_model_call_options
from app.providers.ports.model import ProviderChatMessage as Message
from app.providers.remote.gemini import GeminiProvider, discover_gemini_models, gemini_base_url
from app.providers.remote.openai import (
    OpenAIResponsesProvider, ProviderHTTPError, ProviderInvalidUrlError, ProviderPayloadTooLargeError,
    ProviderResponseError, ProviderTimeoutError, ProviderTransportError,
)

BASE = 'https://relay.invalid/gemini'
MODEL = 'gemini-3-flash-preview'
USER = Message(role='user', content='hello')
TOOLS = [{'type': 'function', 'function': {'name': 'lookup', 'description': 'Lookup', 'parameters': {
    'type': 'object', 'properties': {'id': {'type': 'integer'}}, 'required': ['id'], 'additionalProperties': False,
}}}]


def provider(callback, **kwargs):
    return GeminiProvider(provider_id='test', base_url=BASE, api_key=' fixture-key ', model_id='models/' + MODEL,
                          transport=httpx.MockTransport(callback), **kwargs)


def candidate(*parts, finish='STOP', **extra):
    row = {'content': {'role': 'model', 'parts': list(parts)}, **extra}
    if finish:
        row['finishReason'] = finish
    return {'candidates': [row]}


def stream(*items):
    return httpx.Response(200, text=''.join(f'data: {json.dumps(item)}\n\n' for item in items),
                          headers={'content-type': 'text/event-stream', 'x-request-id': 'abc'})


@pytest.mark.parametrize('path,expected', [('', '/v1beta'), ('/v1/', '/v1'), ('/v1beta/models/', '/v1beta'),
                                            ('/v1alpha', '/v1alpha'), ('/team/', '/team/v1beta')])
def test_endpoint(path, expected):
    assert gemini_base_url(BASE + path) == BASE + expected


@pytest.mark.parametrize('url', ['example.invalid', 'file:///secret', 'https://bad.invalid:bad',
                                 BASE + '?key=secret', BASE + '#abc', BASE + '/v1beta/openai/', 'https://a:b@relay.invalid'])
def test_bad_endpoint(url):
    with pytest.raises(ProviderInvalidUrlError) as caught:
        gemini_base_url(url)
    assert 'secret' not in str(caught.value)


def test_discovery():
    def respond(request):
        assert request.headers['x-goog-api-key'] == 'fixture' and 'authorization' not in request.headers
        assert request.headers['x-test'] == 'abc' and request.url.path == '/gemini/v1beta/models'
        if not request.url.query:
            return httpx.Response(200, json={'models': [
                {'name': 'models/b', 'supportedGenerationMethods': ['generateContent']},
                {'name': 'models/embed', 'supportedGenerationMethods': ['embedContent']},
            ], 'nextPageToken': 'page +/='})
        assert dict(request.url.params) == {'pageToken': 'page +/='}
        return httpx.Response(200, json={'models': [{'name': 'a'}, {'name': 'models/b'}]})

    result = discover_gemini_models(base_url=BASE, api_key='fixture', extra_headers={
        'X-Goog-Api-Key': 'ignored', 'X-Test': 'abc', 'Authorization': 'unused'}, transport=httpx.MockTransport(respond))
    assert result == ['a', 'b']


@pytest.mark.parametrize('data', [{}, {'models': [1]}, {'models': [{'name': '../bad'}]},
                                   {'models': [{'supportedGenerationMethods': 'wrong'}]},
                                   {'models': [], 'nextPageToken': 'repeated'}])
def test_invalid_discovery(data):
    with pytest.raises(ProviderResponseError):
        discover_gemini_models(base_url=BASE, api_key='test',
                               transport=httpx.MockTransport(lambda r: httpx.Response(200, json=data)))


def test_stream_native_media_search_usage():
    options = resolve_model_call_options({'provider_family': 'gemini_native'}, MODEL, search_route='model_native')

    def respond(request):
        assert request.method == 'POST'
        assert str(request.url) == f'{BASE}/v1beta/models/{MODEL}:streamGenerateContent?alt=sse'
        assert request.headers['x-goog-api-key'] == 'fixture-key' and 'authorization' not in request.headers
        body = json.loads(request.content)
        assert set(body) == {'systemInstruction', 'contents', 'tools', 'generationConfig'}
        assert body['systemInstruction'] == {'parts': [{'text': 'system'}, {'text': 'policy'}]}
        assert [row['role'] for row in body['contents']] == ['user', 'model', 'user']
        assert body['contents'][-1]['parts'] == [{'text': 'media'}, *[
            {'inlineData': {'mimeType': mime, 'data': 'YWJj'}} for mime in ['image/jpeg', 'audio/wav', 'video/mp4']]]
        assert body['tools'] == [{'googleSearch': {}}]
        assert body['generationConfig']['thinkingConfig'] == {'includeThoughts': True, 'thinkingLevel': 'MEDIUM'}
        web = {'web': {'uri': 'https://source.invalid/page', 'title': 'Source'}}
        return stream({'usageMetadata': {'promptTokenCount': 19, 'cachedContentTokenCount': 4, 'toolUsePromptTokenCount': 2}},
                      candidate({'text': 'summary', 'thought': True}, finish=None),
                      candidate({'text': 'a'}, finish=None),
                      candidate({'text': 'b'}, groundingMetadata={'groundingChunks': [web, web, {}]}),
                      {'usageMetadata': {'candidatesTokenCount': 10, 'thoughtsTokenCount': 7, 'toolUsePromptTokenCount': 2},
                       'responseId': 'resp'})

    adapter = provider(respond, call_options=options, capabilities={'supports_audio_input': True, 'supports_video_input': True})
    messages = [Message('system', 'system'), USER, Message('assistant', 'hi'), Message('system', 'policy'),
                Message('user', 'media', content_parts=[{'type': 'input_image', 'image_url': 'data:image/jpeg;base64,YWJj'},
                    {'type': 'input_audio', 'input_audio': {'format': 'wav', 'data': 'YWJj'}},
                    {'type': 'input_video', 'video_url': 'data:video/mp4;base64,YWJj'}])]
    events = list(adapter.stream_chat(messages))
    assert [e.type for e in events] == ['reasoning_delta', 'text_delta', 'text_delta', 'completed']
    assert events[0].reasoning_kind == 'summary' and events[-1].finish_reason == 'stop'
    assert adapter.last_request_id == 'resp'
    assert adapter.last_usage == {'input_tokens': 21, 'cached_input_tokens': 4, 'output_tokens': 17, 'reasoning_tokens': 7}
    assert adapter.last_sources == [{'url': 'https://source.invalid/page', 'title': 'Source'}]


def test_parallel_tools_keep_order_scope_and_signatures():
    parts = [{'text': 'Check', 'thoughtSignature': 'opaque-a'}, {'text': '', 'thoughtSignature': 'opaque-tail'},
             {'functionCall': {'name': 'lookup', 'args': {'id': 1}}, 'thoughtSignature': 'opaque-b'},
             {'functionCall': {'name': 'lookup', 'args': {'id': 2}, 'id': 'second'}}]
    requests = []

    def respond(request):
        body = json.loads(request.content)
        requests.append(body)
        if len(requests) == 1:
            assert body['tools'][0]['functionDeclarations'][0]['parametersJsonSchema'] == TOOLS[0]['function']['parameters']
            return stream(candidate(*parts[:-1], finish=None), candidate(parts[-1]))
        return stream(candidate({'text': 'answer'}))

    adapter = provider(respond)
    events = list(adapter.stream_chat([USER], tools=TOOLS))
    assert [e.type for e in events] == ['text_delta', 'tool_calls', 'completed']
    calls = events[-2].tool_calls
    assert len(calls) == 2 and json.loads(calls[0]['function']['arguments']) == {'id': 1}
    assert calls[0]['id'] and calls[1]['id'] == 'second'
    history = [USER, Message('assistant', 'Check', tool_calls=calls, response_items=events[-1].response_items),
               Message('tool', 'two', tool_call_id='second'), Message('tool', 'one', tool_call_id=calls[0]['id'])]
    assert list(adapter.stream_chat(history, tools=TOOLS))[-1].finish_reason == 'stop'
    assert requests[-1]['contents'][1] == {'role': 'model', 'parts': parts}
    assert requests[-1]['contents'][2]['parts'] == [
        {'functionResponse': {'name': 'lookup', 'response': {'output': 'one'}}},
        {'functionResponse': {'name': 'lookup', 'response': {'output': 'two'}, 'id': 'second'}},
    ]
    other = provider(respond, capabilities={'connection_revision': 2})
    list(other.stream_chat(history, tools=TOOLS))
    assert 'opaque' not in json.dumps(requests[-1])
    assert 'opaque' not in json.dumps(OpenAIResponsesProvider._response_input_from_messages(history))


def test_generate_json_native_and_local_validation():
    schema = {'type': 'object', 'properties': {'a': {'type': 'array', 'items': {'const': 'ok'}},
              'b': {'anyOf': [{'type': 'string'}, {'type': 'null'}]}}, 'required': ['a'], 'additionalProperties': False}

    def respond(request):
        assert str(request.url) == f'{BASE}/v1beta/models/{MODEL}:generateContent'
        assert request.headers['accept'] == 'application/json'
        body = json.loads(request.content)
        assert body['contents'] == [{'role': 'user', 'parts': [{'text': 'prompt'}]}]
        config = body['generationConfig']
        assert config['responseMimeType'] == 'application/json'
        assert config['responseJsonSchema']['properties']['a']['items'] == {'enum': ['ok']}
        assert 'tools' not in body
        return httpx.Response(200, json=candidate({'thought': True, 'text': 'summary'}, {'text': '{"a":'}, {'text': '["ok"]}'}))

    assert provider(respond).generate_json('prompt', 'test', schema) == {'a': ['ok']}
    assert schema['properties']['a']['items'] == {'const': 'ok'}
    for data in [candidate({'text': '{}'}), candidate({'text': 'bad'}), candidate({'text': '{}'}, finish='MAX_TOKENS'), []]:
        with pytest.raises(ProviderResponseError):
            provider(lambda r: httpx.Response(200, json=data)).generate_json('prompt', 'test', schema)


@pytest.mark.parametrize('error,expected', [(httpx.ReadTimeout, ProviderTimeoutError), (httpx.ReadError, ProviderTransportError)])
def test_transport_failures(error, expected):
    def fail(_):
        raise error('down')

    with pytest.raises(expected):
        list(provider(fail).stream_answer('prompt'))
    with pytest.raises(expected):
        provider(fail).generate_json('prompt', 'test', {})
    with pytest.raises(expected):
        discover_gemini_models(base_url=BASE, api_key='fixture', transport=httpx.MockTransport(fail))


def test_http_errors_and_redaction():
    for response in [httpx.Response(429, text='fixture-key'), stream({'error': {'code': 429, 'message': 'fixture-key'}})]:
        with pytest.raises(ProviderHTTPError) as info:
            list(provider(lambda r: response).stream_answer('prompt'))
        assert info.value.status_code == 429 and 'fixture-key' not in str(info.value)
    with pytest.raises(ProviderResponseError):
        provider(lambda r: httpx.Response(200, text='not json')).generate_json('prompt', 'test', {})


@pytest.mark.parametrize('data', [
    {'promptFeedback': {'blockReason': 'SAFETY'}}, {'candidates': [False]}, candidate(finish='SAFETY'),
    candidate('wrong'), candidate(), candidate({'functionCall': {}}),
    candidate({'functionCall': {'name': 'lookup', 'args': []}}),
    candidate({'functionCall': {'name': 'lookup'}}, finish='MAX_TOKENS'),
])
def test_invalid_stream_never_executes_tools(data):
    with pytest.raises(ProviderResponseError):
        list(provider(lambda r: stream(data)).stream_chat([USER], tools=TOOLS))


def test_terminal_events_and_reset():
    responses = iter([stream(candidate({'text': 'partial'}, finish=None)), stream(candidate({'text': 'a'}), candidate({'text': 'b'})),
                      stream(candidate({'text': 'partial'}, finish='MAX_TOKENS')), stream(candidate({'text': 'ok'}))])
    adapter = provider(lambda r: next(responses))
    with pytest.raises(ProviderTransportError):
        list(adapter.stream_answer('prompt'))
    with pytest.raises(ProviderResponseError):
        list(adapter.stream_answer('prompt'))
    assert list(adapter.stream_chat([USER]))[-1].finish_reason == 'length'
    adapter.last_sources = [{'url': 'old'}]
    assert ''.join(adapter.stream_answer('prompt')) == 'ok'
    assert not adapter.last_sources and adapter.last_request_id == 'abc'


def test_reject_bad_messages_before_request():
    adapter = provider(lambda r: pytest.fail('should not request'))
    call = Message('assistant', tool_calls=[{'id': 'id', 'function': {'name': 'fn'}}])
    for messages in [[], [Message('user', content_parts=[{'type': 'input_image', 'image_url': 'https://remote.invalid'}])],
                     [Message('user', content_parts=[{'type': 'unknown'}])], [Message('tool', 'bad')], [call], [call, USER],
                     [Message('assistant', tool_calls=[{}])], [Message('assistant', tool_calls=[{'id': 'id'}])],
                     [Message('assistant', tool_calls=[{'id': 'id', 'function': {'arguments': 'oops'}}])]]:
        with pytest.raises(ProviderResponseError):
            list(adapter.stream_chat(messages))
    with pytest.raises(ProviderResponseError):
        list(adapter.stream_chat([USER], tools=[{}]))
    adapter.supports_agent_tools = False
    with pytest.raises(ProviderResponseError):
        list(adapter.stream_chat([USER], tools=TOOLS))
    adapter.capabilities['max_request_bytes'] = 1000
    with pytest.raises(ProviderPayloadTooLargeError):
        list(adapter.stream_answer('x' * 5000))


def test_optional_fields_and_empty_messages():
    def respond(request):
        data = json.loads(request.content)
        assert data['contents'] == [{'role': 'user', 'parts': [{'text': 'hello'}]}]
        assert data['tools'] == [{'functionDeclarations': [{'name': 'clock', 'description': ''}]}]
        return stream(candidate({'text': 'ok'}))

    options = resolve_model_call_options({}, 'unknown', search_route='disabled')
    adapter = provider(respond, call_options=options)
    assert adapter._config() == {'maxOutputTokens': 4096}
    assert list(adapter.stream_chat([Message('system'), Message('assistant'), USER], tools=[{'name': 'clock'}]))[-1].finish_reason == 'stop'


def test_schema_keeps_property_names_and_validates_unsupported_constraints_locally():
    def respond(request):
        config = json.loads(request.content)['generationConfig']
        assert config['responseJsonSchema']['properties']['pattern'] == {'type': 'string'}
        return httpx.Response(200, json=candidate({'text': '{"pattern":"wrong"}'}))

    with pytest.raises(ProviderResponseError, match='pattern'):
        provider(respond).generate_json('prompt', 'value', {'type': 'object',
            'properties': {'pattern': {'type': 'string', 'pattern': '^required$'}}})


def test_combined_tools_and_signed_final_text():
    options = resolve_model_call_options({'provider_family': 'gemini_native'}, MODEL, search_route='model_native')
    requests = []
    signed = [{'text': 'answer'}, {'thoughtSignature': 'private'}]

    def respond(request):
        body = json.loads(request.content)
        requests.append(body)
        assert body['toolConfig'] == {'includeServerSideToolInvocations': True}
        assert len(body['tools']) == 2 and body['tools'][1] == {'googleSearch': {}}
        return stream(candidate(*signed))

    adapter = provider(respond, call_options=options)
    state = list(adapter.stream_chat([USER], tools=TOOLS))[-1].response_items
    for text in ('answer', 'edited'):
        list(adapter.stream_chat([USER, Message('assistant', text, response_items=state), USER], tools=TOOLS))
        assert requests[-1]['contents'][1]['parts'] == (signed if text == 'answer' else [{'text': 'edited'}])
    adapter.model_id = 'gemini-2.5-pro'
    with pytest.raises(ProviderResponseError, match='external search'):
        list(adapter.stream_chat([USER], tools=TOOLS))
    adapter.call_options = replace(options, reasoning_parameter='thinking_budget', actual_reasoning_effort=-2)
    with pytest.raises(ProviderResponseError, match='budget'):
        list(adapter.stream_chat([USER]))
