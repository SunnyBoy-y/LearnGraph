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
            seen.append((self.path, self.headers.get('X-Key')))
            if method == 'notifications/initialized':
                self.reply({}, 202)
                return
            if method == 'initialize':
                result = {'protocolVersion': '2024-11-05', 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'legacy'}}
            elif method == 'server/discover':
                result = {'supportedVersions': [MODERN_PROTOCOL_VERSION], 'capabilities': {'tools': {}},
                          '_meta': {'io.modelcontextprotocol/serverInfo': {'name': 'modern'}}}
            elif method == 'tools/list':
                second = message['params'].get('cursor') == 'next'
                tool = 'read' if second else 'list'
                if second and ('rotate', None) in seen:
                    tool = 'write'
                result = {'tools': [{'name': tool, 'inputSchema': {'type': 'object'}}]}
                if not second:
                    result['nextCursor'] = 'next'
            else:
                assert method == 'tools/call'
                result = {'content': [{'type': 'text', 'text': 'ran ' + message['params']['name'] + ' secret=='}]}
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
