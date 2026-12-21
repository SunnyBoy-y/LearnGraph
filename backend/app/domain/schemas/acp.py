from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


class ACPAgentCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_key: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9_-]*$")
    display_name: str = Field(min_length=1, max_length=160)
    transport: Literal["stdio"] = "stdio"
    command: list[str] = Field(min_length=1, max_length=16)
    args: list[str] = Field(default_factory=list, max_length=64)
    env: dict[str, str] | None = None
    default_cwd: str | None = Field(default=None, max_length=1024)
    enabled: bool = True
    inject_learngraph_mcp: bool = True
    passthrough_external_mcp: bool = False

    @field_validator("command")
    @classmethod
    def validate_command(cls, value: list[str]) -> list[str]:
        cleaned = [item.strip() for item in value]
        if not cleaned or any(not item for item in cleaned):
            raise ValueError("command must contain non-empty strings")
        return cleaned


class ACPAgentUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    display_name: str | None = Field(default=None, min_length=1, max_length=160)
    command: list[str] | None = Field(default=None, min_length=1, max_length=16)
    args: list[str] | None = Field(default=None, max_length=64)
    env: dict[str, str] | None = None
    clear_env: bool = False
    default_cwd: str | None = Field(default=None, max_length=1024)
    enabled: bool | None = None
    inject_learngraph_mcp: bool | None = None
    passthrough_external_mcp: bool | None = None

    @field_validator("command")
    @classmethod
    def validate_command(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        cleaned = [item.strip() for item in value]
        if not cleaned or any(not item for item in cleaned):
            raise ValueError("command must contain non-empty strings")
        return cleaned


class ACPAgentView(BaseModel):
    id: str
    workspace_id: str
    agent_key: str
    display_name: str
    transport: str
    command: list[str]
    args: list[str]
    env_keys: list[str] = Field(default_factory=list)
    default_cwd: str | None = None
    enabled: bool
    inject_learngraph_mcp: bool
    passthrough_external_mcp: bool
    launch_status: str
    launch_spec_hash: str | None = None
    launch_approved_by: str | None = None
    launch_approved_at: datetime | None = None
    capabilities_json: dict[str, Any] = Field(default_factory=dict)
    last_error: str | None = None
    last_probed_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class ACPDetectedAgentView(BaseModel):
    agent_key: str
    display_name: str
    command: list[str]
    args: list[str]
    executable_path: str
    transport: Literal["stdio"] = "stdio"


class ACPProbeResultView(BaseModel):
    protocol_version: int
    agent_info: dict[str, Any] = Field(default_factory=dict)
    agent_capabilities: dict[str, Any] = Field(default_factory=dict)
    auth_methods: list[dict[str, Any]] = Field(default_factory=list)


class ACPModelView(BaseModel):
    id: str
    name: str


class ACPAgentModelsView(BaseModel):
    agent_id: str
    current_model: str | None = None
    models: list[ACPModelView] = Field(default_factory=list)


class ACPSessionAttachRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(min_length=1, max_length=36)
    cwd: str | None = Field(default=None, max_length=1024)
    additional_directories: list[str] = Field(default_factory=list, max_length=16)


class ACPSessionBindingView(BaseModel):
    id: str
    workspace_id: str
    chat_session_id: str
    acp_agent_id: str
    external_session_id: str
    cwd: str
    current_mode: str | None = None
    current_model: str | None = None
    modes_json: dict[str, Any] = Field(default_factory=dict)
    models_json: dict[str, Any] = Field(default_factory=dict)
    config_options_json: list[dict[str, Any]] = Field(default_factory=list)
    available_commands_json: list[dict[str, Any]] = Field(default_factory=list)
    usage_json: dict[str, Any] = Field(default_factory=dict)
    status: str
    created_at: datetime
    updated_at: datetime


class ACPPromptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    content: str = Field(min_length=1, max_length=100_000)
    context_blocks: list[dict[str, Any]] = Field(default_factory=list, max_length=32)


class ACPConfigUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode_id: str | None = Field(default=None, min_length=1, max_length=80)
    model_id: str | None = Field(default=None, min_length=1, max_length=200)
    config_id: str | None = Field(default=None, min_length=1, max_length=80)
    value: str | None = Field(default=None, min_length=1, max_length=200)


class ACPPermissionDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outcome: Literal["selected", "cancelled"]
    option_id: str | None = Field(default=None, min_length=1, max_length=160)


class ACPPermissionDecisionView(BaseModel):
    request_id: str
    resolved: bool

