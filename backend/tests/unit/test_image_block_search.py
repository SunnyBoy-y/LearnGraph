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


def test_registry_refuses_upstream_file_ids_and_unrelated_native_results():
    registry = MediaResourceRegistry()
    register = lambda raw: registry.register(raw, provider='openai_responses', url_validator=lambda *_: None)
    sample = register({'url': 'https://example.org/view.jpg', 'query': '宁波东钱湖', 'file_id': 'spoofed'})
    assert sample and sample.file_id is None
    assert register({'url': 'https://example.org/view.jpg?utm_source=copy'}) is sample
    assert register({'url': 'https://example.org:bad/photo'}) is None
    assert not registry.find_by_query('鲨鱼')
    assert registry.find_by_query('宁波东钱湖') == [sample]
    registry.mark_displayed(sample.image_id)
    assert not registry.find_by_query('宁波东钱湖')
