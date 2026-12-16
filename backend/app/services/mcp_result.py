"""Credential-safe projections of third-party MCP results."""
from typing import Any
from app.services.mcp_skills import _redact_sensitive_keys


def header_secrets(headers: dict[str, str]) -> list[str]:
    return [value for key, value in headers.items() if value and (
        len(value) >= 6 or any(word in key.lower() for word in ('auth', 'token', 'key', 'secret', 'cookie'))
    )]


def redact_result(manager, server, result: Any, *, adapter=None):
    result = _redact_sensitive_keys(result)
    from app.providers.remote.mcp_http import StreamableHTTPMCPAdapter
    if isinstance(adapter, StreamableHTTPMCPAdapter):
        # Use the credentials actually sent, even if OAuth rotates during the call.
        return redact_echoes(result, header_secrets(adapter.extra_headers), adapter.bearer_token)
    secret = manager._credential_secret(server) if server.auth_reference else None
    secrets = [secret] if secret else []
    if getattr(server, 'headers_ciphertext', None):
        from app.services.mcp_connection import read_headers
        headers = read_headers(manager.settings, server)
        secrets.extend(header_secrets(headers))
    from app.services import desktop_shell
    if getattr(server, 'transport', None) == 'stdio' and desktop_shell.is_native_host(getattr(manager, 'settings', None)):
        from app.services.desktop_mcp import _read
        secrets.extend(value for value in _read(manager, server)['environment'].values() if value)
    return redact_echoes(result, secrets)


def redact_echoes(result, secrets, bearer=None):
    if bearer:
        secrets.append(bearer)
    secrets.extend([value.split(' ', 1)[1] for value in secrets if value.lower().startswith('bearer ') and len(value) > 7])
    if not secrets:
        return result
    def walk(value):
        if isinstance(value,str):
            for item in sorted(secrets, key=len, reverse=True):
                value = value.replace(item,"[REDACTED]")
            return value
        if isinstance(value,list): return [walk(item) for item in value]
        if isinstance(value,dict): return {walk(str(key)):walk(item) for key,item in value.items()}
        return value
    return walk(result)
