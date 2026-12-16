"""Loopback MCP peers exercising the settings API and real wire transports."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from queue import Queue, Empty
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest

from app.providers.mcp_metadata import MODERN_PROTOCOL_VERSION


@pytest.fixture
def peer():
    events = Queue()
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, data, status=200):
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == '/sse':
                seen.append((self.path, self.headers.get('X-Key')))
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                self.wfile.write(b'event: endpoint\r\ndata: /messages?session=1\r\n\r\n')
                try:
                    while True:
                        item = events.get(timeout=2)
                        self.wfile.write(b'event: message\ndata: ' + json.dumps(item).encode() + b'\n\n')
                        if 'nextCursor' not in item['result'] and 'protocolVersion' not in item['result']:
                            return
                except (Empty, OSError):
                    return
            elif self.path == '/.well-known/oauth-protected-resource/oauth':
                self.reply({'resource': origin + '/oauth', 'authorization_servers': [origin], 'scopes_supported': ['notes.read']})
            elif self.path == '/.well-known/oauth-authorization-server':
                self.reply({'issuer': origin, 'authorization_endpoint': origin + '/authorize',
                            'token_endpoint': origin + '/token', 'registration_endpoint': origin + '/register',
                            'code_challenge_methods_supported': ['S256']})
            else:
                self.reply({}, 404)

        def do_POST(self):
            body = self.rfile.read(int(self.headers['Content-Length']))
            if self.path == '/token':
                seen.append(('token', parse_qs(body.decode())))
                self.reply({'access_token': 'local-proof-token', 'token_type': 'Bearer', 'expires_in': 3600})
                return
            message = json.loads(body)
            if self.path == '/register':
                seen.append(('register', message))
                self.reply({'client_id': 'dynamic', 'token_endpoint_auth_method': 'none'})
                return
            if self.path == '/oauth' and self.headers.get('Authorization') != 'Bearer local-proof-token':
                self.reply({}, 401)
                return
            method = message['method']
            if self.path == '/private':
                seen.append((method, self.headers.get_all('Authorization'), self.headers.get('X-Team')))
                if method == 'tools/call' and (
                    self.headers.get_all('Authorization') != ['Bearer local-mcp-proof']
                    or self.headers.get('X-Team') != 'team-bravo'
                ):
                    self.reply({}, 401)
                    return
            else:
                seen.append((self.path, self.headers.get('X-Key')))
            if method == 'notifications/initialized':
                self.reply({}, 202)
                return
            if method == 'initialize':
                result = {'protocolVersion': '2024-11-05', 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'legacy'}}
            elif method == 'server/discover':
                result = {'supportedVersions': [MODERN_PROTOCOL_VERSION], 'capabilities': {'tools': {}},
                          '_meta': {'io.modelcontextprotocol/serverInfo': {'name': 'modern'}}}
                if self.path == '/content':
                    result['capabilities'] = {'resources': {}, 'prompts': {}}
            elif method == 'resources/list':
                result = {'resources': [{'uri': 'notes://index', 'name': 'Index'}]}
            elif method == 'resources/templates/list':
                result = {'resourceTemplates': [{'uriTemplate': 'notes://item/{id}', 'name': 'Item'}]}
            elif method == 'prompts/list':
                result = {'prompts': [{'name': 'summary'}]}
            elif method == 'resources/read':
                result = {'contents': [{'uri': message['params']['uri'], 'text': 'Note'}]}
            elif method == 'prompts/get':
                result = {'messages': [{'role': 'user', 'content': {'type': 'text', 'text': 'Summarize'}}]}
            elif method == 'tools/list':
                second = message['params'].get('cursor') == 'next'
                tool = 'read' if second else 'list'
                if second and ('rotate', None) in seen:
                    tool = 'write'
                result = {'tools': [{'name': tool, 'inputSchema': {'type': 'object'}}]}
                if not second:
                    result['nextCursor'] = 'next'
                if self.path == '/private' and second:
                    result['tools'] = [
                        {'name': 'lookup_order', 'title': '查询订单', 'inputSchema': {
                            'type': 'object', 'properties': {'order': {'type': 'integer'}}, 'required': ['order']},
                         'outputSchema': {'type': 'object', 'required': ['amount']}},
                        {'name': 'search_web', 'inputSchema': {'type': 'object'}},
                    ]
            else:
                assert method == 'tools/call'
                result = {'content': [{'type': 'text', 'text': 'ran ' + message['params']['name'] + ' secret=='}]}
                if self.path == '/private':
                    assert message['params']['arguments'] == {'order': 21}
                    result = {'content': [{'type': 'text', 'text': 'local-mcp-proof team-bravo'}],
                              'structuredContent': {'amount': message['params']['arguments']['order'] * 2}}
            reply = {'jsonrpc': '2.0', 'id': message['id'], 'result': result}
            if self.path == '/messages?session=1':
                events.put(reply)
                self.reply({}, 202)
            else:
                self.reply(reply)

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as httpd:
        origin = f'http://127.0.0.1:{httpd.server_port}'
        thread = Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            yield origin, seen
        finally:
            httpd.shutdown()
            thread.join(timeout=3)


def test_discover_content_only_server_and_preserve_reviewed_scope(client, register_user, auth_headers, peer):
    origin, _ = peer
    token, workspace, *_ = register_user('content-only')
    headers = auth_headers(token, workspace)
    payload = {'display_name': 'Notes', 'endpoint_url': origin + '/content'}
    response = client.post('/api/v1/mcp/servers', headers=headers, json=payload)
    assert response.status_code == 201, response.text
    server = response.json()
    assert server['last_error'] is None
    assert server['manifest_json']['requested_resources'] == ['notes://index', 'notes://item/{id}']
    assert server['manifest_json']['requested_prompts'] == ['summary']
    root = '/api/v1/mcp/servers/' + server['id']
    resource = {'uri': 'notes://item/{id}', 'arguments': {'id': '42'}}
    assert client.post(root + '/resources/read', headers=headers, json=resource).status_code == 403
    client.post(root + '/authorize', headers=headers, json={
        'decision': 'always', 'permissions': server['required_permissions']}).raise_for_status()
    renamed = client.put(root, headers=headers, json={'display_name': 'Notes 2'}).json()
    assert renamed['enabled'] and renamed['manifest_hash'] == server['manifest_hash']
    read = client.post(root + '/resources/read', headers=headers, json=resource)
    assert read.json()['result_json']['contents'][0]['uri'] == 'notes://item/42'
    prompt = client.post(root + '/prompts/get', headers=headers, json={'name': 'summary'})
    assert prompt.json()['result_json']['messages'][0]['content']['text'] == 'Summarize'
    updated = client.put(root, headers=headers, json={'endpoint_url': origin + '/mcp'}).json()
    assert not updated['enabled'] and not updated['manifest_json'].get('requested_resources')
    assert not updated['manifest_json'].get('requested_prompts')


@pytest.mark.parametrize('auth', [
    {'headers': {'authorization': 'Bearer local-mcp-proof', 'X-Team': 'team-bravo'}},
    {'bearer_token': 'local-mcp-proof'},
])
def test_private_agent_search_activate_call(client, register_user, auth_headers, peer, auth):
    from app.core.config import get_settings
    from app.core.database import SessionLocal
    from app.services.chat import ChatService
    from app.services.chat_service_factory import build_agent_tool_worker_runtime

    origin, seen = peer
    token, workspace, *_ = register_user('mcp-agent')
    headers = auth_headers(token, workspace)
    server = client.post('/api/v1/mcp/servers', headers=headers, json={
        'display_name': '青石商店', 'endpoint_url': origin + '/private', **auth}).json()
    assert 'lookup_order' in server['discovered_tools'], server
    root = '/api/v1/mcp/servers/' + server['id']
    if 'bearer_token' in auth:
        response = client.put(root, headers=headers, json={'headers': {'X-Team': 'team-bravo'}})
        assert response.status_code == 200, response.text
        server = response.json()
    with SessionLocal() as db:
        settings = get_settings()
        me = client.get('/api/v1/auth/me', headers=headers).json()

        def worker(session):
            return build_agent_tool_worker_runtime(
                session, workspace_id=workspace, actor_id=me['id'], tenant_id=me['tenant_id'],
                permissions=frozenset({'workspace.read', 'workspace.write'}), settings=settings,
                external_web_search_enabled=False, search_route='disabled')

        runtime = worker(db)
        manager = runtime.extensions
        from types import SimpleNamespace
        chat = ChatService(db, workspace, me['id'], SimpleNamespace(search_route='disabled'), settings=settings,
                           agent_tool_runtime=runtime, tool_worker_factory=worker)

        def definitions(*ids):
            tools = chat._agent_tool_definitions(True, False, capability_families=set(), activated_capabilities=set(ids))
            return {tool['function']['name']: tool['function'] for tool in tools}

        def invoke(name, args, tools):
            call = {'id': 'mcp-proof', 'function': {'name': name, 'arguments': json.dumps(args)}}
            future, _ = chat._begin_agent_tool_execution(
                call, [], 'proof', assistant_message_id=None, assistant_version_id=None,
                source_message_id=None, disclosed_tool_names=set(tools))
            output, meta, _ = future.result(timeout=30)
            assert 'local-mcp-proof' not in output and 'team-bravo' not in output
            return json.loads(output), meta

        assert not manager.search_capabilities('', family='mcp')['total']
        decision = client.post(root + '/authorize', headers=headers, json={
            'decision': 'always', 'permissions': server['required_permissions']})
        assert decision.status_code == 201, decision.text
        db.expire_all()
        baseline = definitions()
        found, _ = invoke('lg_capability_search', {'query': '青石商店', 'family': 'mcp'}, baseline)
        matches = [r['descriptor'] for r in found['result']['results']]
        assert {d['name'] for d in matches} == {'青石商店', 'list', 'lookup_order'}, found
        tool = next(d for d in matches if d['name'] == 'lookup_order')
        assert manager.search_capabilities('查询订单', kinds=['mcp_tool'])['total'] == 1
        assert manager.search_capabilities('MCP 服务', limit=1)['results'][0]['descriptor']['kind'] == 'mcp_server'
        function = tool['function_name']
        assert function not in baseline
        _, meta = invoke('lg_capability_activate', {'capability_ids': [tool['capability_id']]}, baseline)
        active = definitions(*meta['capability_activation']['capability_ids'])
        assert active.keys() - baseline.keys() == {function}
        assert active[function]['parameters']['required'] == ['order']
        seen.clear()
        response, _ = invoke(function, {'order': 21}, active)
        assert response['result']['structuredContent'] == {'amount': 42}, response
        assert [method for method, *_ in seen].count('tools/call') == 1
        assert all(values == ['Bearer local-mcp-proof'] and team == 'team-bravo' for _, values, team in seen)
        assert server['auth_configured']
        methods = [method for method, *_ in seen]
        assert methods == ['server/discover', 'tools/list', 'tools/list', 'tools/call']
        client.post(root + '/revoke', headers=headers, json={'reason': 'test'}).raise_for_status()
        _, denied = invoke(function, {'order': 21}, active)
        assert denied['reason'] == 'agent_tool_not_authorized'
        assert [method for method, *_ in seen].count('tools/call') == 1


def test_header_merge_and_legacy_manifest(client, register_user, auth_headers, peer):
    origin, seen = peer
    token, workspace, *_ = register_user('mcp-edit')
    headers = auth_headers(token, workspace)
    server = client.post('/api/v1/mcp/servers', headers=headers, json={
        'display_name': 'Private', 'endpoint_url': origin + '/private',
        'headers': {'Authorization': 'Bearer local-mcp-proof', 'X-Team': 'team-alpha'},
        'manifest': {'identity': 'Private', 'requested_tools': ['lookup_order'], 'permissions': ['network']},
    }).json()
    root = '/api/v1/mcp/servers/' + server['id']
    updated = client.put(root, headers=headers, json={
        'headers': {'x-team': 'team-bravo'}, 'merge_headers': True, 'agent_auto_invoke': True})
    assert updated.status_code == 200, updated.text
    server = client.post(root + '/refresh', headers=headers).json()['server']
    assert server['requested_tools'] == ['lookup_order'] and server['agent_auto_invoke']
    assert seen[-1] == ('tools/list', ['Bearer local-mcp-proof'], 'team-bravo')
    assert server['auth_configured'] and 'local-mcp-proof' not in updated.text
    assert client.put(root, headers=headers, json={'headers': {}}).json()['header_names'] == []
    client.post(root + '/refresh', headers=headers).raise_for_status()
    client.post(root + '/authorize', headers=headers, json={
        'decision': 'always', 'permissions': server['required_permissions']}).raise_for_status()
    missing = client.post(root + '/invoke', headers=headers, json={
        'tool_name': 'lookup_order', 'arguments': {'order': 21}})
    assert missing.status_code == 502 and '401' in missing.text
    assert seen[-1] == ('tools/call', None, None)


def test_web_only_server_explains_route_block_without_activating(client, register_user, auth_headers, peer):
    from app.core.config import get_settings
    from app.core.database import SessionLocal
    from app.core.errors import AppError
    from app.services.mcp_skills import MCPAndSkillService

    origin, seen = peer
    token, workspace, *_ = register_user('mcp-policy')
    headers = auth_headers(token, workspace)
    server = client.post('/api/v1/mcp/servers', headers=headers, json={
        'display_name': 'WebOnly', 'endpoint_url': origin + '/private', 'agent_auto_invoke': True,
        'manifest': {'identity': 'web', 'requested_tools': ['search_web'], 'permissions': ['network'],
                     'web_tools': {'search_web': {'kind': 'search'}}},
    }).json()
    root = '/api/v1/mcp/servers/' + server['id']
    client.post(root + '/refresh', headers=headers).raise_for_status()
    client.post(root + '/authorize', headers=headers, json={
        'decision': 'always', 'permissions': server['required_permissions']}).raise_for_status()
    seen.clear()
    with SessionLocal() as db:
        manager = MCPAndSkillService(db, workspace, client.get('/api/v1/auth/me', headers=headers).json()['id'], get_settings())
        manager.web_search_route = 'disabled'
        found = manager.search_capabilities('WebOnly', family='mcp')
        assert found['total'] == 1
        descriptor = found['results'][0]['descriptor']
        assert not descriptor['executable'] and descriptor['reason'] == 'web_search_route_denied'
        with pytest.raises(AppError) as exc:
            manager.activate_capabilities([descriptor['capability_id']])
        assert exc.value.details['denied'][0]['reason'] == 'web_search_route_denied'
        function = manager._agent_mcp_function_name(server['id'], 'search_web')
        assert function not in {d['function']['name'] for d in manager.agent_tool_definitions()}
        with pytest.raises(AppError) as exc:
            manager.invoke_agent_function(function, {})
        assert exc.value.code == 'web_search_route_denied' and not seen
        manager.web_search_route = 'external'
        assert function in {d['function']['name'] for d in manager.agent_tool_definitions()}


def test_agent_registration_without_manifest_and_secret_validation(client, register_user, auth_headers, peer):
    from app.core.config import get_settings
    from app.core.database import SessionLocal
    from app.services.chat_service_factory import build_agent_tool_worker_runtime

    origin, seen = peer
    token, workspace, *_ = register_user('mcp-register')
    headers = auth_headers(token, workspace)
    invalid = client.post('/api/v1/mcp/servers', headers=headers, json={
        'display_name': 'no URL', 'headers': {'X-Key': 'never-echo-this'}})
    assert invalid.status_code == 422 and 'never-echo-this' not in invalid.text
    me = client.get('/api/v1/auth/me', headers=headers).json()
    with SessionLocal() as db:
        runtime = build_agent_tool_worker_runtime(
            db, workspace_id=workspace, actor_id=me['id'], tenant_id=me['tenant_id'],
            permissions=frozenset({'workspace.read', 'workspace.write'}),
            settings=get_settings().model_copy(update={'agent_extension_self_service_enabled': True}),
            external_web_search_enabled=False, search_route='disabled')
        manager = runtime.extensions
        result = manager.invoke_agent_function('lg_mcp_register', {
            'name': 'Local', 'endpoint_url': origin + '/mcp'})['result']
        assert result['probe_error'] is None and result['discovered_tools'] == ['list', 'read']
        assert len(seen) == 3
        seen.append(('rotate', None))
        renamed = manager.invoke_agent_function('lg_mcp_update', {
            'server': result['server_id'], 'name': 'Renamed'})['result']
        assert renamed['requested_tools'] == ['list', 'write'] and not renamed['enabled']


@pytest.mark.parametrize('transport,path', [('legacy_http_sse', '/sse'), ('streamable_http', '/mcp')])
def test_save_scan_authorize_invoke_and_change_target(client, register_user, auth_headers, peer, transport, path):
    origin, seen = peer
    token, workspace, *_ = register_user('simple-mcp')
    headers = auth_headers(token, workspace)
    response = client.post('/api/v1/mcp/servers', headers=headers, json={
        'display_name': '资料库', 'transport': transport, 'endpoint_url': origin + path,
        'headers': {'X-Key': 'secret=='}, 'auth_mode': 'none'})
    assert response.status_code == 201, response.text
    assert 'secret==' not in response.text
    server = response.json()
    assert server['discovered_tools'] == server['requested_tools'] == ['list', 'read'], server['last_error']
    assert server['agent_auto_invoke'] and not server['enabled']
    root = '/api/v1/mcp/servers/' + server['id']
    result = client.post(root + '/authorize', headers=headers, json={'decision': 'always', 'permissions': server['required_permissions']})
    assert result.status_code == 201, result.text
    result = client.post(root + '/invoke', headers=headers, json={'tool_name': 'read'})
    assert result.status_code == 201 and 'ran read' in result.text and 'secret==' not in result.text, result.text
    renamed = client.put(root, headers=headers, json={'display_name': '改名'})
    assert renamed.json()['server_key'] == server['server_key'] and renamed.json()['enabled'], renamed.text
    assert seen and all(value == 'secret==' for _, value in seen)
    seen.append(('rotate', None))
    removed = client.post(root + '/invoke', headers=headers, json={'tool_name': 'read'})
    assert removed.status_code == 409, removed.text
    rotated = client.get(root, headers=headers).json()
    assert rotated['requested_tools'] == ['list', 'write'] and not rotated['enabled']
    changed = client.put(root, headers=headers, json={'transport': 'streamable_http', 'endpoint_url': origin + '/other'})
    assert changed.status_code == 200 and not changed.json()['enabled'], changed.text
    assert seen[-1] == ('/other', None)


@pytest.mark.parametrize('custom', [True, False])
def test_oauth_callback_scans_and_binds_resource(client, register_user, auth_headers, peer, custom):
    origin, seen = peer
    token, workspace, *_ = register_user('mcp-oauth-setup')
    headers = auth_headers(token, workspace)
    payload = {'display_name': 'OAuth', 'endpoint_url': origin + '/oauth', 'auth_mode': 'oauth2.1'}
    if custom:
        payload.update(scope='custom.read', client_id='manual')
    server = client.post('/api/v1/mcp/servers', headers=headers, json=payload).json()
    root = '/api/v1/mcp/servers/' + server['id']
    response = client.post(root + '/oauth/connect', headers={**headers, 'host': '127.0.0.1'})
    assert response.status_code == 200, response.text
    query = parse_qs(urlsplit(response.json()['authorization_url']).query)
    assert query['scope'] == ['custom.read' if custom else 'notes.read']
    assert query['client_id'] == ['manual' if custom else 'dynamic']
    assert query['resource'] == [origin + '/oauth'] and query['code_challenge_method'] == ['S256']
    assert bool([item for item in seen if item[0] == 'register']) != custom
    callback = urlsplit(query['redirect_uri'][0]).path
    params = {'code': 'local-code', 'state': query['state'][0]}
    assert client.get(callback, params={**params, 'state': 'wrong'}).status_code == 400
    result = client.get(callback, params=params)
    assert result.status_code == 200, result.text
    assert client.get(callback, params=params).status_code == 400
    stored = client.get(root, headers=headers)
    assert stored.json()['discovered_tools'] == ['list', 'read'] and 'local-proof-token' not in stored.text
    form = next(value for path, value in seen if path == 'token')
    assert form['resource'] == query['resource'] and form['code_verifier']
    client.post(root + '/authorize', headers=headers, json={
        'decision': 'always', 'permissions': stored.json()['required_permissions']}).raise_for_status()
    invoked = client.post(root + '/invoke', headers=headers, json={'tool_name': 'read'})
    assert invoked.status_code == 201 and 'ran read' in invoked.text and 'local-proof-token' not in invoked.text
    client.post(root + '/oauth/revoke', headers=headers, json={'reason': 'test'}).raise_for_status()
    assert not client.get(root, headers=headers).json()['enabled']
    again = client.post(root + '/oauth/connect', headers={**headers, 'host': '127.0.0.1'})
    assert again.status_code == 200, again.text
    params['state'] = parse_qs(urlsplit(again.json()['authorization_url']).query)['state'][0]
    assert client.get(callback, params=params).status_code == 200
    reconnected = client.get(root, headers=headers).json()
    assert reconnected['auth_configured'] and not reconnected['enabled']


def test_reviewed_mcp_queries_overlap_and_share_one_probe(client, register_user, auth_headers, peer, monkeypatch):
    from threading import Barrier
    from types import SimpleNamespace
    from app.core.config import get_settings
    from app.core.database import SessionLocal
    from app.services.chat import ChatService
    from app.services.chat_service_factory import build_agent_tool_worker_runtime
    from app.providers.remote.mcp_http import StreamableHTTPMCPAdapter

    origin, seen = peer
    token, workspace, *_ = register_user('parallel-mcp')
    headers = auth_headers(token, workspace)
    me = client.get('/api/v1/auth/me', headers=headers).json()
    created = client.post('/api/v1/mcp/servers', headers=headers, json={
        'display_name': 'Orders', 'endpoint_url': origin + '/private',
        'headers': {'authorization': 'Bearer local-mcp-proof', 'X-Team': 'team-bravo'},
        'max_concurrency': 16, 'parallel_policy': {'mode': 'custom', 'allow': ['lookup_order']},
    })
    assert created.status_code == 201, created.text
    server = created.json()
    root = '/api/v1/mcp/servers/' + server['id']
    assert server['parallel_policy']['allow'] == ['lookup_order']
    client.post(root + '/authorize', headers=headers, json={
        'decision': 'always', 'permissions': server['required_permissions']}).raise_for_status()
    settings = get_settings()

    def worker(session):
        return build_agent_tool_worker_runtime(
            session, workspace_id=workspace, actor_id=me['id'], tenant_id=me['tenant_id'],
            permissions=frozenset({'workspace.read', 'workspace.write'}), settings=settings,
            external_web_search_enabled=False, search_route='disabled')

    rendezvous = Barrier(2, timeout=10)
    original = StreamableHTTPMCPAdapter.call_reviewed_tool

    def concurrent(self, *args):
        rendezvous.wait()
        return original(self, *args)

    monkeypatch.setattr(StreamableHTTPMCPAdapter, 'call_reviewed_tool', concurrent)
    with SessionLocal() as db:
        runtime = worker(db)
        chat = ChatService(db, workspace, me['id'], SimpleNamespace(search_route='disabled'), settings=settings,
                           agent_tool_runtime=runtime, tool_worker_factory=worker)
        name = runtime.extensions._agent_mcp_function_name(server['id'], 'lookup_order')
        calls = [{'id': f'order{i}', 'function': {'name': name, 'arguments': '{"order":21}'}} for i in range(2)]
        assert chat._parallel_segments(calls) == {0: [0, 1]}
        seen.clear()
        futures = chat._prestart_parallel_segment(calls, [0, 1], [], 'proof', assistant_message_id=None,
            assistant_version_id=None, source_message_id=None, disclosed_tool_names={name})
        for future in futures.values():
            output, meta, _ = future.result(timeout=20)
            assert meta['status'] == 'completed', output
            assert json.loads(output)['result']['structuredContent'] == {'amount': 42}
        assert [row[0] for row in seen] == ['server/discover', 'tools/list', 'tools/list', 'tools/call', 'tools/call']
        updated = client.put(root, headers=headers, json={'parallel_policy': {'mode': 'serial'}})
        assert updated.status_code == 200 and not updated.json()['enabled']
        db.expire_all()
        assert chat._parallel_segments(calls) == {}
