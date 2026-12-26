from __future__ import annotations

import hashlib
import json
import shutil
from typing import Any

from acp import PROTOCOL_VERSION as SDK_PROTOCOL_VERSION
from acp.schema import (
    ClientCapabilities,
    EnvVariable,
    FileSystemCapabilities,
    HttpHeader,
    HttpMcpServer,
    Implementation,
    McpServerStdio,
    SseMcpServer,
    TextContentBlock,
)

from app.core.version import application_version

ACP_PROTOCOL_VERSION = int(SDK_PROTOCOL_VERSION)


def client_info() -> dict[str, str]:
    return {"name": "LearnGraph", "version": application_version()}


def build_client_info() -> Implementation:
    return Implementation(name="LearnGraph", version=application_version())


def build_client_capabilities(
    *,
    fs_read: bool = False,
    fs_write: bool = False,
    terminal: bool = False,
) -> ClientCapabilities:
    fs_caps = (
        FileSystemCapabilities(read_text_file=fs_read, write_text_file=fs_write)
        if (fs_read or fs_write)
        else None
    )
    return ClientCapabilities(fs=fs_caps, terminal=terminal)


def build_mcp_server_models(
    raw_servers: list[dict[str, Any]] | None,
) -> list[HttpMcpServer | SseMcpServer | McpServerStdio]:
    models: list[HttpMcpServer | SseMcpServer | McpServerStdio] = []
    for entry in raw_servers or []:
        if not isinstance(entry, dict):
            continue
        srv_type = str(entry.get("type") or "stdio")
        name = str(entry.get("name") or "")
        if not name:
            continue
        headers = [
            HttpHeader(name=str(h.get("name") or ""), value=str(h.get("value") or ""))
            for h in (entry.get("headers") or [])
            if isinstance(h, dict) and h.get("name") is not None
        ]
        if srv_type == "http" and entry.get("url"):
            models.append(HttpMcpServer(name=name, url=str(entry["url"]), headers=headers))
        elif srv_type == "sse" and entry.get("url"):
            models.append(SseMcpServer(name=name, url=str(entry["url"]), headers=headers))
        elif entry.get("command"):
            env_vars = [
                EnvVariable(name=str(e.get("name") or ""), value=str(e.get("value") or ""))
                for e in (entry.get("env") or [])
                if isinstance(e, dict) and e.get("name") is not None
            ]
            models.append(
                McpServerStdio(
                    name=name,
                    command=str(entry["command"]),
                    args=[str(a) for a in (entry.get("args") or [])],
                    env=env_vars,
                )
            )
    return models


def build_prompt_blocks(
    content: str,
    context_blocks: list[dict[str, Any]] | None = None,
) -> list[Any]:
    from acp.schema import (
        AudioContentBlock,
        EmbeddedResourceContentBlock,
        ImageContentBlock,
        ResourceContentBlock,
    )

    blocks: list[Any] = []
    for raw in context_blocks or []:
        if not isinstance(raw, dict):
            continue
        btype = raw.get("type")
        if btype == "text" and isinstance(raw.get("text"), str):
            blocks.append(TextContentBlock(text=raw["text"]))
        elif btype == "image":
            blocks.append(ImageContentBlock.model_validate(raw))
        elif btype == "audio":
            blocks.append(AudioContentBlock.model_validate(raw))
        elif btype == "resource_link":
            blocks.append(ResourceContentBlock.model_validate(raw))
        elif btype == "resource":
            blocks.append(EmbeddedResourceContentBlock.model_validate(raw))
    blocks.append(TextContentBlock(text=content))
    return blocks


def compute_launch_spec_hash(command: list[str], args: list[str]) -> str:
    payload = json.dumps({"command": command, "args": args}, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def supports_load_session(capabilities: dict[str, Any] | None) -> bool:
    if not isinstance(capabilities, dict):
        return False
    if capabilities.get("loadSession") is True or capabilities.get("load_session") is True:
        return True
    session_caps = capabilities.get("sessionCapabilities") or capabilities.get("session_capabilities")
    if isinstance(session_caps, dict):
        return "load" in session_caps
    return False


def supports_resume_session(capabilities: dict[str, Any] | None) -> bool:
    if not isinstance(capabilities, dict):
        return False
    session_caps = capabilities.get("sessionCapabilities") or capabilities.get("session_capabilities")
    return isinstance(session_caps, dict) and "resume" in session_caps


def supports_close_session(capabilities: dict[str, Any] | None) -> bool:
    if not isinstance(capabilities, dict):
        return False
    session_caps = capabilities.get("sessionCapabilities") or capabilities.get("session_capabilities")
    return isinstance(session_caps, dict) and "close" in session_caps


_LOCAL_ACP_PRESETS: tuple[tuple[str, str, str, list[str]], ...] = (
    ("agy", "Antigravity CLI (agy)", "agy", ["acp", "--stdio"]),
    ("claude-agent-acp", "Claude Agent ACP", "claude-agent-acp", []),
    ("codex-acp", "Codex ACP", "codex-acp", []),
    ("opencode", "OpenCode ACP", "opencode", ["acp"]),
    ("gemini", "Gemini CLI (ACP)", "gemini", ["--acp"]),
)


def detect_local_acp_agents() -> list[dict[str, Any]]:
    """Detect locally installed ACP-compatible CLI agents."""
    found: list[dict[str, Any]] = []
    for agent_key, display_name, binary, args in _LOCAL_ACP_PRESETS:
        executable_path = shutil.which(binary)
        if executable_path:
            found.append(
                {
                    "agent_key": agent_key,
                    "display_name": display_name,
                    "command": [binary],
                    "args": list(args),
                    "executable_path": executable_path,
                    "transport": "stdio",
                }
            )
    return found
