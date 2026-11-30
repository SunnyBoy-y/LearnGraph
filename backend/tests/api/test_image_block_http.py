import json
from io import BytesIO
from types import SimpleNamespace

from PIL import Image

from app.providers.ports.model import ProviderStreamEvent
from app.services.chat import ChatService


def test_image_block_stream_replay_library_and_channel(client, register_user, auth_headers, monkeypatch):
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
            yield ProviderStreamEvent('text_delta', content=text)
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
    slot = part['data']['blocks'][0]['image_items'][0]
    assert slot['resource_state'] == 'ready'
    image = slot['media']
    assert (image['width'], image['height']) == (24, 18)
    history = client.get(f'/api/v1/sessions/{sid}/messages', headers=headers).json()['items']
    answer = next(msg for msg in history if msg['id'] == events[-1]['message_id'])
    final = next(p for p in answer['parts'] if p['id'] == part['id'])
    assert final['data']['blocks'][0]['image_items'][0]['media'] == image
    media, sources = _extract_ui_image_media_and_sources(final['data'])
    assert [item['file_id'] for item in media] == [image['file_id']]
    assert sources == [('东钱湖', image['source_url'])]
    saved = client.post(f"/api/v1/files/{image['file_id']}/save-to-library", headers=headers)
    assert saved.status_code == 200, saved.text
    assert saved.json()['source'] == 'library_upload'
    assert client.get(f"/api/v1/files/{image['file_id']}/content", headers=headers).content.startswith(b'\x89PNG')
