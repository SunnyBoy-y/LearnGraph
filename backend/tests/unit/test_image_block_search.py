import json

import httpx

from app.providers.remote.image_search import ImageSearchProvider, ImageSearchRouter
from app.providers.remote.openai import OpenAIResponsesProvider
from app.providers.remote.search import SearXNGSearchProvider
from app.services.media_registry import MediaResourceRegistry


def test_searxng_preserves_chinese_query_and_deduplicates():
    def respond(request):
        assert request.url.path == '/search'
        assert request.url.params['q'] == '宁波东钱湖 小普陀'
        assert request.url.params['categories'] == 'images'
        assert request.url.params['format'] == 'json'
        return httpx.Response(200, json={'results': [
            {'title': '小普陀', 'url': 'https://example.org/place', 'img_src': 'https://example.org/lake.png', 'resolution': '640x480'},
            {'title': '重复', 'img_src': 'https://example.org/lake.png?utm_source=copy'},
        ]})
    lane = SearXNGSearchProvider(provider_id='searx', base_url='https://searx.example.org', transport=httpx.MockTransport(respond), allow_private_bridge_urls=True)
    results = lane.image_search('宁波东钱湖 小普陀')
    assert len(results) == 1
    assert results[0]['title'] == '小普陀' and results[0]['width'] == 640
    assert results[0]['source_url'].endswith('/place')


def test_native_responses_search_and_configured_fallback():
    calls = []
    def response(request):
        body = json.loads(request.content)
        calls.append(body)
        assert body['tools'][0]['search_content_types'] == ['image']
        assert body['tools'][0]['image_settings']['caption'] is True
        assert body['include'] == ['web_search_call.results']
        if len(calls) == 2:
            return httpx.Response(400, json={'error': {'param': 'search_content_types'}})
        return httpx.Response(200, json={'output': [{'type': 'web_search_call', 'results': [
            {'type': 'image_result', 'image_url': 'https://example.org/view.jpg', 'source_website_url': 'https://example.org/place', 'caption': '东钱湖'},
            {'type': 'text_result', 'url': 'https://example.org/story'},
        ]}]})
    native = ImageSearchProvider(provider_id='native', provider_type='openai_responses_image_search', model_id='test-model',
        base_url='https://relay.example.org/v1', api_key='test-key', transport=httpx.MockTransport(response))
    class Fallback:
        def image_search(self, query, *, image_url=None):
            return [{'url': 'https://example.org/fallback.jpg'}]
    router = ImageSearchRouter([native, Fallback()])
    assert [result['title'] for result in router.image_search('东钱湖')] == ['东钱湖']
    assert router.image_search('东钱湖') == [{'url': 'https://example.org/fallback.jpg'}]
    assert OpenAIResponsesProvider._strip_responses_image_search({
        'tools': [{'type': 'web_search', 'image_settings': {'caption': True}}],
        'include': ['reasoning.encrypted_content', 'web_search_call.results'],
    }) == {'tools': [{'type': 'web_search'}], 'include': ['reasoning.encrypted_content']}


def test_wikimedia_returns_raster_dimensions_and_attribution():
    def respond(request):
        assert request.url.path == '/w/api.php'
        assert request.url.params['gsrnamespace'] == '6'
        assert request.url.params['gsrsearch'] == '杭州 西湖'
        assert 'extmetadata' in request.url.params['iiprop'].split('|')
        return httpx.Response(200, json={'query': {'pages': {
            '1': {'title': 'File:West Lake.png', 'imageinfo': [{
                'url': 'https://upload.wikimedia.org/original.png',
                'thumburl': 'https://upload.wikimedia.org/thumb.png',
                'descriptionurl': 'https://commons.wikimedia.org/wiki/File:West_Lake.png',
                'mime': 'image/png', 'width': 800, 'height': 600,
                'extmetadata': {'LicenseShortName': {'value': 'CC BY-SA 4.0'},
                                'Artist': {'value': '<a href="/wiki/User:Alice">Alice</a>'}},
            }]},
            '2': {'title': 'File:Map.svg', 'imageinfo': [{'mime': 'image/svg+xml'}]},
        }}})
    provider = ImageSearchProvider(provider_id='commons', provider_type='wikimedia_commons_image_search',
        base_url='https://commons.wikimedia.org', transport=httpx.MockTransport(respond))
    [photo] = provider.image_search('杭州 西湖')
    assert photo['title'] == 'West Lake'
    assert photo['source_url'].endswith('File:West_Lake.png')
    assert photo['thumbnail_url'].endswith('/thumb.png')
    assert (photo['width'], photo['height']) == (800, 600)
    assert photo['license'] == 'CC BY-SA 4.0'
    assert photo['attribution'] == 'Alice · CC BY-SA 4.0'


def test_registry_refuses_upstream_file_ids_and_unrelated_native_results():
    registry = MediaResourceRegistry()
    register = lambda raw: registry.register(raw, provider='openai_responses', url_validator=lambda *_: None)
    sample = register({'url': 'https://example.org/view.jpg', 'query': '宁波东钱湖', 'file_id': 'spoofed'})
    assert sample and sample.file_id is None
    assert register({'url': 'https://example.org/view.jpg?utm_source=copy'}) is sample
    assert register({'url': 'https://example.org:bad/photo'}) is None
    assert not registry.find_by_query('鲨鱼')
    assert registry.find_by_query('宁波东钱湖') == [sample]
    assert registry.mark_displayed(sample.image_id)
    assert not registry.mark_displayed(sample.image_id)
    assert not registry.find_by_query('宁波东钱湖')


def test_agent_search_results_supply_image_ids_for_the_same_turn(monkeypatch):
    from types import SimpleNamespace

    from app.services import media_registry
    from app.services.chat import ChatService
    from app.services.rich_media import MediaJobs

    monkeypatch.setattr(media_registry, 'require_public_http_url', lambda *_: '93.184.216.34')
    jobs = MediaJobs()
    service = SimpleNamespace(_ensure_rich_media_jobs=lambda: jobs)
    query = '宁波 东钱湖'
    original = json.dumps({'query': query, 'images': [{'url': 'https://example.org/lake.jpg'}]})
    result = ChatService._register_image_tool_result(service, {'function': {'name': 'search_images'}}, original,
                                                     {'status': 'completed', 'provider_id': 'searxng'})
    [image] = json.loads(result)['images']
    [resource] = jobs.registry.find_by_query(query)
    assert image['image_id'] == resource.image_id
    assert resource.image_url == image['url']
    assert resource.provider == 'searxng'
