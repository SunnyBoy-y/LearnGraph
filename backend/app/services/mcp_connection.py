"""Connection settings shared by registration, updates and the MCP runtime."""
import hashlib
import json
from pathlib import Path
import re

from app.core.errors import AppError
from app.providers.remote.mcp_stdio import DockerStdioMCPRunner
from app.services.mcp_secret_store import decrypt_mcp_secret, encrypt_mcp_secret


def read_headers(settings, server):
    if not server.headers_ciphertext:
        return {}
    return json.loads(decrypt_mcp_secret(settings, server.headers_ciphertext, label="MCP headers"))


def connection_settings(settings, payload, transport, endpoint, server=None):
    previous = (server.connection_json or {}) if server else {}
    same_target = bool(server and endpoint == server.endpoint_url)
    mode = payload.auth_mode or previous.get("auth_mode", "none")
    if payload.command and transport != "stdio":
        raise AppError(422, "mcp_http_command", "HTTP 服务请填写 URL")
    if transport == "stdio" and (payload.headers or mode != "none" or payload.scope or payload.client_id):
        raise AppError(422, "mcp_stdio_http", "stdio 仅使用启动命令")
    if payload.bearer_token is not None:
        if not re.fullmatch(r"[\x21-\x7e]{1,8192}", payload.bearer_token.get_secret_value()):
            raise AppError(422, "mcp_bearer_invalid", "Bearer 凭据不能为空或包含空白字符")
        if mode != "none":
            raise AppError(422, "mcp_auth_conflict", "请仅使用一种鉴权方式")
    if payload.headers is None and same_target:
        headers = read_headers(settings, server)
    else:
        headers = {key: value.get_secret_value() for key, value in (payload.headers or {}).items()}
        if same_target and payload.merge_headers and headers:
            replaced = {name.lower() for name in headers}
            previous_headers = read_headers(settings, server)
            headers = {**{k: v for k, v in previous_headers.items() if k.lower() not in replaced}, **headers}
    if len(headers) > 64:
        raise AppError(422, "mcp_header_invalid", "最多配置 64 个请求头")
    seen = set()
    for name, value in headers.items():
        key = name.lower()
        if (not re.fullmatch(r"[a-zA-Z0-9!#$%&'*+.^_`|~-]{1,128}", name) or key in seen
                or key.startswith(("mcp-", "x-learngraph-", "proxy-"))
                or key in {"content-length", "content-type", "transfer-encoding", "connection", "host",
                           "accept", "upgrade", "te", "trailer", "expect"}
                or not re.fullmatch(r"[\x20-\x7e]{1,8192}", value) or value != value.strip()):
            raise AppError(422, "mcp_header_invalid", "Headers 包含重复、保留或无效的请求头")
        seen.add(key)
    if mode != "none" and "authorization" in seen:
        raise AppError(422, "mcp_auth_conflict", "OAuth 2.1 会自动设置 Authorization，请移除该请求头")
    if payload.bearer_token is not None and "authorization" in seen:
        raise AppError(422, "mcp_auth_conflict", "Bearer 凭据和 Authorization 请求头不能同时设置")
    raw = json.dumps(headers, sort_keys=True)
    config = {
        # A partial update must never expand an explicitly reviewed allowlist.
        "auto_discover": payload.manifest is None and (server is None or previous.get("auto_discover", False)),
        "auth_mode": mode,
        "header_names": sorted(headers),
        "headers_hash": hashlib.sha256(raw.encode()).hexdigest() if headers else None,
    }
    # Omitted fields retain the reviewed policy. Keep legacy manifest hashes
    # stable when the default policy is selected.
    policy = previous.get("parallel_policy") if same_target else None
    if payload.parallel_policy is not None:
        policy = payload.parallel_policy.model_dump(mode="json")
    if policy and (policy.get("mode") != "auto" or policy.get("allow") or policy.get("deny")):
        config["parallel_policy"] = policy
    if mode == "oauth2.1":
        for key in ("scope", "client_id"):
            value = getattr(payload, key) if key in payload.model_fields_set else previous.get(key)
            config[key] = (value or "").strip() or None
    if same_target and all(previous.get(k) == config.get(k) for k in ("scope", "client_id", "auth_mode", "headers_hash")):
        if previous.get("oauth"):
            config["oauth"] = previous["oauth"]
    return config, encrypt_mcp_secret(settings, raw) if headers else None


def launch_settings(manager, command, server=None):
    from app.services import desktop_shell
    same_command = bool(server and server.launch_spec_hash and command == server.launch_command)
    if desktop_shell.is_native_host(manager.settings):
        if same_command and not server.runner_image_digest:
            # Preserve the native working directory and configured environment.
            return None
        directory = Path.home()
        for arg in command[1:]:
            path = Path(arg)
            if path.is_absolute() and path.suffix.lower() in {".py", ".js", ".mjs", ".cjs"}:
                directory = path.parent
                break
        return {"cwd": str(directory)}
    runner = DockerStdioMCPRunner(manager.settings)
    digest = str(runner.image_ref or "").split("@")[-1]
    if same_command and server.runner_image_digest and digest == server.runner_image_digest:
        return None
    if not runner.available or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise AppError(409, "mcp_stdio_unavailable", "请启用隔离运行环境并安装固定摘要的沙箱镜像，或使用 Windows 或 macOS 桌面端。")
    if len(command) > manager.settings.mcp_stdio_command_args_max or command[0].split("/")[-1].lower() not in {"python", "python3", "node", "nodejs"}:
        raise AppError(422, "mcp_stdio_command", "隔离运行环境支持 Python 或 Node 启动命令，请检查命令和参数数量。")
    return {"image_digest": digest}


def finish_configuration(manager, server, command, launch):
    try:
        if launch:
            if "cwd" in launch:
                from app.services import desktop_mcp
                return desktop_mcp.register(manager, server.id, command=command, environment={}, **launch)
            return manager.register_stdio_launch_spec(server.id, command=command, **launch)
        if not server.connection_json.get("auto_discover"):
            return server
        if server.connection_json["auth_mode"] == "oauth2.1" and not server.connection_json.get("oauth"):
            return server
        if server.transport == "stdio" and server.launch_status != "approved":
            return server
        manager.refresh_server(server.id)
    except AppError as exc:
        # Registration is durable. Expose a retryable failure on the same row.
        manager.db.rollback()
        if exc.code == 'mcp_configuration_changed':
            raise
        manager.db.refresh(server)
        server.status, server.enabled, server.last_error = "unavailable", False, exc.message
        manager.db.commit()
    return server
