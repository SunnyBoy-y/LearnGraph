from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from uuid import uuid4

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    field_validator,
    model_validator,
)

from app.domain.schemas.common import ORMModel


MCPPermission = Literal[
    "network",
    "file.read",
    "file.write",
    "model.invoke",
    "user_data.read",
    "user_data.write",
    "graph.read",
    "graph.write",
    "roadmap.read",
    "roadmap.write",
    "learning.read",
    "learning.write",
    "usage.read",
    "usage.write",
    "sandbox.execute",
]
BuiltinSkillTool = Literal[
    "builtin.review.list_due",
    "builtin.graph.read",
    "builtin.graph.cover.read",
    "builtin.graph.cover.update",
    "builtin.graph.update_candidate_node",
    "builtin.roadmap.read",
    "builtin.roadmap.replan",
    "builtin.action.list",
    "builtin.action.create",
    "builtin.action.update",
    "builtin.learning.mastery.read",
    "builtin.learning.evidence.record",
    "builtin.usage.summary",
    "builtin.usage.budget.create",
    "builtin.usage.budget.update",
]
BuiltinSkillPermission = Literal[
    "mastery.read",
    "graph.read",
    "graph.write",
    "roadmap.read",
    "roadmap.write",
    "learning.read",
    "learning.write",
    "usage.read",
    "usage.write",
]


class MCPWebToolContract(BaseModel):
    """Locally authorized result mapping, never inferred from remote annotations."""
    model_config = ConfigDict(extra="forbid")

    kind: Literal["search", "fetch"]
    results_path: str = Field(default="results", max_length=160, pattern=r"^[A-Za-z0-9_.-]*$")
    url_field: str = Field(default="url", min_length=1, max_length=80)
    title_field: str = Field(default="title", min_length=1, max_length=80)
    snippet_field: str = Field(default="snippet", min_length=1, max_length=80)
    content_field: str = Field(default="content", min_length=1, max_length=80)
    url_argument: str = Field(default="url", min_length=1, max_length=80)


class MCPServerManifest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal["1.0"] = "1.0"
    identity: str = Field(min_length=1, max_length=200)
    requested_tools: list[str] = Field(default_factory=list, max_length=100)
    permissions: list[MCPPermission] = Field(default_factory=list, max_length=20)
    requested_resources: list[str] = Field(default_factory=list, max_length=100)
    requested_prompts: list[str] = Field(default_factory=list, max_length=100)
    web_tools: dict[str, MCPWebToolContract] = Field(default_factory=dict, max_length=100)

    @model_validator(mode="after")
    def validate_web_tools(self):
        if not (self.requested_tools or self.requested_resources or self.requested_prompts):
            raise ValueError("MCP manifests must request at least one tool, resource, or prompt")
        if set(self.web_tools) - set(self.requested_tools):
            raise ValueError("web_tools must reference requested_tools")
        if self.web_tools and "network" not in self.permissions:
            raise ValueError("Web tools require explicit network permission")
        return self

    @field_validator("requested_tools")
    @classmethod
    def validate_tool_names(cls, value: list[str]) -> list[str]:
        normalized: list[str] = []
        for name in value:
            stripped = name.strip()
            if not stripped or len(stripped) > 128:
                raise ValueError("MCP tool names must contain 1 to 128 characters")
            if any(ord(character) <= 32 or ord(character) == 127 for character in stripped):
                raise ValueError("MCP tool names cannot contain whitespace or control characters")
            if stripped not in normalized:
                normalized.append(stripped)
        return normalized

    @field_validator("requested_resources", "requested_prompts")
    @classmethod
    def validate_content_identifiers(cls, value: list[str]) -> list[str]:
        if any(not item.strip() or len(item) > 2048 or any(ord(c) < 32 for c in item) for item in value):
            raise ValueError("MCP resource/prompt identifiers must be non-empty bounded strings without control characters")
        return list(dict.fromkeys(item.strip() for item in value))

    @field_validator("permissions")
    @classmethod
    def unique_permissions(cls, value: list[str]) -> list[str]:
        return list(dict.fromkeys(value))


MCPTransport = Literal["streamable_http", "stdio", "legacy_http_sse"]


class MCPParallelPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: Literal["auto", "serial", "readonly", "custom"] = "auto"
    allow: list[str] = Field(default_factory=list, max_length=100)
    deny: list[str] = Field(default_factory=list, max_length=100)

    @field_validator("allow", "deny")
    @classmethod
    def validate_names(cls, names):
        return MCPServerManifest.validate_tool_names(names)


class MCPConnectionFields(BaseModel):
    model_config = ConfigDict(extra="forbid")

    parallel_policy: MCPParallelPolicy | None = None
    headers: dict[str, SecretStr] | None = Field(default=None, max_length=64)
    auth_mode: Literal["none", "oauth2.1"] | None = None
    scope: str | None = Field(default=None, max_length=500)
    client_id: str | None = Field(default=None, max_length=200)
    command: list[str] | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("command")
    @classmethod
    def validate_command(cls, value):
        if value and any(not part.strip() or len(part) > 8000 or any(c in part for c in "\0\r\n") for part in value):
            raise ValueError("Invalid MCP launch command")
        return value


class MCPServerCreateRequest(MCPConnectionFields):
    server_key: str = Field(default_factory=lambda: f"mcp-{uuid4().hex}", min_length=1, max_length=80)
    display_name: str = Field(min_length=1, max_length=160)
    source: str = Field(default="manual", min_length=1, max_length=255)
    version: str = Field(default="1.0.0", min_length=1, max_length=80)
    transport: MCPTransport = "streamable_http"
    endpoint_url: str | None = Field(default=None, max_length=1000)
    bearer_token: SecretStr | None = None
    manifest: MCPServerManifest | None = None
    agent_auto_invoke: bool = False
    timeout_ms: int = Field(default=5_000, ge=100, le=30_000)
    max_input_bytes: int = Field(default=64 * 1024, ge=1_024, le=256 * 1024)
    max_result_bytes: int = Field(default=256 * 1024, ge=1_024, le=1024 * 1024)
    max_concurrency: int = Field(default=1, ge=1, le=2_147_483_647)

    @field_validator("server_key")
    @classmethod
    def validate_server_key(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("Server Key is required")
        if not all(
            character.isascii()
            and (character.islower() or character.isdigit() or character in "._-")
            for character in normalized
        ):
            raise ValueError(
                "Server Key must start with a lowercase letter or digit and contain only lowercase letters, digits, '.', '_' and '-'"
            )
        if not (normalized[0].islower() or normalized[0].isdigit()):
            raise ValueError("Server Key must start with a lowercase letter or digit")
        return normalized

    @model_validator(mode="after")
    def validate_transport_fields(self) -> "MCPServerCreateRequest":
        if not self.display_name.strip():
            raise ValueError("MCP name is required")
        if self.transport != "stdio" and not (self.endpoint_url or "").strip():
            raise ValueError("HTTP requires endpoint_url")
        if self.transport == "stdio" and self.manifest is None and not self.command:
            raise ValueError("stdio requires a launch command")
        if self.transport == "stdio" and self.endpoint_url is not None:
            raise ValueError("stdio does not accept an endpoint or command in the host process")
        if self.transport == "stdio" and self.bearer_token is not None:
            raise ValueError("stdio does not use an HTTP bearer token")
        return self


class MCPStdioLaunchSpecRequest(BaseModel):
    """Reviewed, immutable stdio launch envelope submitted for approval.

    The command is never executed by the FastAPI process; it is carried into the
    isolated Docker runner after an explicit approval action.
    """

    model_config = ConfigDict(extra="forbid")

    image_digest: str = Field(min_length=7, max_length=100)
    command: list[str] = Field(min_length=1, max_length=16)

    @field_validator("image_digest")
    @classmethod
    def validate_image_digest(cls, value: str) -> str:
        digest = value.strip()
        if digest.startswith("sha256:"):
            hex_part = digest.removeprefix("sha256:")
        elif "@sha256:" in digest:
            hex_part = digest.split("@sha256:", 1)[1]
        else:
            raise ValueError("runner image must be an immutable sha256 digest")
        if len(hex_part) != 64 or not all(
            character in "0123456789abcdef" for character in hex_part
        ):
            raise ValueError("runner image digest must be a 64-character lowercase hex value")
        return f"sha256:{hex_part}"

    @field_validator("command")
    @classmethod
    def validate_command(cls, value: list[str]) -> list[str]:
        if not value:
            raise ValueError("launch command must not be empty")
        if len(value) > 16:
            raise ValueError("launch command exceeds the 16-argument bound")
        for part in value:
            if not part.strip() or "\x00" in part or "\n" in part:
                raise ValueError("launch command contains an invalid argument")
        executable = value[0].strip().split("/")[-1]
        if executable.casefold() not in {"python", "python3", "node", "nodejs"}:
            raise ValueError("launch command executable must be one of python, python3, node, nodejs")
        return value


class MCPStdioLaunchSpecView(BaseModel):
    server_id: str
    workspace_id: str
    image_digest: str | None
    command: list[str]
    launch_spec_hash: str | None
    launch_status: str
    launch_approved_by: str | None
    launch_approved_at: datetime | None


class MCPNativeLaunchSpecRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')

    command: list[str] = Field(min_length=1, max_length=64)
    cwd: str = Field(min_length=1, max_length=2000)
    environment: dict[str, SecretStr] | None = Field(default=None, max_length=32)


class MCPNativeLaunchMetadata(BaseModel):
    runtime_mode: Literal['windows_native', 'macos_native'] = 'windows_native'
    cwd: str
    environment_names: list[str]
    configuration_error: str | None = None


class MCPServerUpdateRequest(MCPConnectionFields):
    transport: MCPTransport | None = None
    display_name: str | None = Field(default=None, min_length=1, max_length=160)
    source: str | None = Field(default=None, min_length=1, max_length=255)
    version: str | None = Field(default=None, min_length=1, max_length=80)
    endpoint_url: str | None = Field(default=None, max_length=1000)
    bearer_token: SecretStr | None = None
    clear_bearer_token: bool = False
    merge_headers: bool = False
    manifest: MCPServerManifest | None = None
    agent_auto_invoke: bool | None = None
    timeout_ms: int | None = Field(default=None, ge=100, le=30_000)
    max_input_bytes: int | None = Field(default=None, ge=1_024, le=256 * 1024)
    max_result_bytes: int | None = Field(default=None, ge=1_024, le=1024 * 1024)
    max_concurrency: int | None = Field(default=None, ge=1, le=2_147_483_647)

    @model_validator(mode="after")
    def validate_secret_change(self) -> "MCPServerUpdateRequest":
        if self.bearer_token is not None and self.clear_bearer_token:
            raise ValueError("bearer_token and clear_bearer_token are mutually exclusive")
        return self


class MCPServerView(ORMModel):
    id: str
    workspace_id: str
    server_key: str
    display_name: str
    source: str
    version: str
    transport: str
    endpoint_url: str | None
    auth_configured: bool = False
    auth_masked: str | None = None
    header_names: list[str] = Field(default_factory=list)
    auth_mode: Literal["none", "oauth2.1"] = "none"
    scope: str | None = None
    client_id: str | None = None
    oauth_pending: bool = False
    manifest_json: dict[str, Any]
    manifest_hash: str
    requested_tools: list[str]
    discovered_tools: list[str] = Field(default_factory=list)
    required_permissions: list[str]
    status: str
    enabled: bool
    agent_auto_invoke: bool
    timeout_ms: int
    max_input_bytes: int
    max_result_bytes: int
    max_concurrency: int
    parallel_policy: MCPParallelPolicy = Field(default_factory=MCPParallelPolicy)
    current_snapshot_id: str | None
    authorization_generation: int
    last_error: str | None
    last_checked_at: datetime | None
    runner_image_digest: str | None = None
    native_launch: MCPNativeLaunchMetadata | None = None
    launch_command: list[str] = Field(default_factory=list)
    launch_spec_hash: str | None = None
    launch_status: str = "unapproved"
    launch_approved_by: str | None = None
    launch_approved_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class MCPCapabilitySnapshotView(ORMModel):
    id: str
    workspace_id: str
    server_id: str
    sequence: int
    protocol_version: str
    server_identity: dict[str, Any]
    capabilities: dict[str, Any]
    tools: list[dict[str, Any]]
    resources: list[dict[str, Any]]
    prompts: list[dict[str, Any]]
    required_permissions: list[str]
    snapshot_hash: str
    changed: bool
    reauthorization_required: bool
    created_at: datetime


class MCPRefreshResponse(BaseModel):
    server: MCPServerView
    snapshot: MCPCapabilitySnapshotView


class MCPOAuthBeginRequest(BaseModel):
    """Start an authorization-code flow and return a PKCE authorization URL.

    The backend stores the generated ``state`` and encrypted code verifier on
    the server credential; the caller only receives the URL and ``state`` so
    the later exchange can bind them server-side.
    """

    model_config = ConfigDict(extra="forbid")

    auth_endpoint: str = Field(min_length=8, max_length=1000)
    redirect_uri: str = Field(min_length=1, max_length=1000)
    scope: str = Field(min_length=1, max_length=500)
    client_id: str = Field(min_length=1, max_length=200)


class MCPOAuthBeginView(BaseModel):
    server_id: str
    authorization_url: str
    state: str
    scope: str
    redirect_uri: str
    code_challenge_method: str = "S256"


class MCPOAuthExchangeRequest(BaseModel):
    """Complete an authorization-code exchange (P2-B).

    ``code`` and ``state`` arrive from the issuer redirect; the PKCE code
    verifier and requested scope were bound at authorization-request time.
    """

    model_config = ConfigDict(extra="forbid")

    code: str = Field(min_length=1, max_length=4000)
    state: str = Field(min_length=1, max_length=200)
    token_endpoint: str = Field(min_length=8, max_length=1000)
    client_id: str | None = Field(default=None, max_length=200)
    client_secret: SecretStr | None = None


class MCPOAuthRefreshRequest(BaseModel):
    """Refresh a persisted OAuth access token under the single-flight lock."""

    model_config = ConfigDict(extra="forbid")

    token_endpoint: str = Field(min_length=8, max_length=1000)
    requested_scope: str | None = Field(default=None, max_length=500)
    force: bool = False


class MCPOAuthCredentialView(BaseModel):
    """Redacted projection of an OAuth credential; never contains plaintext."""

    id: str
    server_id: str
    auth_kind: str
    secret_masked: str
    secret_fingerprint: str
    token_type: str | None = None
    scope: str | None = None
    issuer: str | None = None
    client_id: str | None = None
    expires_at: datetime | None = None
    has_refresh_token: bool = False
    status: str = "active"
    revoked_at: datetime | None = None


class MCPOAuthClientRegisterRequest(BaseModel):
    """Dynamic OAuth client registration for an explicitly trusted issuer."""

    model_config = ConfigDict(extra="forbid")

    issuer: str = Field(min_length=3, max_length=500)
    registration_endpoint: str = Field(min_length=8, max_length=1000)
    client_name: str = Field(min_length=1, max_length=200)
    redirect_uris: list[str] = Field(min_length=1, max_length=20)
    grant_types: list[str] | None = Field(default=None, max_length=10)


class MCPOAuthClientRegistrationView(BaseModel):
    id: str
    issuer: str
    client_id: str
    token_endpoint_auth_method: str = "client_secret_post"
    has_client_secret: bool = False


class PermissionDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    decision: Literal["allow_once", "always", "deny"]
    permissions: list[str] = Field(default_factory=list, max_length=520)
    reason: str = Field(default="", max_length=1000)


class PermissionGrantView(ORMModel):
    id: str
    workspace_id: str
    subject_type: str
    subject_id: str
    decision: str
    status: str
    permissions: list[str]
    authorization_hash: str
    decided_by: str
    reason: str
    consumed_at: datetime | None
    revoked_at: datetime | None
    created_at: datetime


class SkillDeleteRequestView(ORMModel):
    id: str
    workspace_id: str
    skill_id: str
    skill_key: str
    skill_name: str
    requested_by: str
    required_user_id: str
    status: str
    expires_at: datetime
    confirmed_at: datetime | None
    created_at: datetime


class SkillDeleteConfirmRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    confirmation_text: str = Field(min_length=1, max_length=160)
    current_password: SecretStr


class MCPInvokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tool_name: str = Field(min_length=1, max_length=128)
    arguments: dict[str, Any] = Field(default_factory=dict)


class SkillStep(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tool: BuiltinSkillTool
    arguments: dict[str, Any] = Field(default_factory=dict)


class SkillManifest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal["1.0"] = "1.0"
    kind: Literal["declarative_review", "declarative_workflow"]
    instructions_markdown: str = Field(min_length=1, max_length=20_000)
    required_tools: list[BuiltinSkillTool] = Field(min_length=1, max_length=10)
    permissions: list[BuiltinSkillPermission] = Field(min_length=1, max_length=12)
    allowed_components: list[str] = Field(default_factory=list, max_length=20)
    input_schema: dict[str, Any] = Field(
        default_factory=lambda: {
            "type": "object",
            "additionalProperties": False,
        }
    )
    steps: list[SkillStep] = Field(min_length=1, max_length=10)

    @model_validator(mode="after")
    def validate_declared_tools(self) -> "SkillManifest":
        step_tools = list(dict.fromkeys(step.tool for step in self.steps))
        declared = list(dict.fromkeys(self.required_tools))
        if step_tools != declared:
            raise ValueError("required_tools must exactly match tools used by declarative steps")
        return self


class SkillCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    skill_key: str = Field(pattern=r"^[a-z0-9][a-z0-9._-]{1,79}$")
    name: str = Field(min_length=1, max_length=160)
    source: str = Field(min_length=1, max_length=255)
    version: str = Field(min_length=1, max_length=80)
    generated_by: Literal["user_import", "agent", "builtin"] = "user_import"
    auto_enable_requested: bool = False
    manifest: SkillManifest


class SkillUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=160)
    source: str = Field(min_length=1, max_length=255)
    version: str = Field(min_length=1, max_length=80)
    manifest: SkillManifest


class SkillView(ORMModel):
    id: str
    workspace_id: str
    skill_key: str
    name: str
    source: str
    version: str
    generated_by: str
    kind: str = "declarative_review"
    package_format: str = "declarative_json"
    content_hash: str = ""
    origin_type: str = "user_import"
    origin_ref: str = ""
    origin_hash: str = ""
    has_scripts: bool = False
    locale_source: str = ""
    is_official: bool = False
    manifest_json: dict[str, Any]
    manifest_hash: str
    instructions_markdown: str
    required_tools: list[str]
    required_permissions: list[str]
    allowed_components: list[str]
    validation_report: dict[str, Any]
    status: str
    enabled: bool
    authorization_generation: int
    created_at: datetime
    updated_at: datetime


class SkillPackageCreateRequest(BaseModel):
    """Create an empty agent_skill_package (SKILL.md template)."""

    model_config = ConfigDict(extra="forbid")

    skill_key: str = Field(pattern=r"^[a-z0-9][a-z0-9._-]{1,79}$")
    name: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=2000)
    source: str = Field(default="user_created", min_length=1, max_length=255)
    version: str = Field(default="1.0.0", min_length=1, max_length=80)
    with_sample_script: bool = False


class SkillFileEntryView(BaseModel):
    relative_path: str
    size_bytes: int
    mime_type: str
    is_directory: bool
    blob_sha256: str = ""
    updated_at: datetime | None = None


class SkillFileTreeView(BaseModel):
    skill_id: str
    content_hash: str
    has_scripts: bool
    files: list[SkillFileEntryView]


class SkillFileContentView(BaseModel):
    relative_path: str
    content: str
    encoding: Literal["utf-8"] = "utf-8"
    size_bytes: int
    mime_type: str
    blob_sha256: str
    content_hash: str


class SkillFileWriteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    content: str = Field(max_length=2_000_000)
    expected_content_hash: str | None = Field(default=None, max_length=64)


class SkillFileWriteResponse(BaseModel):
    skill: SkillView
    file: SkillFileContentView
    reauthorization_required: bool


class SkillMkdirRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    relative_path: str = Field(min_length=1, max_length=500)


class SkillValidateResponse(BaseModel):
    skill_id: str
    ok: bool
    content_hash: str
    has_scripts: bool
    issues: list[str]
    frontmatter: dict[str, Any] = Field(default_factory=dict)


class SkillSandboxRunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    script_path: str = Field(min_length=1, max_length=500)
    chat_session_id: str | None = Field(default=None, max_length=36)
    argv_extra: list[str] = Field(default_factory=list, max_length=16)
    cwd_mode: Literal["package", "workspace"] = "package"
    timeout_seconds: int | None = Field(default=None, ge=1, le=600)
    yield_time_ms: int | None = Field(default=None, ge=0, le=10000)


class SkillSandboxRunResponse(BaseModel):
    status: str
    available: bool
    runtime_mode: Literal['sandbox', 'windows_native', 'macos_native'] = 'sandbox'
    skill_id: str
    script_path: str
    content_hash: str
    chat_session_id: str | None = None
    sandbox_session_id: str | None = None
    command_id: str | None = None
    argv_redacted: list[str] = Field(default_factory=list)
    exit_code: int | None = None
    timed_out: bool = False
    truncated: bool = False
    latency_ms: int = 0
    stdout_summary: str = ""
    stderr_summary: str = ""
    error_code: str | None = None
    error_message: str | None = None
    invocation_id: str | None = None
    package_root: str | None = None
    job_id: str | None = None
    cwd_mode: Literal["package", "workspace"] = "package"


class SkillMarketCardView(BaseModel):
    market_id: str
    slug: str
    name: str
    source: str
    description: str
    install_url: str
    homepage_url: str
    installs: int
    source_type: str
    origin_hash: str
    fetch_status: str
    fetch_error: str | None = None
    fetched_at: datetime | None = None
    rank: int
    file_count: int = 0
    has_scripts: bool = False
    official: bool = False
    version: str = ""
    installable: bool = False


class SkillMarketListResponse(BaseModel):
    source: str
    refreshed_at: datetime | None = None
    cards: list[SkillMarketCardView]
    page: int = 1
    page_size: int = 12
    total: int = 0
    total_pages: int = 0
    query: str = ""
    next_cursor: str | None = None


class SkillMarketFileView(BaseModel):
    path: str
    size_bytes: int | None = None
    sha256: str = ""
    content_type: str = ""


class SkillMarketDetailResponse(BaseModel):
    market_id: str
    name: str
    owner: str
    version: str
    description: str = ""
    homepage_url: str
    skill_md: str = ""
    instructions_markdown: str = ""
    instructions_error: str | None = None
    files: list[SkillMarketFileView] = Field(default_factory=list)
    files_error: str | None = None
    changelog: str = ""
    installable: bool = False


class SkillMarketTranslateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    market_id: str = Field(min_length=1, max_length=200)
    version: str = Field(min_length=1, max_length=80)
    target_locale: str = Field(default="zh-CN", pattern=r"^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]{1,8})*$", max_length=32)
    provider_id: str | None = Field(default=None, min_length=1, max_length=64)
    model_id: str | None = Field(default=None, min_length=1, max_length=160)


class SkillMarketTranslateResponse(BaseModel):
    market_id: str
    version: str
    target_locale: str
    translator_model_id: str
    cached: bool
    description: str
    instructions_markdown: str
    changelog: str


class SkillMarketInstallRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    market_id: str = Field(min_length=1, max_length=200)
    version: str | None = Field(default=None, min_length=1, max_length=80)
    skill_key: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9._-]{1,79}$")


class SkillManualImportFile(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=500)
    contents: str = Field(default="", max_length=2_000_000)


class SkillManualImportRequest(BaseModel):
    """Import a skill package from user-edited files (SKILL.md required)."""

    model_config = ConfigDict(extra="forbid")

    skill_key: str = Field(pattern=r"^[a-z0-9][a-z0-9._-]{1,79}$")
    name: str | None = Field(default=None, min_length=1, max_length=160)
    source: str = Field(default="manual_import", min_length=1, max_length=255)
    version: str = Field(default="1.0.0", min_length=1, max_length=80)
    files: list[SkillManualImportFile] = Field(min_length=1, max_length=200)


class SkillArchiveImportRequest(BaseModel):
    """Import a skill package from an uploaded zip archive (base64-encoded).

    SKILL.md must be UTF-8. Bundled resources retain their original bytes.
    """

    model_config = ConfigDict(extra="forbid")

    # ~20 MB of zip data after base64 expansion (4/3 ratio).
    archive_base64: str = Field(min_length=8, max_length=28_000_000)
    filename: str = Field(default="", max_length=255)
    skill_key: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9._-]{1,79}$")
    name: str | None = Field(default=None, min_length=1, max_length=160)


class SkillNpxImportRequest(BaseModel):
    """Install skills by parsing an ``npx skills add …`` command server-side.

    LearnGraph never runs npx or any host shell; the command is parsed and the
    referenced skills are installed through the commit-pinned GitHub importer.
    """

    model_config = ConfigDict(extra="forbid")

    command: str = Field(min_length=3, max_length=1000)
    skill_key: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9._-]{1,79}$")


class SkillNpxSkippedItem(BaseModel):
    target: str
    reason: str


class SkillNpxImportResponse(BaseModel):
    reference: str
    owner: str
    repo: str
    commit: str
    requested_skills: list[str] = Field(default_factory=list)
    installed: list[SkillView] = Field(default_factory=list)
    skipped: list[SkillNpxSkippedItem] = Field(default_factory=list)


class SkillLocalProbePolicyView(BaseModel):
    enabled: bool
    allowed_roots: list[str]
    same_host_available: bool
    unavailable_reason: str | None = None
    last_scanned_at: datetime | None = None
    last_scan_summary: dict[str, Any] = Field(default_factory=dict)
    candidate_roots: list[dict[str, Any]] = Field(default_factory=list)


class SkillLocalProbePolicyUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool
    allowed_roots: list[str] = Field(default_factory=list, max_length=20)


class SkillLocalProbeItem(BaseModel):
    root_label: str
    root_path: str
    skill_key: str
    name: str
    description: str
    relative_dir: str
    has_scripts: bool
    skill_md_present: bool


class SkillLocalProbeScanResponse(BaseModel):
    available: bool
    unavailable_reason: str | None = None
    scanned_roots: list[str] = Field(default_factory=list)
    items: list[SkillLocalProbeItem] = Field(default_factory=list)


class SkillLocalImportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    root_path: str = Field(min_length=1, max_length=1000)
    relative_dir: str = Field(min_length=1, max_length=500)
    skill_key: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9._-]{1,79}$")


class SkillTranslateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_locale: str = Field(min_length=2, max_length=32)
    source_path: str = Field(default="SKILL.md", min_length=1, max_length=500)
    force: bool = False


class SkillTranslateResponse(BaseModel):
    skill_id: str
    source_path: str
    content_hash: str
    target_locale: str
    translator_model_id: str
    cached: bool
    translated_text: str
    usage_event_id: str | None = None


class SkillInvokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    input: dict[str, Any] = Field(default_factory=dict)


class ExtensionRevokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: str = Field(min_length=1, max_length=1000)


class ExtensionInvocationView(ORMModel):
    id: str
    workspace_id: str
    target_type: str
    target_id: str
    skill_id: str | None
    tool_name: str
    status: str
    grant_id: str | None
    authorization_hash: str
    input_json: dict[str, Any]
    input_size_bytes: int
    input_hash: str
    result_json: dict[str, Any]
    result_size_bytes: int
    result_hash: str
    timeout_ms: int
    error_code: str | None
    error_message: str | None
    started_at: datetime | None
    finished_at: datetime | None
    created_at: datetime
    updated_at: datetime


class TransportCapabilityView(BaseModel):
    transport: MCPTransport
    available: bool
    protocol_version: str | None
    supported_protocol_versions: list[str] = Field(default_factory=list)
    supports_real_execution: bool
    supports_encrypted_bearer_reference: bool
    reason: str


class BuiltinToolView(BaseModel):
    """A first-party, declarative tool that a Skill or Agent may invoke."""

    tool: str
    function_name: str
    description: str
    description_zh: str | None = None
    parameters: dict[str, Any]
    permissions: list[str]


class ExternalCatalogSourceView(BaseModel):
    """One configured external skill/MCP discovery catalog."""

    id: str
    label: str
    kind: Literal["skill", "mcp"]
    enabled: bool
    base_url: str
    auth_required: bool = False
    notes: str = ""


class ExternalSkillSearchItem(BaseModel):
    catalog: str
    external_id: str
    name: str
    description: str = ""
    version: str = ""
    owner: str = ""
    homepage_url: str = ""
    install_hint: str = ""
    trust: dict[str, Any] = Field(default_factory=dict)


class ExternalSkillSearchResponse(BaseModel):
    catalog: str
    query: str
    items: list[ExternalSkillSearchItem] = Field(default_factory=list)


class McpRegistrySearchItem(BaseModel):
    name: str
    title: str = ""
    description: str = ""
    version: str = ""
    status: str = ""
    repository_url: str = ""
    website_url: str = ""
    endpoint_url: str | None = None
    transport: str | None = None
    packages: list[str] = Field(default_factory=list)
    # Required environment variables declared by the server's install packages.
    env_hints: list[str] = Field(default_factory=list)
    # True only when the entry exposes a Streamable HTTP remote we can register.
    supported: bool = False
    unsupported_reason: str = ""
    catalog: str = "official"
    catalog_url: str = ""


class McpRegistrySearchResponse(BaseModel):
    registry_url: str
    query: str
    items: list[McpRegistrySearchItem] = Field(default_factory=list)
    next_cursor: str | None = None


class McpRegistryDetailResponse(BaseModel):
    item: McpRegistrySearchItem
    registry_url: str
    remotes: list[dict[str, Any]] = Field(default_factory=list)
    package_details: list[dict[str, Any]] = Field(default_factory=list)
    tools: list[dict[str, Any]] = Field(default_factory=list)
    configuration: list[dict[str, Any]] = Field(default_factory=list)
    published_at: str = ""
    updated_at: str = ""
    raw: dict[str, Any] = Field(default_factory=dict)
    translation_source_hash: str = ""


class McpMarketTranslateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=200)
    catalog: Literal["official", "smithery"] = "official"
    version: str = Field(default="latest", min_length=1, max_length=100)
    target_locale: str = Field(default="zh-CN", pattern=r"^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]{1,8})*$", max_length=32)
    provider_id: str | None = Field(default=None, min_length=1, max_length=64)
    model_id: str | None = Field(default=None, min_length=1, max_length=160)
    source_hash: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")


class McpMarketTranslateResponse(BaseModel):
    name: str
    catalog: str
    version: str
    source_hash: str
    target_locale: str
    translator_model_id: str
    cached: bool
    description: str
    configuration_descriptions: list[str]
    tool_descriptions: list[str]


class SkillGitHubPreviewRequest(BaseModel):
    """Resolve a GitHub reference and list installable Agent Skill directories."""

    model_config = ConfigDict(extra="forbid")

    reference: str = Field(min_length=3, max_length=500)


class SkillGitHubCandidate(BaseModel):
    path: str
    name: str = ""
    description: str = ""
    license: str = ""
    allowed_tools: str = ""
    file_count: int = 0
    total_size_bytes: int = 0
    has_scripts: bool = False
    skipped_file_count: int = 0
    # Permission preview shown before install/authorization.
    required_permissions: list[str] = Field(default_factory=list)
    # Quick static scan over SKILL.md (full-package scan runs at install).
    scan_risk: str = ""
    scan_finding_count: int = 0


class SkillGitHubPreviewResponse(BaseModel):
    owner: str
    repo: str
    ref: str
    commit: str
    tree_truncated: bool = False
    candidates: list[SkillGitHubCandidate] = Field(default_factory=list)


class SkillGitHubInstallRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reference: str = Field(min_length=3, max_length=500)
    path: str | None = Field(default=None, max_length=500)
    # Pin to the exact commit shown in preview; re-resolved when omitted.
    commit: str | None = Field(default=None, min_length=7, max_length=64)
    skill_key: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9._-]{1,79}$")


class SkillUpdateCheckResponse(BaseModel):
    skill_id: str
    supported: bool
    current_commit: str = ""
    latest_commit: str = ""
    update_available: bool = False
    checked_ref: str = ""
    message: str = ""


class SkillSecurityFindingView(BaseModel):
    severity: str
    category: str
    path: str
    pattern: str = ""
    explanation: str = ""
    excerpt: str = ""


class SkillSecurityScanResponse(BaseModel):
    skill_id: str
    risk_level: str
    finding_count: int
    counts: dict[str, int] = Field(default_factory=dict)
    findings: list[SkillSecurityFindingView] = Field(default_factory=list)
    scanned_files: int = 0
    content_hash: str = ""


class SkillSemanticReviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    force: bool = False


class SkillSemanticReviewResponse(BaseModel):
    skill_id: str
    cached: bool
    content_hash: str
    verdict: str
    risk_score: int = 0
    reasons: list[str] = Field(default_factory=list)
    summary: str = ""
    model_id: str = ""
