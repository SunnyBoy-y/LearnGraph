"""Save, reload, and exercise real adapters; only upstream HTTP is simulated."""
import json

import httpx
import pytest
from pydantic import SecretStr

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.core.errors import AppError
from app.domain.provider_balance_models import ProviderBalanceManualState, ProviderBalanceState
from app.domain.schemas.management import ProviderBalanceQueryConfig, ProviderBalanceQueryExecuteRequest, ProviderBalanceQueryResultRequest
from app.providers.factory import model_provider_for_workspace
from app.providers.ports.model import ProviderChatMessage as Message
from app.services.management import ProviderService
from app.services.model_history import matching_identity, model_identity
from app.services import provider_balance_lifecycle as balances
from app.services.provider_balance_manual import run_custom_balance
from app.services.secret_references import SecretReferenceService


CHAT = 'openai_compatible_chat'
RESPONSES = 'openai_responses'
MESSAGES = 'anthropic_messages'
GEMINI = 'gemini_native'
NATIVE = 'dashscope_native'
TOOLS = [{'type': 'function', 'function': {'name': 'lookup', 'description': 'lookup',
          'parameters': {'type': 'object', 'properties': {'n': {'type': 'integer'}}}}}]


def upstream(request):
    path = request.url.path
    if path.endswith('/api/chat'):
        return httpx.Response(200, json={'message': {'content': 'ok'}, 'done': True, 'done_reason': 'stop'})
    if path.endswith('/responses'):
        events = [{'type': 'response.output_text.delta', 'delta': 'ok'}, {'type': 'response.completed', 'response': {
            'status': 'completed', 'output': [], 'usage': {'input_tokens': 16, 'input_tokens_details': {'cached_tokens': 8}}}}]
    elif path.endswith('/messages'):
        events = [{'type': 'message_start', 'message': {'usage': {'input_tokens': 8, 'cache_read_input_tokens': 8}}},
                  {'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': 'ok'}},
                  {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn'}}, {'type': 'message_stop'}]
    elif path.endswith(':streamGenerateContent'):
        events = [{'candidates': [{'content': {'role': 'model', 'parts': [{'text': 'ok'}]}, 'finishReason': 'STOP'}],
                   'usageMetadata': {'promptTokenCount': 16, 'cachedContentTokenCount': 8}}]
    else:
        assert path.endswith('/chat/completions')
        events = [{'choices': [{'delta': {'content': 'ok'}, 'finish_reason': 'stop'}],
                   'usage': {'prompt_tokens': 16, 'prompt_tokens_details': {'cached_tokens': 8}}},
                  {'choices': [], 'usage': {'completion_tokens': 3}}]
    return httpx.Response(200, text=''.join(f'data: {json.dumps(event)}\n\n' for event in events),
                          headers={'content-type': 'text/event-stream'})


@pytest.fixture
def connection(client, register_user, auth_headers, monkeypatch):
    monkeypatch.setattr(balances, '_tick', lambda: None)
    token, workspace, *_ = register_user()
    headers = auth_headers(token, workspace)
    root = '/api/v1/providers'

    def create(kind, url, model='fixture', **extra):
        monkeypatch.setattr(ProviderService, '_discover', lambda self, provider: [model, 'second'])
        data = {'display_name': 'switch', 'provider_type': kind, 'base_url': url, 'capabilities': {
            'extra_headers': {'X-Relay': 'station'}, 'model_defaults_enabled': True,
            'model_defaults': {'context_limit_tokens': 32000}, **extra}}
        if kind != 'ollama':
            data['api_key'] = 'fixture-only'
        result = client.post(root, headers=headers, json=data)
        assert result.status_code == 201, result.text
        pid = result.json()['id']
        path = f'{root}/{pid}'

        def patch(**changes):
            return client.patch(path, headers=headers, json=changes)

        assert patch(model_states={model: True, 'second': False}, default_model=model, enabled=True).is_success

        def saved():
            return next(p for p in client.get(root, headers=headers).json() if p['id'] == pid)

        def runtime(mode=None, search_route='disabled'):
            with SessionLocal() as db:
                adapter = model_provider_for_workspace(db, workspace, get_settings(), provider_id=pid, model_id=model,
                                                       thinking_mode=mode, search_route=search_route)
            assert adapter.available and adapter.supports_agent_tools
            assert adapter.context_window_tokens == 32000
            adapter.bind_prompt_cache_scope(workspace, 'actor', 'session')
            return adapter

        return patch, saved, runtime
    return create


def balance(saved, requests=None, *, due=False):
    def reply(request):
        requests.append(request)
        payload = {
            '/user/balance': {'is_available': True, 'balance_infos': [{'currency': 'CNY', 'total_balance': '12.34',
                             'granted_balance': '0.00', 'topped_up_balance': '12.34'}]},
            '/v1/users/me/balance': {'data': {'available_balance': 12.34, 'voucher_balance': 0, 'cash_balance': 12.34}},
            '/tenant/v1/dashboard/billing/subscription': {'hard_limit_usd': 100},
            '/tenant/v1/dashboard/billing/usage': {'total_usage': 2500},
            '/': {'Success': True, 'Code': '200', 'Data': {'AvailableAmount': '1000.19', 'Currency': 'CNY',
                  'CreditAmount': '1000.00', 'AvailableCashAmount': '0.19'}},
        }.get(request.url.path)
        return httpx.Response(200, json=payload) if payload else httpx.Response(404)

    pid = saved()['id']
    with SessionLocal() as db:
        row = db.get(ProviderBalanceState, pid)
        service = ProviderService(db, row.workspace_id, row.actor_id, get_settings())
        if due:
            row.last_attempt_at = row.next_query_at = 1
            db.commit()
        if requests is not None:
            balances.run_balance(service, pid, automatic=True, transport=httpx.MockTransport(reply))
        projected = next(item for item in balances.statuses_for(service) if item['provider_id'] == pid)
        assert projected == balances.status_for(service, pid)
        return projected


@pytest.mark.parametrize('host,vendor,endpoint', [
    ('api.deepseek.com', 'deepseek', '/user/balance'), ('api.moonshot.cn', 'moonshot', '/v1/users/me/balance'),
])
def test_official_balance_uses_account_endpoint_across_protocol_aliases(connection, host, vendor, endpoint):
    origin = 'https://' + host
    patch, saved, _ = connection(MESSAGES, origin + '/anthropic')
    requests = []
    for kind, suffix in [(MESSAGES, '/anthropic'), (CHAT, '/v1'), (MESSAGES, '/anthropic/v1'), (CHAT, '')]:
        if requests:
            assert patch(provider_type=kind, base_url=origin + suffix, enabled=True).is_success
            assert balance(saved) == previous
        previous = balance(saved, requests, due=bool(requests))
        assert previous['state'] == 'ready' and previous['method_id'] == vendor + ':v1'
        assert previous['last_result']['balance_infos'][0]['total_balance'] == '12.34'
        assert str(requests[-1].url) == origin + endpoint
        assert requests[-1].headers['authorization'] == 'Bearer fixture-only'
    assert len(requests) == 4


@pytest.mark.parametrize('change', [
    {'base_url': 'https://relay.invalid/other/v1'}, {'api_key': 'new-fixture'}, {'extra_headers': {'X-Relay': 'other'}},
])
def test_gateway_balance_follows_account_not_protocol(connection, change):
    patch, saved, _ = connection(CHAT, 'https://relay.invalid/tenant/v1', 'deepseek-chat')
    assert patch(provider_type=RESPONSES).is_success
    assert balance(saved)['state'] == 'pending'
    requests = []
    previous = balance(saved, requests)
    for kind in [MESSAGES, GEMINI, CHAT]:
        assert patch(provider_type=kind, extra_headers={'X-Relay': 'station'}).is_success
        assert balance(saved, requests) == previous
        previous = balance(saved, requests, due=True)
        assert previous['state'] == 'ready' and previous['method_id'] == 'gateway:v1'
        assert previous['last_result']['balance_infos'][0]['total_balance'] == '75.00'
    assert len(requests) == 8 and all(req.url.host == 'relay.invalid' for req in requests)
    assert patch(provider_type=RESPONSES, **change).is_success
    invalid = balance(saved, requests)
    assert invalid['state'] == 'invalidated' and invalid['last_result'] is None
    assert not invalid['auto_refresh_enabled'] and len(requests) == 8


def test_gemini_gateway_version_suffix_preserves_billing_tenant(connection):
    patch, saved, _ = connection(CHAT, 'https://relay.invalid/tenant')
    requests = []
    original = balance(saved, requests)
    assert original['state'] == 'ready'
    assert patch(provider_type=GEMINI).is_success
    assert saved()['base_url'] == 'https://relay.invalid/tenant/v1beta'
    assert balance(saved) == original
    assert balance(saved, requests, due=True)['state'] == 'ready'
    assert [request.url.path for request in requests] == [
        '/tenant/v1/dashboard/billing/subscription', '/tenant/v1/dashboard/billing/usage',
    ] * 2


@pytest.mark.parametrize('kind,url,expected', [
    (GEMINI, 'https://generativelanguage.googleapis.com/v1beta', 'unsupported'),
    (CHAT, 'https://api.deepseek.com/unknown', 'unsupported'),
    (CHAT, 'https://api.deepseek.com:8443/v1', 'unsupported'),
    ('qwen', 'https://dashscope-us.aliyuncs.com/compatible-mode/v1', 'auth_error'),
    (RESPONSES, 'https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'auth_error'),
])
def test_no_gateway_probe_on_official_services(connection, kind, url, expected):
    _, saved, _ = connection(kind, url)
    requests = []
    status = balance(saved, requests)
    assert not requests and status['state'] == expected


def test_dashscope_balance_requires_separate_account_reference(connection):
    root = 'https://dashscope-us.aliyuncs.com'
    patch, saved, _ = connection('qwen', root + '/compatible-mode/v1')
    pid = saved()['id']

    def configure(secret, *, first=False):
        with SessionLocal() as db:
            row = db.get(ProviderBalanceState, pid)
            refs = SecretReferenceService(db, row.workspace_id, row.actor_id, get_settings())
            credential = SecretStr(json.dumps({'access_key_id': 'fixture-id', 'access_key_secret': secret}))
            ref = refs.upsert('billing', credential, 'aliyun_access_key')
            if first:
                service = ProviderService(db, row.workspace_id, row.actor_id, get_settings())
                service.configure_balance_credential(pid, ref['reference'])
                assert balances.request_discovery(service, pid)['state'] == 'pending'

    configure('fixture-secret', first=True)
    assert saved()['capabilities']['balance_access_key_reference'] == 'billing'
    assert 'fixture-secret' not in str(saved())
    requests = []
    status = balance(saved, requests)
    assert status['method_id'] == 'dashscope:v1' and status['state'] == 'ready'
    assert status['last_result']['balance_infos'] == [{'currency': 'CNY', 'total_balance': '1000.19',
            'granted_balance': None, 'topped_up_balance': '0.19'}]
    assert patch(provider_type=NATIVE).is_success
    assert saved()['base_url'] == root + '/api/v1'
    assert balance(saved) == status
    assert patch(provider_type=MESSAGES, base_url=root + '/apps/anthropic').is_success
    assert balance(saved) == status
    assert len(requests) == 1 and requests[0].url.host == 'business.aliyuncs.com'
    assert requests[0].url.params['Action'] == 'QueryAccountBalance'
    assert 'authorization' not in requests[0].headers and 'x-relay' not in requests[0].headers
    assert 'fixture-only' not in str(requests[0].url) and 'fixture-secret' not in str(requests[0].url)
    configure('rotated-fixture')
    assert patch(provider_type='qwen', base_url=root + '/compatible-mode/v1').is_success
    invalid = balance(saved, requests)
    assert invalid['state'] == 'invalidated' and invalid['last_result'] is None and len(requests) == 1


def test_preserve_saved_custom_balance_but_discard_unfinished_receipts(connection):
    patch, saved, _ = connection(CHAT, 'https://relay.invalid/tenant/v1')
    pid = saved()['id']
    requests = []

    def reply(request):
        requests.append(request)
        return httpx.Response(200, json={'remaining': 12})

    with SessionLocal() as db:
        row = db.get(ProviderBalanceState, pid)
        service = ProviderService(db, row.workspace_id, row.actor_id, get_settings())
        service.update_balance_query_config(pid, ProviderBalanceQueryConfig(enabled=True, script='fixture'))

        def query():
            result = run_custom_balance(service, pid, ProviderBalanceQueryExecuteRequest(request={
                'url': '{{baseUrl}}/credits', 'headers': {'Authorization': 'Bearer {{apiKey}}'},
            }), transport=httpx.MockTransport(reply))
            return ProviderBalanceQueryResultRequest(query_token=result['query_token'], remaining=result['payload']['remaining'])

        service.save_balance_query_result(pid, query())
        original = saved()['capabilities']['balance_query']
        assert original['last_result']['remaining'] == 12 and 'query_token' not in original['last_result']
        for kind in (GEMINI, CHAT):
            assert patch(provider_type=kind).is_success
            assert saved()['capabilities']['balance_query'] == original
        db.expire_all()
        db.get(ProviderBalanceManualState, pid).last_attempt_at = 1
        db.commit()
        stale = query()
        assert patch(provider_type=RESPONSES).is_success
        assert patch(provider_type=CHAT).is_success
        db.expire_all()
        with pytest.raises(AppError) as failure:
            service.save_balance_query_result(pid, stale)
        assert failure.value.code == 'balance_result_stale'
        assert patch(api_key='rotated').is_success
        assert saved()['capabilities']['balance_query'] == {'config': original['config']}
    assert len(requests) == 2 and all(r.url.path == '/tenant/v1/credits' for r in requests)


def test_discard_inflight_balance_on_switch_and_honor_cooldown(connection):
    patch, saved, _ = connection(CHAT, 'https://relay.invalid/tenant/v1')
    pid = saved()['id']
    requests = []

    def reply(request):
        requests.append(request)
        assert patch(provider_type=RESPONSES).is_success
        return httpx.Response(200, json={'hard_limit_usd': 100})

    with SessionLocal() as db:
        row = db.get(ProviderBalanceState, pid)
        service = ProviderService(db, row.workspace_id, row.actor_id, get_settings())
        assert balances.run_balance(service, pid, automatic=True, transport=httpx.MockTransport(reply)) is None
        status = balances.status_for(service, pid)
        assert status['state'] == 'invalidated' and status['last_result'] is None
        assert len(requests) == 1 and saved()['provider_type'] == RESPONSES
        with pytest.raises(AppError) as failure:
            balances.request_discovery(service, pid)
        assert failure.value.code == 'balance_cooldown'


def send(adapter):
    requests = []
    def record(request):
        requests.append(request)
        return upstream(request)

    if adapter.transport:
        adapter.transport.close()
    adapter.transport = httpx.MockTransport(record)
    history = [Message('user', 'question'), Message('assistant', tool_calls=[{
        'id': 'call-1', 'type': 'function', 'function': {'name': 'lookup', 'arguments': '{"n":1}'},
    }]), Message('tool', 'result-value', tool_call_id='call-1')]
    events = list(adapter.stream_chat(history, tools=TOOLS))
    assert events[-1].type == 'completed' and ''.join(e.content or '' for e in events if e.type == 'text_delta') == 'ok'
    assert len(requests) == 1
    request = requests[0]
    body = json.loads(request.content)
    assert 'lookup' in str(body['tools']) and 'result-value' in str(body)
    assert request.headers['x-relay'] == 'station'
    return request, body


def test_switch_keeps_directory_secret_tools_and_cache_accounting(connection):
    patch, saved, runtime = connection(CHAT, 'https://relay.invalid/tenant/v1')
    initial = saved()
    previous = None
    for kind, suffix, auth in [(CHAT, '/chat/completions', 'authorization'), (RESPONSES, '/responses', 'authorization'),
                               (MESSAGES, '/messages', 'x-api-key'), (GEMINI, '/models/fixture:streamGenerateContent', 'x-goog-api-key'),
                               (CHAT, '/chat/completions', 'authorization')]:
        assert patch(provider_type=kind, model_states={'second': False}).is_success
        current = saved()
        for field in ('secret_version', 'id', 'display_name', 'base_url', 'enabled'):
            assert current[field] == initial[field]
        for field in ('default_model', 'model_states', 'discovered_model_ids', 'model_defaults', 'extra_headers'):
            assert current['capabilities'][field] == initial['capabilities'][field]
        adapter = runtime()
        if previous:
            assert not matching_identity(previous, adapter)
        previous = model_identity(adapter)
        request, body = send(adapter)
        assert request.url.path == '/tenant/v1' + suffix
        assert set(request.headers).intersection({'authorization', 'x-api-key', 'x-goog-api-key'}) == {auth}
        assert request.headers[auth].endswith('fixture-only')
        assert adapter.last_usage['cached_input_tokens'] == 8
        if kind == RESPONSES:
            assert body['prompt_cache_key'] == adapter.prompt_cache_key
            assert body['input'][-1]['call_id'] == 'call-1'
        elif kind == GEMINI:
            assert body['contents'][-1]['parts'][0]['functionResponse']['name'] == 'lookup'
        elif kind == MESSAGES:
            assert body['messages'][-1]['content'][0]['tool_use_id'] == 'call-1'
        else:
            assert body['messages'][-1]['tool_call_id'] == 'call-1'
            assert adapter.last_usage['input_tokens'] == 16 and adapter.last_usage['output_tokens'] == 3
        assert patch(provider_type=kind).is_success
        assert matching_identity(previous, runtime())
    assert not {'model_family', 'brand_id', 'structured_output_mode'} & set(saved()['capabilities'])


@pytest.mark.parametrize('kind,base,default', [
    ('ollama', 'http://127.0.0.1:11434/v1', CHAT), ('ollama_cloud', 'https://ollama.com/v1', 'ollama_cloud'),
])
def test_ollama_keeps_deployment_while_switching_wire_format(connection, kind, base, default):
    patch, saved, runtime = connection(kind, base, model_protocol=RESPONSES)
    initial = saved()
    assert initial['capabilities']['model_protocol'] == RESPONSES
    for format_, suffix in [(RESPONSES, '/v1/responses'), (MESSAGES, '/v1/messages'), (CHAT, '/v1/chat/completions'),
                            (default, '/api/chat' if kind == 'ollama_cloud' else '/v1/chat/completions')]:
        assert patch(model_protocol=format_).is_success
        row = saved()
        assert row['provider_type'] == kind and row['base_url'] == base and row['enabled']
        assert row['secret_version'] == initial['secret_version']
        assert row['capabilities'].get('model_protocol', default) == format_
        request, body = send(runtime())
        assert request.url.path.endswith(suffix)
        assert request.headers['authorization'] == ('Bearer ollama' if kind == 'ollama' else 'Bearer fixture-only')
        assert not {'previous_response_id', 'store', 'prompt_cache_key', 'include'} & body.keys()
        if suffix == '/api/chat':
            assert body['think'] is False
        else:
            assert 'think' not in body
            if format_ == CHAT:
                assert body['reasoning_effort'] == 'none' and body['stream_options'] == {'include_usage': True}
            elif format_ == RESPONSES:
                assert body['reasoning'] == {'effort': 'none'}
            else:
                assert body['thinking'] == {'type': 'disabled'}
    before = saved()
    assert patch(model_protocol=GEMINI, api_key='never-committed', model_states={'second': True}).status_code == 422
    assert saved() == before
    if kind == 'ollama':
        assert patch(provider_type=GEMINI).status_code == 409
        assert saved() == before


def test_qwen_responses_mapping_and_failed_cross_service_change(connection):
    patch, saved, runtime = connection('qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.5-plus')
    original = saved()
    assert patch(provider_type=RESPONSES, base_url='https://other.invalid/v1').status_code == 409
    assert saved() == original
    assert patch(provider_type=RESPONSES).is_success
    for mode, effort in [('off', 'none'), ('high', 'high')]:
        _, body = send(runtime(mode))
        assert body['reasoning']['effort'] == effort
        assert not {'enable_thinking', 'thinking_budget', 'preserve_thinking'} & body.keys()
    assert patch(provider_type='qwen').is_success
    _, body = send(runtime('high'))
    assert body['enable_thinking'] and body['thinking_budget'] > 0
    assert saved()['capabilities']['companion_capabilities'] == original['capabilities']['companion_capabilities']


@pytest.mark.parametrize('kind,host', [('qwen', 'dashscope.aliyuncs.com'), (CHAT, 'ws.cn-beijing.maas.aliyuncs.com')])
def test_dashscope_search_tools_and_video_survive_format_round_trip(connection, kind, host):
    patch, saved, runtime = connection(kind, f'https://{host}/compatible-mode/v1', 'qwen3.5-plus')
    initial = saved()
    video = 'data:video/mp4;base64,QUJD'
    messages = [Message('user', 'analyse', content_parts=[{'type': 'input_video', 'video_url': video, 'fps': 2}])]
    requests = []

    def respond(request):
        requests.append(request)
        if request.url.path.endswith('/generation'):
            event = {'output': {'choices': [{'message': {'role': 'assistant', 'content': 'answer'}, 'finish_reason': 'stop'}],
                     'search_info': {'search_results': [{'index': 1, 'title': 'source', 'url': 'https://example.org'}]}},
                     'usage': {'input_tokens': 16, 'output_tokens': 2, 'prompt_tokens_details': {'cached_tokens': 8}}}
            return httpx.Response(200, text=f'data: {json.dumps(event)}\n\n', headers={'content-type': 'text/event-stream'})
        return upstream(request)

    for fmt in (kind, NATIVE, RESPONSES, kind):
        assert patch(provider_type=fmt).is_success
        current = saved()
        assert current['provider_type'] == fmt and current['secret_version'] == initial['secret_version']
        assert current['base_url'] == f'https://{host}' + ('/api/v1' if fmt == NATIVE else '/compatible-mode/v1')
        for field in ('default_model', 'model_states', 'discovered_model_ids', 'model_defaults', 'extra_headers'):
            assert current['capabilities'][field] == initial['capabilities'][field]
        adapter = runtime('off', 'disabled' if fmt == RESPONSES else 'model_native')
        if adapter.transport:
            adapter.transport.close()
        adapter.transport = httpx.MockTransport(respond)
        if fmt == RESPONSES:
            from app.providers.remote.openai import ProviderResponseError
            count = len(requests)
            with pytest.raises(ProviderResponseError, match='native video'):
                list(adapter.stream_chat(messages))
            assert len(requests) == count
            image = 'data:' + 'image/jpeg;base64,QUJD'
            frames = [Message('user', 'sampled', content_parts=[{'type':'input_image', 'image_url':image}])]
            assert list(adapter.stream_chat(frames, tools=TOOLS))[-1].type == 'completed'
            assert requests[-1].url.path == '/compatible-mode/v1/responses'
            body = json.loads(requests[-1].content)
            assert {'type': 'input_image', 'image_url': image} in body['input'][-1]['content']
            assert body['tools'][0]['name'] == 'lookup'
            continue
        if fmt == NATIVE:
            for items, tools in [(messages, None), ([Message('user','search')], None), ([Message('user','lookup')], TOOLS)]:
                assert list(adapter.stream_chat(items, tools=tools))[-1].type == 'completed'
                assert str(requests[-1].url) == f'https://{host}/api/v1/services/aigc/multimodal-generation/generation'
                assert requests[-1].headers['X-DashScope-SSE'] == 'enable'
                body = json.loads(requests[-1].content)
                if items == messages:
                    assert {'video':video,'fps':2} in body['input']['messages'][0]['content']
                if tools:
                    assert body['parameters']['tools'][0]['function']['name'] == 'lookup'
                    assert 'enable_search' not in body['parameters']
                else:
                    assert body['parameters']['search_options']['enable_source']
                    assert adapter.last_sources[0]['url'] == 'https://example.org'
                assert adapter.last_usage['cached_input_tokens'] == 8
            continue
        assert list(adapter.stream_chat(messages))[-1].type == 'completed'
        body = json.loads(requests[-1].content)
        assert requests[-1].url.path == '/compatible-mode/v1/chat/completions'
        assert {'type': 'video_url', 'video_url': {'url': video}, 'fps': 2} in body['messages'][-1]['content']
        assert list(adapter.stream_chat([Message('user', 'search')]))[-1].type == 'completed'
        assert str(requests[-1].url) == f'https://{host}/compatible-mode/v1/chat/completions'
        body = json.loads(requests[-1].content)
        assert body['enable_search'] and 'enable_source' not in body['search_options']
        assert 'X-DashScope-SSE' not in requests[-1].headers
        assert adapter.last_usage['cached_input_tokens'] == 8
        assert list(adapter.stream_chat([Message('user', 'lookup')], tools=TOOLS))[-1].type == 'completed'
        request = requests[-1]
        tool_body = json.loads(request.content)
        assert request.url.path == '/compatible-mode/v1/chat/completions'
        assert 'lookup' in str(tool_body['tools'])
        assert 'enable_search' not in tool_body and 'search_options' not in tool_body
    assert len(requests) == 10
    previous = saved()
    assert patch(provider_type=NATIVE, base_url='https://relay.invalid/api/v1', api_key='fixture').status_code == 422
    assert saved() == previous


def test_incompatible_explicit_budget_cannot_break_an_enabled_connection(connection):
    patch, saved, runtime = connection(CHAT, 'https://relay.invalid/v1', model_defaults={
        'context_limit_tokens': 32000, 'reasoning_parameter': 'thinking_budget', 'reasoning_efforts': ['high'],
        'thinking_mapping': {'off': None, 'high': 4096}, 'default_thinking_mode': 'high',
    })
    before = saved()
    failure = patch(provider_type=RESPONSES, model_states={'second': True}, api_key='never-committed')
    assert failure.status_code == 422 and 'provider_reasoning_incompatible' in failure.text
    assert saved() == before
    request, body = send(runtime())
    assert request.headers['authorization'] == 'Bearer fixture-only' and body['thinking_budget'] == 4096
    assert patch(provider_type=RESPONSES, model_defaults_enabled=False).is_success
    assert saved()['capabilities']['model_defaults'] == before['capabilities']['model_defaults']
