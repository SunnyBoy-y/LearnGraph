"""Database-backed MCP slots shared by API, model and scheduled callers."""
from dataclasses import dataclass, field
from threading import Lock

from app.core.resource_capacity import capacity
from app.core.process_lock import acquire_advisory_lock, release_advisory_lock
from app.providers.ports.mcp import MCPRunnerResourceExceeded

@dataclass
class MCPBatch:
    """Share only the snapshot identity, never an ORM object, credential or grant."""
    server_id: str
    authorization_hash: str
    limit: int
    snapshot_id: str | None = None
    lock: Lock = field(default_factory=Lock)


def parallel_read(server, tool):
    name = tool['name']
    policy = (server.connection_json or {}).get('parallel_policy') or {}
    hints = tool.get('annotations') or {}
    if (server.transport != 'streamable_http' or name in policy.get('deny', ())
            or hints.get('destructiveHint') is True or hints.get('readOnlyHint') is False):
        return False
    mode = policy.get('mode', 'auto')
    contract = (server.manifest_json.get('web_tools') or {}).get(name) or {}
    if contract.get('kind') == 'fetch':  # May consume a per-URL permission.
        return False
    if mode == 'custom':
        return name in policy.get('allow', ())
    if mode == 'readonly':
        return hints.get('readOnlyHint') is True
    return mode == 'auto' and contract.get('kind') == 'search'


class MCPCapacityUnavailable(MCPRunnerResourceExceeded):
    code = "mcp_concurrency_limit"


def execution_timeout_ms(manager, server):
    import time
    from app.providers.ports.mcp import MCPTransportTimeout
    timeout = min(server.timeout_ms, getattr(manager, "execution_timeout_ms", server.timeout_ms))
    deadline = getattr(manager, "execution_deadline", None)
    if deadline is not None:
        remaining = int((deadline - time.monotonic()) * 1000)
        if remaining <= 0:
            raise MCPTransportTimeout("MCP execution exceeded its total deadline")
        timeout = min(timeout, remaining)
    return max(1, timeout)


def guarded_mcp_call(manager, server, callback):
    ttl = max(60, int(server.timeout_ms / 1000) * 4,
              int(getattr(manager.settings, "mcp_stdio_timeout_seconds", 60)) + 30)
    for index in range(min(server.max_concurrency, capacity().io_slots)):
        name = f"mcp-call:{manager.workspace_id}:{server.id}:{index}"
        token = acquire_advisory_lock(manager.db, name, ttl_seconds=ttl)
        if token:
            try:
                return callback()
            finally:
                release_advisory_lock(manager.db, name, token)
    raise MCPCapacityUnavailable("MCP server reached its cross-process execution concurrency limit")
