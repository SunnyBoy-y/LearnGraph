"""Discover OAuth metadata for the configured MCP resource and bind a PKCE flow."""
import json
import re
from urllib.parse import urlsplit

import httpx
from sqlalchemy import select

from app.core.errors import AppError
from app.domain.extension_models import MCPServerCredential
from app.providers.mcp_metadata import MODERN_PROTOCOL_VERSION, request_params
from app.providers.mcp_network import PinnedMCPTransport
from app.services.mcp_connection import read_headers
from app.services.mcp_oauth import _dynamic_registration_request, _validate_token_endpoint


def _endpoint(value, resource):
    if not isinstance(value, str) or not value or "\\" in value or any(c.isspace() for c in value):
        raise AppError(502, "mcp_oauth_metadata_invalid", "OAuth 元数据中的端点无效")
    url = _validate_token_endpoint(value)
    loopback = {"localhost", "127.0.0.1", "::1"}
    if urlsplit(url).hostname in loopback and urlsplit(resource).hostname not in loopback:
        raise AppError(502, "mcp_oauth_origin_invalid", "远程 OAuth 元数据指向了本机地址")
    return url


def _client(url):
    return httpx.Client(transport=PinnedMCPTransport(httpx.URL(url).raw_host.decode("ascii")),
                        follow_redirects=False, trust_env=False, timeout=5)


def _metadata(urls, resource):
    for url in dict.fromkeys(urls):
        _endpoint(url, resource)
        with _client(url) as client, client.stream("GET", url, headers={"Accept": "application/json"}) as response:
            if response.status_code in (404, 405):
                continue
            response.raise_for_status()
            body = bytearray()
            for chunk in response.iter_bytes():
                body.extend(chunk)
                if len(body) > 256 * 1024:
                    raise AppError(502, "mcp_oauth_metadata_large", "OAuth 元数据过大")
            try:
                data = json.loads(body)
            except (ValueError, UnicodeError):
                continue
            if isinstance(data, dict):
                return data
    return {}


def _challenge(manager, server):
    endpoint = server.endpoint_url
    headers = read_headers(manager.settings, server)
    if server.transport == "legacy_http_sse":
        headers["Accept"] = "text/event-stream"
        method, body = "GET", None
    else:
        headers.update({"Accept": "application/json, text/event-stream", "Mcp-Method": "server/discover",
                        "Mcp-Protocol-Version": MODERN_PROTOCOL_VERSION})
        method = "POST"
        body = {"jsonrpc": "2.0", "id": 1, "method": "server/discover",
                "params": request_params({}, MODERN_PROTOCOL_VERSION)}
    with _client(endpoint) as client, client.stream(method, endpoint, headers=headers, json=body) as response:
        if response.status_code not in (401, 403):
            return {}
        challenge = response.headers.get("www-authenticate", "")
        return dict(re.findall(r'\b(resource_metadata|scope)\s*=\s*"([^"]+)"', challenge))


def _discover(manager, server):
    url = _endpoint(server.endpoint_url, server.endpoint_url)
    challenge = _challenge(manager, server)
    target = urlsplit(url)
    origin = f"{target.scheme}://{target.netloc}"
    root = origin + "/.well-known/oauth-protected-resource"
    locations = [root + target.path.rstrip("/"), root]
    if challenge.get("resource_metadata"):
        locations.insert(0, challenge["resource_metadata"])
    protected = _metadata(locations, url)
    resource = _endpoint(protected.get("resource", url), url)
    if url != resource and not url.startswith(resource.rstrip("/") + "/"):
        raise AppError(502, "mcp_resource_mismatch", "OAuth 资源地址与 MCP 服务不匹配")
    servers = protected.get("authorization_servers", [origin])
    if not isinstance(servers, list) or not servers:
        raise AppError(502, "mcp_oauth_server_missing", "服务未声明授权服务器")
    issuer = _endpoint(servers[0], url)
    parsed = urlsplit(issuer)
    base = f"{parsed.scheme}://{parsed.netloc}"
    path = parsed.path.rstrip("/")
    metadata = _metadata([base + "/.well-known/oauth-authorization-server" + path,
                          base + "/.well-known/openid-configuration" + path,
                          issuer.rstrip("/") + "/.well-known/openid-configuration"], url)
    if metadata.get("issuer") != issuer:
        raise AppError(502, "mcp_oauth_issuer_mismatch", "缺少 OAuth 授权服务器元数据或 issuer 不匹配")
    methods = metadata.get("code_challenge_methods_supported")
    if not isinstance(methods, list) or "S256" not in methods:
        raise AppError(502, "mcp_oauth_pkce", "授权服务器未声明支持 PKCE S256")
    scopes = protected.get("scopes_supported", [])
    if not isinstance(scopes, list) or any(not isinstance(s, str) for s in scopes):
        raise AppError(502, "mcp_oauth_scope", "服务返回的 scope 无效")
    scope = server.connection_json.get("scope") or challenge.get("scope") or " ".join(scopes)
    if len(scope) > 500:
        raise AppError(422, "mcp_oauth_scope", "服务声明的 scope 过长，请指定所需的 scope")
    return metadata, resource, scope


def _client_id(manager, server, metadata, redirect_uri, scope):
    config = server.connection_json
    if config.get("client_id"):
        return config["client_id"]
    issuer = metadata["issuer"]
    trusted = manager.settings.mcp_oauth_trusted_issuers
    if trusted and issuer.rstrip("/") not in trusted:
        raise AppError(403, "mcp_oauth_issuer_untrusted", "该授权服务器未列入动态注册允许名单，请指定 Client ID")
    previous = config.get("oauth", {})
    if previous.get("issuer") == issuer and previous.get("redirect_uri") == redirect_uri:
        return previous["client_id"]
    if not metadata.get("registration_endpoint"):
        raise AppError(422, "mcp_oauth_dcr_unavailable", "授权服务器未提供动态注册，请在编辑中填写 Client ID")
    registration = _endpoint(metadata["registration_endpoint"], server.endpoint_url)
    payload = {"client_name": "LearnGraph", "redirect_uris": [redirect_uri],
               "application_type": "native" if urlsplit(redirect_uri).hostname in {"localhost", "127.0.0.1", "::1"} else "web",
               "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"],
               "token_endpoint_auth_method": "none"}
    if scope:
        payload["scope"] = scope
    result = _dynamic_registration_request(url=registration, payload=payload)
    client_id = result.get("client_id")
    if not isinstance(client_id, str) or not 0 < len(client_id) <= 200 or result.get("token_endpoint_auth_method", "none") != "none":
        raise AppError(502, "mcp_oauth_dcr_invalid", "动态注册未返回可用的公共客户端，请填写 Client ID")
    return client_id


def start(manager, server_id, redirect_uri):
    server = manager.require_server(server_id)
    if (server.connection_json or {}).get("auth_mode") != "oauth2.1" or not server.endpoint_url:
        raise AppError(422, "mcp_oauth_disabled", "请先选择 OAuth 2.1 鉴权")
    _validate_token_endpoint(redirect_uri)
    original = (server.manifest_hash, server.authorization_generation)
    lifecycle = manager.oauth_lifecycle()
    lifecycle._require_store()
    try:
        metadata, resource, scope = _discover(manager, server)
        auth_endpoint = _endpoint(metadata.get("authorization_endpoint"), resource)
        token_endpoint = _endpoint(metadata.get("token_endpoint"), resource)
        client_id = _client_id(manager, server, metadata, redirect_uri, scope)
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
        raise AppError(502, "mcp_oauth_discovery_failed", "无法读取 MCP 服务的 OAuth 元数据") from exc
    manager.db.refresh(server, with_for_update=True)
    if original != (server.manifest_hash, server.authorization_generation):
        raise AppError(409, "mcp_oauth_changed", "连接配置已更新，请重新授权")
    server.connection_json = {**server.connection_json, "oauth": {
        "issuer": metadata["issuer"], "require_iss": bool(metadata.get("authorization_response_iss_parameter_supported")),
        "token_endpoint": token_endpoint, "resource": resource, "client_id": client_id,
        "actor_id": manager.actor_id, "redirect_uri": redirect_uri,
    }}
    manager._supersede_grants("mcp_server", server.id)
    server.enabled = False
    server.current_snapshot_id = None
    server.authorization_generation += 1
    server.status = "authorization_required"
    server.last_error = None
    result = lifecycle.build_authorization_url(server, auth_endpoint=auth_endpoint, redirect_uri=redirect_uri,
                                               scope=scope, client_id=client_id)
    return {"authorization_url": result["authorization_url"]}


def complete(db, settings, state, code, iss):
    from app.services.mcp_skills import MCPAndSkillService
    record = db.scalar(select(MCPServerCredential).where(MCPServerCredential.pending_state == state,
                                                        MCPServerCredential.status == "pending").with_for_update())
    if not record or not state:
        raise AppError(400, "mcp_oauth_state", "授权请求已失效，请返回 LearnGraph 重试")
    from app.repositories.extensions import MCPServerRepository
    server = MCPServerRepository(db, record.workspace_id).require(record.server_id, "MCP server")
    bound = (server.connection_json or {}).get("oauth")
    if not bound or record.id != server.auth_reference or record.pending_redirect_uri != bound["redirect_uri"]:
        raise AppError(400, "mcp_oauth_binding", "授权请求与 MCP 连接不匹配")
    if (iss is not None or bound["require_iss"]) and iss != bound["issuer"]:
        raise AppError(400, "mcp_oauth_issuer_mismatch", "OAuth 回调 issuer 不匹配")
    manager = MCPAndSkillService(db, record.workspace_id, bound["actor_id"], settings)
    manager.oauth_lifecycle().exchange_authorization_code(server, authorization_code=code,
        returned_state=state, token_endpoint=bound["token_endpoint"], client_id=bound["client_id"])
    manager.refresh_server(server.id)
