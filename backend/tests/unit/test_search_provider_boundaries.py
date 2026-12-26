"""Provider input budgets, canonical search links, and upstream domain filters."""
import json
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from app.providers.remote import search as adapters
from app.providers.remote.fetch import require_public_http_url
from app.services.billing import BillingService
from app.core.errors import AppError
from app.domain.schemas.sandbox import SandboxAgentSearchRequest
from app.services.agent_runtime import AgentToolRuntime, _classify_tool_failure
from app.services.sandbox_toolkit import SandboxToolkitMixin

GOTO = 'https://www.google.com/goto?url='


def provider(kind, handler, **kwargs):
    return adapters.CloudSearchProvider(provider_id='review', provider_type=kind,
        base_url=kwargs.pop('base_url', 'https://1.1.1.1'), api_key='test-key',
        transport=httpx.MockTransport(handler), **kwargs)


def redirect(title='Docs', token='opaque-test-token', domain='docs.python.org'):
    return {'title': title, 'link': GOTO + 'opaque-link', 'link_token': token,
        'domain': domain, 'snippet': 'Documentation'}


def search_response(rows):
    return httpx.Response(200, json={'search_metadata': {'status': 'Success'},
        'organic_results': rows})


def test_searchapi_rejects_overlong_encoded_query_before_http():
    adapter = provider('searchapi', lambda _: pytest.fail('overlong query reached HTTP'))
    with pytest.raises(adapters.SearchProviderError, match='too long'):
        adapter.search('中' * 1000, 5)


def test_searchapi_counts_appended_domain_operators_in_url_budget():
    domains = {'.'.join([str(i) + 'a' * 48, 'b' * 50, 'c' * 50, 'd' * 50, 'example', 'com'])
        for i in range(20)}
    adapter = provider('searchapi', lambda _: pytest.fail('overlong domain query reached HTTP'))
    with pytest.raises(adapters.SearchProviderError, match='too long'):
        adapter.search('中' * 500, 5, allowed_domains=domains)


def test_searchapi_does_not_limit_queries_by_character_count_alone():
    seen = []
    def respond(request):
        seen.append(request)
        return search_response([])
    assert provider('searchapi', respond).search('x' * 1000, 5) == []
    assert seen[0].url.params['q'] == 'x' * 1000


def test_searchapi_maps_upstream_414_to_query_error():
    adapter = provider('searchapi', lambda _: httpx.Response(414, text='test-key upstream detail'))
    with pytest.raises(adapters.SearchProviderError) as error:
        adapter.search('ordinary query', 5)
    assert type(error.value).__name__ == 'SearchProviderQueryError'
    assert 'test-key' not in str(error.value)


def test_searchapi_resolves_links_before_returning_fetchable_results(monkeypatch):
    seen = []
    def respond(request):
        seen.append(request)
        if request.method == 'GET':
            return search_response([redirect()])
        body = json.loads(request.content)
        assert body['engine'] == 'google_resolve'
        assert body['results'] == [{'id': '0', 'link_token': 'opaque-test-token'}]
        return httpx.Response(200, json={'results': [
            {'id': '0', 'link': 'https://docs.python.org/3/'}]})
    rows = provider('searchapi', respond).search('python', 5, allowed_domains={'python.org'})
    assert [row.url for row in rows] == ['https://docs.python.org/3/']
    assert len(seen) == 2
    assert all(request.headers['authorization'] == 'Bearer test-key' for request in seen)
    assert 'link_token' not in rows[0].model_dump()
    monkeypatch.setattr('app.providers.remote.fetch._resolve_public_host', lambda host: host)
    assert require_public_http_url(rows[0].url, {'python.org'}) == 'docs.python.org'


def test_searchapi_checks_resolved_host_instead_of_reported_publisher():
    def respond(request):
        if request.method == 'GET':
            return search_response([redirect(), redirect('Allowed', 'other-token', 'off.example')])
        return httpx.Response(200, json={'results': [
            {'id': '0', 'link': 'https://off.example/'},
            {'id': '1', 'link': 'https://docs.python.org/3/'}]})
    rows = provider('searchapi', respond).search('python', 5, allowed_domains={'python.org'})
    assert [row.url for row in rows] == ['https://docs.python.org/3/']
    assert rows[0].title == 'Allowed (docs.python.org)'


def test_searchapi_retries_pending_resolution_in_a_bounded_batch():
    calls = []
    def respond(request):
        calls.append(request)
        if request.method == 'GET':
            return search_response([redirect(), {'title': 'Direct', 'link': 'https://pypi.org/'}])
        if len(calls) == 2:
            return httpx.Response(200, json={'results': [
                {'id': '0', 'link_token': 'opaque-test-token'}], 'retry_after': 0})
        return httpx.Response(200, json={'results': [
            {'id': '0', 'link': 'https://docs.python.org/3/'}]})
    rows = provider('searchapi', respond).search('python', 5)
    assert [row.url for row in rows] == ['https://docs.python.org/3/', 'https://pypi.org/']
    assert len(calls) == 3


def test_searchapi_does_not_wait_beyond_the_search_budget():
    calls = []
    def respond(request):
        calls.append(request)
        if request.method == 'GET':
            return search_response([redirect()])
        return httpx.Response(200, json={'results': [
            {'id': '0', 'link_token': 'opaque-test-token'}], 'retry_after': 30})
    with pytest.raises(adapters.SearchProviderTimeout):
        provider('searchapi', respond, timeout_seconds=0.1).search('python', 5)
    assert len(calls) == 2


@pytest.mark.parametrize('destination', ['javascript:alert(1)', 'https://user:pass@example.org/', GOTO + 'again'])
def test_searchapi_does_not_return_an_unsafe_or_unresolved_destination(destination):
    def respond(request):
        if request.method == 'GET':
            return search_response([redirect()])
        return httpx.Response(200, json={'results': [{'id': '0', 'link': destination}]})
    with pytest.raises(adapters.SearchProviderResponseError):
        provider('searchapi', respond).search('python', 5)


def test_searchapi_keeps_direct_results_when_a_redirect_cannot_be_resolved():
    def respond(request):
        if request.method == 'GET':
            return search_response([redirect(), {'title': 'Direct', 'link': 'https://pypi.org/'}])
        return httpx.Response(200, json={'results': [
            {'id': '0', 'link_token': 'opaque-test-token', 'error': 'upstream detail test-key'}]})
    rows = provider('searchapi', respond).search('python', 5)
    assert [row.url for row in rows] == ['https://pypi.org/']


def test_searchapi_reports_an_unresolvable_page_instead_of_empty_success():
    adapter = provider('searchapi', lambda _: search_response([
        {'title': 'No token', 'link': GOTO + 'no-token', 'domain': 'python.org'}]))
    with pytest.raises(adapters.SearchProviderResponseError):
        adapter.search('python', 5)


def test_searchapi_resolver_preserves_proxy_path_and_query():
    seen = []
    def respond(request):
        seen.append(request)
        if request.method == 'GET':
            return search_response([redirect()])
        return httpx.Response(200, json={'results': [{'id': '0', 'link': 'https://python.org/'}]})
    rows = provider('searchapi', respond, base_url='https://1.1.1.1/proxy/?tenant=a').search('python', 5)
    assert rows[0].url == 'https://python.org/'
    assert seen[1].url.path == '/proxy/api/v1/search'
    assert dict(seen[1].url.params) == {'tenant': 'a', 'engine': 'google_resolve'}


def test_tinyfish_passes_a_bounded_normalized_allowlist_to_upstream():
    seen = []
    def respond(request):
        seen.append(request)
        rows = [{'title': 'Off site', 'url': 'https://off.example/', 'snippet': ''}]
        if request.url.params.get('include_domains') == 'docs.rs,python.org':
            rows.append({'title': 'Docs', 'url': 'https://docs.python.org/3/', 'snippet': 'Docs'})
        return httpx.Response(200, json={'results': rows})
    rows = provider('tinyfish_search', respond).search('python', 5,
        allowed_domains={'https://PYTHON.ORG/docs/', '.docs.rs.'})
    assert [row.url for row in rows] == ['https://docs.python.org/3/']
    assert dict(seen[0].url.params) == {'query': 'python', 'include_domains': 'docs.rs,python.org'}


def test_tinyfish_does_not_send_a_domain_filter_over_the_upstream_limit():
    domains = {f'domain-{index:03d}.example.org' for index in range(70)}
    seen = []
    def respond(request):
        seen.append(request)
        return httpx.Response(200, json={'results': [
            {'title': 'Allowed', 'url': 'https://domain-003.example.org/', 'snippet': ''},
            {'title': 'Denied', 'url': 'https://outside.example/', 'snippet': ''}]})
    rows = provider('tinyfish_search', respond).search('python', 5, allowed_domains=domains)
    assert 'include_domains' not in seen[0].url.params
    assert [row.title for row in rows] == ['Allowed']


def test_overlong_search_input_is_rejected_before_billing_reservation():
    billing = BillingService.__new__(BillingService)
    billing.preflight_model_call = Mock(side_effect=AssertionError('invalid input reached billing'))
    adapter = provider('searchapi', lambda _: pytest.fail('invalid input reached HTTP'))
    with pytest.raises(adapters.SearchProviderError, match='too long'):
        billing.execute_search(adapter, '中' * 1000, 5)
    billing.preflight_model_call.assert_not_called()


def test_agent_query_error_is_an_actionable_validation_failure(monkeypatch):
    adapter = provider('searchapi', lambda _: search_response([]))
    def reject(*args, **kwargs):
        raise adapters.SearchProviderQueryError('query is too long; shorten it')
    monkeypatch.setattr(BillingService, 'execute_search', reject)
    runtime = AgentToolRuntime(workspace_id='workspace', actor_id='actor', search_provider=adapter,
        extensions=SimpleNamespace(db=Mock()), sandbox=None, sandbox_authorized=False)
    with pytest.raises(AppError) as error:
        runtime._search({'query': 'ordinary query'}, [])
    assert error.value.status_code == 422
    assert error.value.code == 'search_query_too_long'
    failure = _classify_tool_failure(error.value.code, error.value.message)
    assert failure['category'] == 'validation'
    assert failure['side_effects'] == 'none'
    assert failure['recovery']['action'] == 'fix_arguments'


def test_sandbox_query_error_is_not_hidden_as_an_upstream_failure(monkeypatch):
    adapter = provider('searchapi', lambda _: pytest.fail('invalid input reached HTTP'))
    monkeypatch.setattr('app.providers.factory.search_provider_for_workspace', lambda *args, **kwargs: adapter)
    domains = {'.'.join([str(i) + 'a' * 48, 'b' * 50, 'c' * 50, 'd' * 50, 'example', 'com'])
        for i in range(20)}
    toolkit = SimpleNamespace(web_search_route='auto', db=None, workspace_id='workspace',
        settings=SimpleNamespace(sandbox_network_tools_enabled=True),
        _effective_fetch_policy=lambda: {'allowed_domains': list(domains)})
    with pytest.raises(AppError) as error:
        SandboxToolkitMixin.toolkit_search_web(toolkit,
            SandboxAgentSearchRequest(chat_session_id='chat', query='中' * 500))
    assert error.value.status_code == 422
    assert error.value.code == 'search_query_too_long'


@pytest.mark.parametrize('payload', [
    {'results': 'wrong-shape'},
    {'results': []},
    {'results': [{'id': 'unknown', 'link': 'https://python.org/'}]},
    {'results': [{'id': '0', 'link_token': 'changed-token'}]},
    {'results': [{'id': '0', 'link_token': 'opaque-test-token'}], 'retry_after': 'seven'},
])
def test_searchapi_rejects_malformed_resolver_responses_without_echoing_tokens(payload):
    def respond(request):
        return search_response([redirect()]) if request.method == 'GET' else httpx.Response(200, json=payload)
    with pytest.raises(adapters.SearchProviderResponseError) as error:
        provider('searchapi', respond).search('python', 5)
    assert 'opaque-test-token' not in str(error.value)


def test_searchapi_stops_resending_pending_tokens_after_a_bounded_attempt_count():
    calls = []
    def respond(request):
        calls.append(request)
        if request.method == 'GET':
            return search_response([redirect()])
        return httpx.Response(200, json={'results': [{'id': '0', 'link_token': 'opaque-test-token'}],
            'retry_after': 0})
    with pytest.raises(adapters.SearchProviderTimeout):
        provider('searchapi', respond).search('python', 5)
    assert len(calls) == 4  # One search and at most three resolver calls.


def test_searchapi_probe_does_not_resolve_unused_lower_ranked_links():
    def respond(request):
        assert request.method == 'GET', 'The first usable result already satisfies the probe'
        return search_response([{'title': 'Direct', 'link': 'https://python.org/'}, redirect()])
    result = provider('searchapi', respond).probe()
    assert result['result_count'] == 1
