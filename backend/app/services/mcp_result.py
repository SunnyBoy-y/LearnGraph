"""Credential-safe projections of third-party MCP results."""
from typing import Any
from app.services.mcp_skills import _redact_sensitive_keys


def redact_result(manager, server, result: Any):
    result = _redact_sensitive_keys(result)
    secret = manager._credential_secret(server) if server.auth_reference else None
    secrets = [secret] if secret else []
    from app.services import desktop_shell
    if getattr(server, 'transport', None) == 'stdio' and desktop_shell.is_native_host(getattr(manager, 'settings', None)):
        from app.services.desktop_mcp import _read
        secrets.extend(value for value in _read(manager, server)['environment'].values() if value)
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
