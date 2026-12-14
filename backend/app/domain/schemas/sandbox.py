from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.domain.schemas.common import ORMModel
from app.domain.schemas.management import MoneyInput


AgentRoleKey = Literal["research", "reason", "tool", "generic"]
ThinkingMode = Literal["off", "low", "medium", "high", "xhigh", "max"]
NetworkCapabilityKey = Literal["OFFLINE", "FETCH", "BROWSER", "RESTRICTED_EGRESS"]
AgentTaskStatus = Literal[
    "succeeded",
    "partial",
    "failed",
    "timed_out",
    "cancelled",
    "stale",
    "interrupted",
]


class AgentTaskSource(BaseModel):
    """One source actually returned by an authorized Search/Fetch tool."""

    title: str = ""
    url: str = Field(min_length=1, max_length=2_000)
    snippet: str = ""
    provider_id: str | None = None

    @model_validator(mode="after")
    def validate_web_url(self) -> "AgentTaskSource":
        parsed = urlparse(self.url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("AgentTaskSource.url must be an absolute http(s) URL")
        return self


class AgentTaskArtifact(BaseModel):
    """A machine-verifiable artifact handoff (never a model claim alone)."""

    path: str = Field(min_length=1, max_length=1_000)
    change: str = ""
    sha256: str | None = None
    file_id: str | None = None
    mime_type: str | None = None
    size_bytes: int | None = None
    exists: bool = False


class AgentTaskResult(BaseModel):
    """Typed result returned by the durable sub-agent executor.

    The executor builds this from machine-observed tool outcomes and the
    final model answer.  Tool traces and private reasoning are not exposed as
    user-facing content.
    """

    task_id: str
    task_type: AgentRoleKey
    status: AgentTaskStatus
    short_answer: str = ""
    findings: list[str] = Field(default_factory=list)
    evidence: list[dict[str, Any]] = Field(default_factory=list)
    sources: list[AgentTaskSource] = Field(default_factory=list)
    artifacts: list[AgentTaskArtifact] = Field(default_factory=list)
    limitations: list[str] = Field(default_factory=list)
    unresolved_questions: list[str] = Field(default_factory=list)
    completed_at: datetime
    requirement_version: int = Field(ge=1)
    thinking_mode_requested: ThinkingMode | None = None
    thinking_mode_effective: ThinkingMode | None = None
    reasoning_effort_effective: Any = None
    error: dict[str, str] | None = None


class SandboxProfileView(BaseModel):
    backend_id: str
    runtime_kind: str = "python-node"
    platform: str
    available: bool
    capabilities: list[str]
    reason: str | None = None
    image_pinned: bool


class SandboxBootstrapStatusView(BaseModel):
    docker_installed: bool
    docker_reachable: bool
    docker_detail: str | None = None
    sandbox_enabled: bool
    image_ready: bool
    image_digest: str | None = None
    browser_image_ready: bool = False
    browser_image_digest: str | None = None
    image_source: str | None = None
    # Whether the deployment configured a prebuilt image
    # (LEARNGRAPH_SANDBOX_PREBUILT_IMAGE or the settings page source config),
    # enabling pull-only bootstrap.
    prebuilt_image_configured: bool = False
    prebuilt_image_ref: str | None = None
    # Effective image source strategy: auto | prebuilt | build.
    bootstrap_mode: str = "auto"
    phase: str
    progress_percent: float
    message: str
    detail: str | None = None
    can_initialize: bool
    # Whether ordinary workspace members may trigger the bootstrap; defaults
    # to True and can be restricted by administrators via the policy endpoint.
    member_bootstrap_allowed: bool = True
    bootstrap_policy: dict[str, Any] | None = None
    active_job: dict[str, Any] | None = None
    last_failed_job: dict[str, Any] | None = None
    remediation_steps: list[str] = Field(default_factory=list)


class SandboxAgentReadinessView(BaseModel):
    available: bool
    code: str | None = None
    message: str
    authorized: bool
    sandbox_enabled: bool
    agent_enabled: bool
    backend_id: str
    platform: str
    capabilities: list[str] = Field(default_factory=list)
    remediation_steps: list[str] = Field(default_factory=list)


class SandboxBootstrapJobView(BaseModel):
    job_id: str
    phase: str
    progress_percent: float
    message: str
    detail: str | None = None
    status: str
    # Bootstrap source requested by the actor: auto | prebuilt | build.
    mode: str = "auto"
    image_digest: str | None = None
    browser_image_digest: str | None = None
    error_code: str | None = None
    error_message: str | None = None
    log_tail: list[str] = Field(default_factory=list)
    log_seq: int = 0
    started_at: float
    finished_at: float | None = None


class SandboxBootstrapStartResponse(BaseModel):
    accepted: bool
    joined_existing: bool = False
    error_code: str | None = None
    error_message: str | None = None
    job: SandboxBootstrapJobView | None = None
    status: SandboxBootstrapStatusView


class SandboxBootstrapStartRequest(BaseModel):
    """Bootstrap source selection.

    - auto: pull the prebuilt image when configured, otherwise build locally.
    - prebuilt: require the deployment-configured prebuilt image.
    - build: force a local Docker build even when a prebuilt image is set.
    """

    mode: Literal["auto", "prebuilt", "build"] = "auto"


class SandboxBootstrapPolicyView(BaseModel):
    member_allowed: bool
    persisted: bool = False
    updated_at: str | None = None
    updated_by: str | None = None


class SandboxBootstrapPolicyUpdateRequest(BaseModel):
    member_allowed: bool


class SandboxBootstrapSourceView(BaseModel):
    """Page-configurable deployment image source (auto | prebuilt | build)."""

    mode: Literal["auto", "prebuilt", "build"] = "auto"
    effective_mode: Literal["auto", "prebuilt", "build"] = "auto"
    prebuilt_image: str | None = None
    env_prebuilt_image: str | None = None
    persisted: bool = False
    updated_at: str | None = None
    updated_by: str | None = None


class SandboxBootstrapSourceUpdateRequest(BaseModel):
    mode: Literal["auto", "prebuilt", "build"]
    prebuilt_image: str | None = Field(default=None, max_length=300)


class SandboxTaskCreateRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    file_id: str = Field(min_length=1, max_length=36)
    task_type: Literal["file_inspect", "extract_inert_text"]
    output_format: Literal["metadata_json", "text_bundle"] = "metadata_json"
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxTaskView(ORMModel):
    id: str
    workspace_id: str
    sandbox_session_id: str
    chat_session_id: str
    file_id: str
    task_type: str
    output_format: str
    status: str
    artifact_json: dict[str, Any]
    error_class: str | None
    error_message: str | None
    created_at: datetime
    updated_at: datetime


class SandboxSessionView(ORMModel):
    id: str
    workspace_id: str
    owner_user_id: str
    chat_session_id: str
    backend_id: str
    manifest_hash: str
    policy_revision: str
    runtime_kind: str
    lifecycle_state: str
    status: str
    resource_limits: dict[str, Any]
    network_policy: dict[str, Any]
    last_used_at: datetime
    expires_at: datetime
    runtime_started_at: datetime | None
    runtime_last_used_at: datetime | None
    workspace_expires_at: datetime
    absolute_expires_at: datetime
    cleanup_status: str
    cleanup_error_class: str | None
    created_at: datetime


class SandboxExecutionView(ORMModel):
    id: str
    sandbox_session_id: str
    task_id: str
    attempt_no: int
    argv_redacted: list[str]
    cwd_relative: str
    status: str
    exit_code: int | None
    error_class: str | None
    timed_out: bool
    latency_ms: int
    resource_usage: dict[str, Any]
    stdout_summary: str
    stderr_summary: str
    truncated: bool
    created_at: datetime


class SandboxAgentSessionCreateRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)
    runtime: Literal["python-node", "python-node-browser"] = "python-node"


class SandboxAgentCommandRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    # The command is deliberately an argv array.  The service applies the
    # policy and never invokes a shell or evaluates a command string.
    argv: list[str] | None = Field(default=None, min_length=1, max_length=32)
    command: str | None = Field(default=None, min_length=1, max_length=16_384)
    timeout_seconds: int | None = Field(default=None, ge=1, le=600)
    yield_time_ms: int | None = Field(default=None, ge=0, le=10000)
    max_output_tokens: int = Field(default=4000, ge=256, le=16000)
    cwd: str = Field(default=".", min_length=1, max_length=255)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)
    runtime: Literal["python-node", "python-node-browser"] = "python-node"

    @model_validator(mode="after")
    def resolve_command(self) -> "SandboxAgentCommandRequest":
        if (self.argv is None) == (self.command is None):
            raise ValueError("Provide exactly one of command or argv")
        if self.command is not None:
            self.argv = ["bash", "-lc", self.command]
            self.command = None  # Persist one canonical argv in queued jobs.
        return self


class SandboxAgentFileWriteRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=255)
    content: str = Field(min_length=0, max_length=1_048_576)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentFileAppendRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=255)
    content: str = Field(min_length=1, max_length=1_048_576)
    expected_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentFileEditRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=255)
    old_string: str = Field(min_length=1, max_length=1_048_576)
    new_string: str = Field(max_length=1_048_576)
    expected_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    # When true, replace every occurrence instead of requiring a single match
    # (safety cap of 100 replacements; bulk rewrites belong in sandbox_exec).
    replace_all: bool = False
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentEnvironmentRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentImagePublishRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=255)
    title: str | None = Field(default=None, max_length=255)
    alt: str | None = Field(default=None, max_length=500)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentFileSlice(BaseModel):
    path: str = Field(min_length=1, max_length=255)
    start_line: int | None = Field(default=None, ge=1)
    end_line: int | None = Field(default=None, ge=1)
    cursor: str | None = Field(default=None, min_length=1, max_length=2048)
    max_chars: int | None = Field(default=None, ge=1, le=1048576)

    @model_validator(mode="after")
    def validate_range(self):
        if self.end_line is not None and self.end_line < (self.start_line or 1):
            raise ValueError("end_line must be greater than or equal to start_line")
        return self


class SandboxAgentFileReadRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str | None = Field(default=None, min_length=1, max_length=255)
    # Single and batch reads are mutually exclusive. Batch paths keep their
    # input order; duplicates are rejected rather than silently re-read.
    paths: list[str] | None = Field(default=None, min_length=1, max_length=16)
    items: list[SandboxAgentFileSlice] | None = Field(default=None, min_length=1, max_length=16)
    max_total_chars: int = Field(default=16000, ge=256, le=64000)
    start_line: int | None = Field(default=None, ge=1)
    end_line: int | None = Field(default=None, ge=1)
    max_chars: int | None = Field(default=16384, ge=1, le=1_048_576)
    cursor: str | None = Field(default=None, min_length=1, max_length=2048)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)

    @model_validator(mode="after")
    def validate_read_selection(self) -> "SandboxAgentFileReadRequest":
        if sum(value is not None for value in (self.path, self.paths, self.items)) != 1:
            raise ValueError("Provide exactly one of path, paths or items")
        if self.cursor is not None and (self.paths is not None or self.items is not None):
            raise ValueError("Continue each file separately using path and its next_cursor")
        if self.items is not None:
            return self
        selected = self.paths if self.paths is not None else [self.path]
        if any(not isinstance(path, str) or not path.strip() or len(path) > 255 for path in selected):
            raise ValueError("Each path must be a non-empty string of at most 255 characters")
        if len(set(selected)) != len(selected):
            raise ValueError("Duplicate paths are not allowed")
        if self.end_line is not None and self.end_line < (self.start_line or 1):
            raise ValueError("end_line must be greater than or equal to start_line")
        return self


class SandboxAgentFileGrepRequest(BaseModel):
    """Host-side content search over the durable session workspace."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    pattern: str = Field(min_length=1, max_length=500)
    # Optional glob filter over workspace paths, e.g. "work/**/*.py" or
    # "work/main.py". Omit to search every durable workspace file.
    path: str | None = Field(default=None, max_length=255)
    case_sensitive: bool = False
    context_lines: int = Field(default=0, ge=0, le=5)
    max_matches: int = Field(default=50, ge=1, le=500)
    # When true, each matching file also returns a ``content`` snippet (all
    # hit lines, capped by content_max_chars) so the agent can judge a hit
    # without a follow-up sandbox_read_file round trip.
    include_content: bool = False
    content_max_chars: int | None = Field(default=None, ge=1, le=200_000)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentFileDeleteRequest(BaseModel):
    """Delete ONE file under the session work/ tree (single-use authorization)."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=255)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentFileListRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    # Optional glob filter over workspace paths (e.g. "work/**/*.py").
    pattern: str | None = Field(default=None, max_length=255)
    max_results: int | None = Field(default=None, ge=1, le=1000)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentVideoInfoRequest(BaseModel):
    """Read safe metadata for a video registered as a session input."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=255)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentTranscribeRequest(BaseModel):
    """Host-side bridge: transcribe a workspace audio file with the user's ASR
    Provider.  Credentials and network access stay on the host; the sandbox
    remains offline."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=255)
    output_path: str | None = Field(default=None, min_length=1, max_length=255)
    language: str | None = Field(default=None, min_length=2, max_length=16)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentWorkspaceFileView(BaseModel):
    path: str
    size_bytes: int
    role: str | None = None
    source: str | None = None
    mtime: str | None = None


class SandboxAgentFileView(BaseModel):
    sandbox_session_id: str
    path: str
    size_bytes: int
    sha256: str | None = None
    content: str | None = None
    files: list[SandboxAgentWorkspaceFileView] = Field(default_factory=list)
    # read_file line-range view metadata.
    total_lines: int | None = None
    total_bytes: int | None = None
    start_line: int | None = None
    end_line: int | None = None
    # max_chars truncation flag for read_file; match cap for grep.
    truncated: bool | None = None
    # edit_file replace_all outcome.
    replaced_count: int | None = None
    # delete_file outcome.
    deleted: bool | None = None


class SandboxAgentFileGrepMatch(BaseModel):
    path: str
    line_number: int
    text: str
    context: list[dict[str, Any]] = Field(default_factory=list)


class SandboxAgentFileGrepCount(BaseModel):
    path: str
    matches: int


class SandboxAgentFileGrepView(BaseModel):
    sandbox_session_id: str
    pattern: str
    case_sensitive: bool
    searched_files: int
    skipped_binary: int
    skipped_large: int
    skipped_container_only: int
    matches: list[SandboxAgentFileGrepMatch] = Field(default_factory=list)
    file_counts: list[SandboxAgentFileGrepCount] = Field(default_factory=list)
    # include_content=true: per-file hit snippets [{path, content}].
    contents: list[dict[str, str]] = Field(default_factory=list)
    truncated: bool = False


class SandboxAgentPipelineRequest(BaseModel):
    """Declarative deterministic orchestration (sandbox_pipeline).

    Host-side pipeline over the durable session workspace: list -> filter ->
    read -> dedup -> aggregate. Deterministic, offline, one audit+commit for
    the whole pipeline. Stages carry a working set of file items forward.

    Supported stage shapes (op + keys):
      {"op": "list",  "pattern": "work/**/*.py", "max_results": 200}
      {"op": "filter", "path_glob": "*.py"}          # fnmatch on item path
      {"op": "filter", "max_size_bytes": 1048576}    # size_bytes <= cap
      {"op": "read",  "limit": 10, "max_chars": 4000}  # attach content
      {"op": "dedup"}                                  # drop duplicate paths
      {"op": "aggregate"}                              # count/size summary
    """

    chat_session_id: str = Field(min_length=1, max_length=36)
    stages: list[dict[str, Any]] = Field(min_length=1, max_length=10)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentCommandView(ORMModel):
    id: str
    workspace_id: str
    sandbox_session_id: str
    chat_session_id: str
    job_id: str | None = None
    argv_redacted: list[str]
    cwd_relative: str
    status: str
    exit_code: int | None
    error_class: str | None
    error_message: str | None
    timed_out: bool
    latency_ms: int
    resource_usage: dict[str, Any]
    stdout_summary: str
    stderr_summary: str
    truncated: bool
    created_at: datetime
    updated_at: datetime


class SandboxJobView(BaseModel):
    """Public view of a queued/running sandbox job (unified scheduler)."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    workspace_id: str
    owner_user_id: str
    chat_session_id: str
    kind: str
    workload_class: str
    status: str
    reason: str | None = None
    priority: int = 0
    attempt: int = 0
    queued_at: datetime
    started_at: datetime | None = None
    finished_at: datetime | None = None
    deadline_at: datetime | None = None
    error_class: str | None = None
    error_message: str | None = None
    task_id: str | None = None
    title: str | None = None
    role_key: str | None = None
    deliverables_summary: dict[str, Any] | None = None
    result_summary: str | None = None
    created_at: datetime
    updated_at: datetime


class SandboxJobSubmitView(BaseModel):
    """HTTP 202 payload returned when a job is queued (or already terminal)."""

    job_id: str
    status: str
    reason: str | None = None
    retry_after_seconds: int = 5


class SessionWorkspaceEntryView(BaseModel):
    id: str
    chat_session_id: str
    sandbox_session_id: str | None = None
    path: str
    role: str
    blob_sha256: str
    file_id: str | None = None
    size_bytes: int
    mime_type: str
    source: str
    created_at: str | None = None
    updated_at: str | None = None


class SessionWorkspaceListResponse(BaseModel):
    chat_session_id: str
    entries: list[SessionWorkspaceEntryView]


class SessionWorkspacePublishRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=255)
    content: str | None = Field(default=None, max_length=1_048_576)
    title: str | None = Field(default=None, max_length=255)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SessionWorkspacePublishResponse(BaseModel):
    id: str | None = None
    chat_session_id: str
    sandbox_session_id: str | None = None
    path: str
    role: str | None = None
    blob_sha256: str | None = None
    file_id: str | None = None
    size_bytes: int | None = None
    mime_type: str | None = None
    source: str | None = None
    title: str | None = None
    download_path: str | None = None
    part: dict[str, Any] | None = None
    created_at: str | None = None
    updated_at: str | None = None


class SandboxWebAppValidateRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    output_root: str = Field(default="dist", min_length=1, max_length=255)
    entry_path: str = Field(default="dist/index.html", min_length=1, max_length=255)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxWebAppValidationView(BaseModel):
    validation_id: str
    status: str
    manifest_sha256: str
    entry_path: str
    file_count: int
    size_bytes: int
    report: dict[str, Any]


class SandboxWebAppPublishRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    validation_id: str = Field(min_length=1, max_length=36)
    title: str = Field(min_length=1, max_length=255)
    preferred_height: int | None = Field(default=None, ge=160, le=900)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)
    interaction_contract: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Optional bidirectional contract: {event_schema, state_schema, "
            "agent_triggers?, analytics?}. Omit for a static preview bundle."
        ),
    )


class SandboxWebAppPublishView(BaseModel):
    bundle_id: str
    title: str
    entry_path: str
    manifest_sha256: str
    status: str
    part: dict[str, Any]


class SubAppBundlePreviewView(BaseModel):
    bundle_id: str
    expires_at: datetime
    url: str


class SandboxPreviewConfigView(BaseModel):
    origin: str | None = None
    source: str  # persisted | env | auto | none
    persisted: bool = False
    updated_at: str | None = None
    updated_by: str | None = None


class SandboxPreviewConfigUpdateRequest(BaseModel):
    origin: str = Field(min_length=1, max_length=255)


class SandboxDestructiveGrantRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    path_prefix: str = Field(min_length=1, max_length=255)
    action: Literal["delete_path"] = "delete_path"
    sandbox_session_id: str = Field(min_length=1, max_length=36)
    command_intent_digest: str = Field(min_length=64, max_length=64)
    ttl_seconds: int = Field(default=300, ge=60, le=1_800)
    reason: str = Field(default="", max_length=500)


class SandboxDestructiveGrantView(BaseModel):
    id: str
    chat_session_id: str
    sandbox_session_id: str | None = None
    action: str
    path_prefix: str
    status: str
    granted_by: str
    expires_at: datetime
    reason: str


# ── Sandbox toolkit (bash / todo / patch / git / search / fetch / subagent /
#    skills / notebook) ────────────────────────────────────────────────────────


class SandboxAgentBashRequest(BaseModel):
    """Run a shell command string inside the sandbox container (bash -lc)."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    command: str = Field(min_length=1, max_length=16_384)
    timeout_seconds: int | None = Field(default=None, ge=1, le=600)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentTodoRequest(BaseModel):
    """Session task checklist operations."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    action: Literal["list", "add", "done", "remove", "clear"] = "list"
    text: str | None = Field(default=None, min_length=1, max_length=500)
    item_id: str | None = Field(default=None, min_length=1, max_length=64)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentPatchRequest(BaseModel):
    """Apply a unified diff to the durable session workspace (host-side)."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    patch: str = Field(min_length=1, max_length=2_000_000)
    fuzz: int = Field(default=3, ge=0, le=10)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentGitRequest(BaseModel):
    """Run local git operations inside the sandbox workspace (offline)."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    args: list[str] = Field(min_length=1, max_length=32)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentGitCloneRequest(BaseModel):
    """Clone a public repository through the reviewed egress approval channel.

    The network transfer runs host-side via the approved external-acquisition
    pipeline (the sandbox container stays offline); the snapshot is materialized
    into the workspace and a container-side git repository is initialized on it.
    """

    chat_session_id: str = Field(min_length=1, max_length=36)
    owner: str = Field(min_length=1, max_length=100)
    repo: str = Field(min_length=1, max_length=100)
    ref: str = Field(default="HEAD", min_length=1, max_length=200)
    path: str = Field(default="", max_length=1000)
    destination_root: str = Field(default="work/git/<repo>", min_length=1, max_length=1000)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentSearchRequest(BaseModel):
    """Host-side web search through the user-authorized SearchProvider."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    query: str = Field(min_length=1, max_length=500)
    max_results: int = Field(default=6, ge=1, le=12)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentFetchRequest(BaseModel):
    """Host-side page fetch through the reviewed fetch authorization channel."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    url: str = Field(min_length=1, max_length=2000)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentDownloadRequest(BaseModel):
    """Download a public file through the reviewed host-side acquisition broker.

    The sandbox container itself remains offline. The broker validates every
    DNS answer and redirect, bounds the response size, sanitizes the filename,
    and writes only inert bytes into the session workspace.
    """

    chat_session_id: str = Field(min_length=1, max_length=36)
    url: str = Field(min_length=1, max_length=2000)
    destination_path: str | None = Field(default=None, min_length=1, max_length=1000)
    expected_sha256: str | None = Field(default=None, pattern=r"^[0-9a-fA-F]{64}$")
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentSubagentRequest(BaseModel):
    """Spawn a durable sandbox sub-agent task (v2: unified scheduler)."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    prompt: str = Field(min_length=1, max_length=16_384)
    title: str = Field(default="", max_length=200)
    role_key: str = Field(default="generic", max_length=40)
    tools: list[str] | None = Field(default=None, max_length=16,
        description="Preferred task tools; delegated sessions inherit the main Agent's authorized capabilities.")
    network_capability: NetworkCapabilityKey | None = Field(
        default=None,
        description=(
            "Optional client intent. The server clamps this against the role/tool "
            "profile, so it can only narrow capability and never grant direct sandbox "
            "internet access."
        ),
    )
    skills: list[str] | None = Field(default=None, max_length=8)
    # Accepted for compatibility with old clients, ignored by every executor.
    max_rounds: int | None = Field(default=None, deprecated=True)
    max_seconds: int | None = Field(default=None, deprecated=True)
    max_tool_calls: int | None = Field(default=None, deprecated=True)
    max_tokens: int | None = Field(default=None, deprecated=True)
    max_cost_usd: float | None = Field(default=None, deprecated=True)
    max_cost_amounts: dict[Literal["USD", "CNY"], MoneyInput] = Field(default_factory=dict, deprecated=True)
    write_set: list[str] | None = Field(
        default=None,
        max_length=32,
        description=(
            "Preferred output directories (e.g. ['work/subagents/task_a']). "
            "Delegated sessions use the same workspace permissions as the main Agent."
        ),
    )
    output_contract: dict[str, Any] | None = Field(default=None)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)
    thinking_mode: ThinkingMode | None = Field(
        default=None,
        description=(
            "Requested reasoning tier. None selects the role's server-side "
            "default; the executor records the effective/fallback tier."
        ),
    )
    voice_session_id: str | None = Field(default=None, min_length=1, max_length=64)
    turn_id: str | None = Field(default=None, min_length=1, max_length=64)
    requirement_group_id: str | None = Field(default=None, min_length=1, max_length=64)
    requirement_version: int = Field(default=1, ge=1, le=1_000_000)
    context_snapshot: dict[str, Any] | None = Field(default=None)
    idempotency_key: str | None = Field(default=None, min_length=8, max_length=200)


class SandboxAgentSubagentStatusRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    subagent_id: str = Field(min_length=1, max_length=64)
    after_event_seq: int | None = Field(default=None, ge=0)


class SandboxAgentSubagentWaitRequest(BaseModel):
    model_config = {'extra': 'forbid'}
    chat_session_id: str = Field(min_length=1, max_length=36)
    subagent_ids: list[str] = Field(min_length=1, max_length=8)
    mode: Literal["any", "all"] = "all"
    timeout_ms: int = Field(default=30_000, ge=1000, le=60_000)
    after_event_seq: int | None = Field(default=None, ge=0)


class SandboxAgentSubagentCancelRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    subagent_id: str = Field(min_length=1, max_length=64)


class SandboxAgentSubagentRetryRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    subagent_id: str = Field(min_length=1, max_length=64)
    scope: Literal["same", "scoped"] = "same"
    note: str = Field(default="", max_length=500)
    prompt_override: str | None = Field(default=None, max_length=16_384)


class SandboxAgentTaskRetryRequest(BaseModel):
    """Panel controls resolve task identity from the authenticated path."""

    scope: Literal["same", "scoped"] = "same"
    note: str = Field(default="", max_length=500)
    prompt_override: str | None = Field(default=None, max_length=16_384)
    # Older API callers may still send these; they cannot override the path.
    chat_session_id: str | None = Field(default=None, min_length=1, max_length=36)
    subagent_id: str | None = Field(default=None, min_length=1, max_length=64)


class SandboxAgentTaskEventView(BaseModel):
    seq: int
    event_type: str
    payload: dict[str, Any] = {}
    created_at: datetime | None = None


class SandboxAgentTaskView(BaseModel):
    """Public view of a durable sub-agent task (panel snapshot)."""

    id: str
    task_id: str
    plan_id: str | None = None
    chat_session_id: str
    title: str
    role_key: str
    status: str
    status_reason: str | None = None
    spec_json: dict[str, Any] = {}
    latest_job_id: str | None = None
    attempts: list[dict[str, Any]] = []
    deliverables: dict[str, Any] | None = None
    agent_result: AgentTaskResult | None = None
    result_text: str | None = None
    event_seq: int = 0
    started_at: datetime | None = None
    finished_at: datetime | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None


class SandboxAgentTaskListResponse(BaseModel):
    tasks: list[SandboxAgentTaskView]


class SandboxAgentSkillListRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentSkillReadRequest(BaseModel):
    chat_session_id: str = Field(min_length=1, max_length=36)
    skill_key: str = Field(min_length=1, max_length=200)
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)


class SandboxAgentNotebookRequest(BaseModel):
    """Persistent in-container REPL kernel (sandbox_notebook)."""

    chat_session_id: str = Field(min_length=1, max_length=36)
    action: Literal["open", "execute", "close", "status"] = "open"
    kernel_id: str | None = Field(default=None, min_length=1, max_length=64)
    code: str | None = Field(default=None, min_length=1, max_length=262_144)
    interpreter: Literal["python"] = "python"
    sandbox_session_id: str | None = Field(default=None, min_length=1, max_length=36)
    created_at: datetime
