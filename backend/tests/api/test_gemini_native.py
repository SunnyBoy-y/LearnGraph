import json

import httpx
import pytest

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.providers.factory import model_provider_for_workspace
from app.providers.remote import gemini
from app.providers.remote.openai import OpenAICompatibleChatProvider


@pytest.mark.parametrize('model,mode,param,expected', [
    ('gemini-2.5-pro', 'medium', 'thinkingBudget', 4096),
    ('gemini-2.5-flash', 'off', 'thinkingBudget', 0),
    ('gemini-3.1-pro-preview', 'high', 'thinkingLevel', 'HIGH'),
])
def test_gemini_provider_lifecycle(client, register_user, auth_headers, monkeypatch, model, mode, param, expected):
    requests = []

    def models(request):
        requests.append(request)
        return httpx.Response(200, json={'models': [{'name': 'models/' + model}]})

    discover = gemini.discover_gemini_models
    monkeypatch.setattr(gemini, 'discover_gemini_models', lambda **kw: discover(**kw, transport=httpx.MockTransport(models)))
    token, workspace, *_ = register_user()
    headers = auth_headers(token, workspace)
    root = '/api/v1/providers'
    catalog = client.get(root + '/catalog', headers=headers).json()
    entry = next(row for row in catalog if row['provider_type'] == 'gemini_native')
    assert entry['supports_model_discovery'] and entry['role'] == 'model'
    body = {'display_name': 'Gemini test', 'provider_type': 'gemini_native', 'api_key': 'local-only-fixture',
            'capabilities': {'extra_headers': {'X-Goog-Api-Key': 'must-be-discarded', 'X-Relay': 'custom'}}}
    invalid = client.post(root, headers=headers, json={**body, 'base_url': 'https://example.invalid?key=never'})
    assert invalid.status_code == 422 and 'never' not in invalid.text
    created = client.post(root, headers=headers, json=body)
    assert created.status_code == 201, created.text
    assert 'must-be-discarded' not in created.text
    pid = created.json()['id']
    path = f'{root}/{pid}'
    listed = client.get(path + '/models', headers=headers)
    assert listed.is_success and model in listed.text
    assert str(requests[-1].url) == 'https://generativelanguage.googleapis.com/v1beta/models'
    assert requests[-1].headers['x-goog-api-key'] == 'local-only-fixture'
    assert requests[-1].headers['x-relay'] == 'custom'
    assert client.patch(path + '/models/' + model, headers=headers, json={'enabled': True}).is_success

    def runtime():
        with SessionLocal() as db:
            return model_provider_for_workspace(db, workspace, get_settings(), provider_id=pid, model_id=model,
                                                thinking_mode=mode, search_route='disabled')

    provider = runtime()
    assert isinstance(provider, gemini.GeminiProvider)
    assert provider.supports_image_input and provider.supports_agent_tools
    assert provider._config()['thinkingConfig'][param] == expected
    assert client.patch(path, headers=headers, json={'base_url': 'https://relay.invalid/v1beta/openai'}).status_code == 422
    updated = client.patch(path, headers=headers, json={'base_url': 'https://relay.invalid/group', 'model_states': {model: True}})
    assert updated.is_success and runtime().base_url == 'https://relay.invalid/group/v1beta'
    switched = client.patch(path, headers=headers, json={'provider_type': 'openai_compatible_chat',
        'base_url': 'https://relay.invalid/v1beta/openai/', 'model_states': {model: True}})
    assert switched.is_success and isinstance(runtime(), OpenAICompatibleChatProvider)


def test_native_gemini_agent_roundtrip(client, register_user, auth_headers, monkeypatch):
    from app.api.routers import chat as router
    from app.services.chat import ChatService

    requests = []
    signed = {'thoughtSignature': 'opaque-fixture-signature', 'functionCall': {'name': 'ui_stream', 'args': {
        'op': 'mount', 'component': 'document', 'block_id': 'example', 'props': {'title': 'Example'},
        'upsert': {'blocks': [{'id': 'p', 'type': 'paragraph', 'text': 'Example paragraph'}]},
    }}}

    def upstream(request):
        body = json.loads(request.content)
        requests.append(body)
        parts = [signed] if len(requests) == 1 else [{'text': '[[artifact:block_id:example]]Final answer.'}]
        event = {'candidates': [{'content': {'role': 'model', 'parts': parts}, 'finishReason': 'STOP'}]}
        return httpx.Response(200, text=f'data: {json.dumps(event)}\n\n', headers={'Content-Type': 'text/event-stream'})

    def service(db, context, settings, **kwargs):
        adapter = gemini.GeminiProvider(provider_id='fixture', model_id='gemini-3-flash-preview',
            api_key='fixture-key', base_url='https://relay.invalid', transport=httpx.MockTransport(upstream))
        chat = ChatService(db, context.workspace_id, context.principal.user_id, adapter, settings=settings)
        chat._build_fast_preface_provider = lambda: None
        return chat

    monkeypatch.setattr(router, 'service', service)
    token, workspace, *_ = register_user()
    headers = auth_headers(token, workspace)
    sid = client.post('/api/v1/sessions', headers=headers, json={'title': 'Gemini'}).json()['id']
    path = f'/api/v1/sessions/{sid}/messages'
    response = client.post(path + '/stream', headers=headers, json={'content': 'Show an example', 'agent_mode': True})
    events = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith('data:')]
    assert events and events[-1]['type'] == 'message.completed', response.text[-1500:]
    assert len(requests) == 2
    assert any(fn['name'] == 'ui_stream' for fn in requests[0]['tools'][0]['functionDeclarations'])
    assert requests[1]['contents'][-2] == {'role': 'model', 'parts': [signed]}
    assert requests[1]['contents'][-1]['parts'][0]['functionResponse']['name'] == 'ui_stream'
    history = client.get(path, headers=headers)
    assert 'opaque-fixture-signature' not in response.text + history.text
    answer = next(item for item in history.json()['items'] if item['id'] == events[-1]['message_id'])
    assert 'Final answer.' in answer['content']
    assert any(part['type'] == 'ui' for part in answer['parts'])
