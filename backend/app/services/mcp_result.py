"""Credential-safe projections of third-party MCP results."""
from typing import Any
from app.services.mcp_skills import _redact_sensitive_keys


def redact_result(manager, server, result: Any):
    result = _redact_sensitive_keys(result)
    secret = manager._credential_secret(server) if server.auth_reference else None
    secrets = [secret] if secret else []
    if getattr(server, 'headers_ciphertext', None):
        from app.services.mcp_connection import read_headers
        headers = read_headers(manager.settings, server)
        secrets.extend(value for key, value in headers.items()
                       if len(value) >= 6 or any(word in key.lower() for word in ('auth', 'token', 'key', 'secret', 'cookie')))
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
