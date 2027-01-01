import json
from io import BytesIO
from types import SimpleNamespace

import pytest
from PIL import Image

from app.providers.ports.model import ProviderStreamEvent
from app.services.chat import ChatService


@pytest.mark.parametrize('express', [False, True])
def test_image_block_stream_replay_library_and_channel(client, register_user, auth_headers, monkeypatch, express):
    from app.api.routers import chat as router
    from app.services import rich_media
    from app.services.im_channels import _extract_ui_image_media_and_sources

    calls = []
    raster = BytesIO()
    Image.new('RGB', (24, 18), 'blue').save(raster, format='PNG')
    class Images:
        def image_search(self, query):
            calls.append(query)
            return [{'url': 'https://photo.example/lake.png', 'source_url': 'https://photo.example/dongqian', 'title': '东钱湖'}]

    declaration = {'props': {'title': '东钱湖'}, 'upsert': {'blocks': [
        {'id': 'lake', 'type': 'image_block', 'image_layout': 'figure', 'image_items': [{'id': 'photo', 'query': '宁波 东钱湖'}]},
    ]}}
    class Provider:
        available = remote_capability = supports_structured_chat = supports_agent_tools = True
        provider_id, model_id, search_route, thinking_mode = 'stub', 'stub', 'model_native', 'off'
        last_usage = {}
        actual_reasoning_effort = None
        def stream_chat(self, messages, **kwargs):
            text = ('湖景简介。\n:::ui lake-doc\n' + json.dumps(declaration, ensure_ascii=False) + '\n:::\n接着介绍游览路线。')
            if express:
                prompt = '\n'.join(msg.content or '' for msg in messages if msg.role == 'system')
                assert 'image_block#lake' in prompt
                text = '湖景简介。\n:::ui lake-doc express\nimage_block#lake image_layout=figure max_images=1: 宁波 东钱湖\n:::\n接着介绍游览路线。'
            for index in range(0, len(text), 7):
                yield ProviderStreamEvent('text_delta', content=text[index:index + 7])
            yield ProviderStreamEvent('completed', finish_reason='stop')

    def factory(db, context, settings, **kwargs):
        service = ChatService(db, context.workspace_id, context.principal.user_id, Provider(), settings=settings,
                              image_search_provider_loader=Images)
        service._build_fast_preface_provider = lambda: None
        return service

    downloads = []
    def download(_self, url, **kwargs):
        from app.core.errors import AppError
        downloads.append(kwargs.get('referer'))
        if not kwargs.get('referer'):
            raise AppError(502, 'external_download_http_error', 'HTTP 403', {'remote_status': 403})
        return SimpleNamespace(data=raster.getvalue())

    monkeypatch.setattr(router, 'service', factory)
    monkeypatch.setattr(rich_media, 'require_public_http_url', lambda *_: '93.184.216.34')
    monkeypatch.setattr(rich_media.PublicImageDownloadClient, '_download', download)
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    sid = client.post('/api/v1/sessions', headers=headers, json={'title': 'ImageBlock QA'}).json()['id']
    response = client.post(f'/api/v1/sessions/{sid}/messages/stream', headers=headers,
                           json={'content': '介绍宁波东钱湖', 'web_search': True})
    events = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith('data:')]
    assert events[-1]['type'] == 'message.completed', response.text[-4000:]
    resources = [event for event in events if event.get('payload', {}).get('ui_operation') == 'ui.resource']
    assert len(resources) == 1 and calls == ['宁波 东钱湖']
    assert downloads == [None, 'https://photo.example/']
    part = resources[0]['payload']['part']
    block = part['data']['blocks'][0]
    slot = block if express else block['image_items'][0]
    assert slot['resource_state'] == 'ready'
    image = slot['media'][0] if express else slot['media']
    assert (image['width'], image['height']) == (24, 18)
    history = client.get(f'/api/v1/sessions/{sid}/messages', headers=headers).json()['items']
    answer = next(msg for msg in history if msg['id'] == events[-1]['message_id'])
    final = next(p for p in answer['parts'] if p['id'] == part['id'])
    final_block = final['data']['blocks'][0]
    assert (final_block['media'][0] if express else final_block['image_items'][0]['media']) == image
    # A second connection resumes from before the image arrived, using the
    # same durable message and part IDs rather than creating another answer.
    resource_index = events.index(resources[0])
    assert resource_index > 0
    replay = client.get(
        f"/api/v1/sessions/{sid}/messages/{answer['id']}/events",
        headers={**headers, 'Last-Event-ID': events[resource_index - 1]['event_id']},
    )
    assert replay.status_code == 200, replay.text
    updates = [e for e in replay.json() if e.get('payload', {}).get('ui_operation') == 'ui.resource']
    assert len(updates) == 1
    assert updates[0]['payload']['part'] == part
    assert calls == ['宁波 东钱湖']
    media, sources = _extract_ui_image_media_and_sources(final['data'])
    assert [item['file_id'] for item in media] == [image['file_id']]
    assert sources == [('东钱湖', image['source_url'])]
    saved = client.post(f"/api/v1/files/{image['file_id']}/save-to-library", headers=headers)
    assert saved.status_code == 200, saved.text
    assert saved.json()['source'] == 'library_upload'
    assert client.get(f"/api/v1/files/{image['file_id']}/content", headers=headers).content.startswith(b'\x89PNG')


@pytest.mark.parametrize(('prompt', 'answer'), [
    ('用 Python 写一个加法函数', '```python\ndef add(a, b):\n    return a + b\n```'),
    ('计算 17 + 29', '17 + 29 = 46。'),
    ('把「谢谢」翻译成英语', 'Thank you.'),
])
def test_plain_chat_does_not_invoke_image_search(client, register_user, auth_headers, monkeypatch, prompt, answer):
    from app.api.routers import chat as router

    calls = []

    class Provider:
        available = remote_capability = supports_structured_chat = supports_agent_tools = True
        provider_id, model_id, search_route, thinking_mode = 'stub', 'stub', 'model_native', 'off'
        last_usage = {}
        actual_reasoning_effort = None

        def stream_chat(self, messages, **kwargs):
            yield ProviderStreamEvent('text_delta', content=answer)
            yield ProviderStreamEvent('completed', finish_reason='stop')

    def image_provider():
        calls.append('resolved')
        return None

    def factory(db, context, settings, **kwargs):
        service = ChatService(db, context.workspace_id, context.principal.user_id, Provider(), settings=settings,
                              image_search_provider_loader=image_provider)
        service._build_fast_preface_provider = lambda: None
        return service

    monkeypatch.setattr(router, 'service', factory)
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    sid = client.post('/api/v1/sessions', headers=headers, json={'title': 'Plain answer QA'}).json()['id']
    response = client.post(f'/api/v1/sessions/{sid}/messages/stream', headers=headers,
                           json={'content': prompt, 'web_search': True})
    events = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith('data:')]
    assert events[-1]['type'] == 'message.completed', response.text[-4000:]
    assert not calls
    assert not any((event['payload'].get('part') or {}).get('type') in {'image', 'ui'} for event in events)
