from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import ipaddress
import json
import logging
import re
import socket
from typing import Any
from urllib.parse import urlsplit

from jsonschema import ValidationError
from jsonschema.validators import validator_for
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.core.security import Principal, mask_secret, verify_password
from app.domain.extension_models import (
    ExtensionInvocation,
    ExtensionPermissionGrant,
    MCPCapabilitySnapshot,
    MCPServer,
    MCPServerCredential,
    SkillPackageFile,
    SkillDeleteConfirmation,
    SkillRecord,
    SkillTranslationCache,
)
from app.domain.models import (
    AnswerRecord,
    Exercise,
    Graph,
    GraphEdge,
    GraphNode,
    MasterySchedule,
    Message,
    FileRecord,
    User,
    Workspace,
    utc_now,
)
from app.domain.schemas.extensions import (
    MCPInvokeRequest,
    MCPServerCreateRequest,
    MCPServerUpdateRequest,
    PermissionDecisionRequest,
    SkillCreateRequest,
    SkillInvokeRequest,
    SkillManifest,
    SkillUpdateRequest,
)
from app.domain.schemas.learning import EvidenceCreateRequest
from app.domain.schemas.workflow import ActionCreate, ActionUpdate
from app.providers.local.mcp import UnavailableStdioMCPAdapter
from app.providers.ports.mcp import (
    MCPProbeResult,
    MCPProtocolFailure,
    MCPResponseTooLarge,
    MCPRunnerResourceExceeded,
    MCPRunnerTimeout,
    MCPTransportFailure,
    MCPTransportPort,
    MCPTransportTimeout,
    MCPTransportUnavailable,
)
from app.providers.host_service_resolver import (
    HOST_BRIDGE_TOKEN_HEADER,
    HOST_DOCKER_HOST,
    is_loopback_url,
    read_bridge_token,
    resolve_loopback_url,
    sanitize_service_id,
)
from app.providers.remote.mcp_http import PROTOCOL_VERSION, StreamableHTTPMCPAdapter
from app.providers.remote.mcp_sse import LegacySSEMCPAdapter
from app.providers.mcp_metadata import MODERN_PROTOCOL_VERSION
from app.services import mcp_connection
from app.providers.remote.mcp_stdio import DockerStdioMCPRunner, StdioIsolatedMCPAdapter
from app.repositories.audit import AuditRepository
from app.repositories.extensions import (
    ExtensionInvocationRepository,
    ExtensionPermissionGrantRepository,
    MCPCapabilitySnapshotRepository,
    MCPServerCredentialRepository,
    MCPServerRepository,
    SkillRepository,
)
from app.services import desktop_platform
from app.services.authorization import AuthorizationService
from app.services.billing import BillingService
from app.services.capability_search import fuzzy_capability_match, normalize_capability_text
from app.services.learning import EvidenceService
from app.services.management import UsageService
from app.services.mcp_oauth import MCPOAuthLifecycle
from app.services.mcp_secret_store import decrypt_mcp_secret, encrypt_mcp_secret
from app.services.desktop_mcp import operation as native_mcp_operation
from app.services.skill_package import (
    CONTEXTUAL_OFFICIAL_SKILL_KEYS,
    DISCOVERY_LISTS,
    MAX_SKILL_FILE_BYTES,
    assert_skill_identity_not_reserved,
    is_official_skill_record,
    is_skill_script,
    normalize_skill_relative_path,
    parse_skill_md_frontmatter,
)
from app.services.workflow import WorkflowService


TOOL_NAME_RE = re.compile(r"^[^\x00-\x20\x7f]{1,128}$")
CAPABILITY_QUERY_TOKEN_RE = re.compile(r"[a-z0-9_]+|[\u4e00-\u9fff]+")


def capability_query_tokens(text: str) -> list[str]:
    """Split mixed CJK/ASCII capability queries without merging scripts."""

    return CAPABILITY_QUERY_TOKEN_RE.findall(normalize_capability_text(text or ""))


def compact_capability_phrase(text: str) -> str:
    """Normalize whitespace so phrase matching works across mixed-language input."""

    return re.sub(r"\s+", "", normalize_capability_text(text or ""))


SENSITIVE_KEYS = {
    "api_key",
    "apikey",
    "access_token",
    "authorization",
    "bearer_token",
    "password",
    "refresh_token",
    "secret",
    "token",
}
BUILTIN_TOOL_PERMISSIONS: dict[str, list[str]] = {
    "builtin.review.list_due": ["mastery.read"],
    "builtin.graph.read": ["graph.read"],
    "builtin.graph.cover.read": ["graph.read"],
    "builtin.graph.cover.update": ["graph.write"],
    "builtin.graph.update_candidate_node": ["graph.write"],
    "builtin.roadmap.read": ["roadmap.read"],
    "builtin.roadmap.replan": ["roadmap.write"],
    "builtin.action.list": ["roadmap.read"],
    "builtin.action.create": ["roadmap.write"],
    "builtin.action.update": ["roadmap.write"],
    "builtin.learning.mastery.read": ["learning.read"],
    "builtin.learning.evidence.record": ["learning.write"],
    "builtin.usage.summary": ["usage.read"],
    "builtin.usage.budget.create": ["usage.write"],
    "builtin.usage.budget.update": ["usage.write"],
    "builtin.skills.announce_usage": [],
    "builtin.skills.list": ["workspace.read"],
    "builtin.skills.read": ["workspace.read"],
    "builtin.skills.install": ["workspace.write"],
    "builtin.skills.create": ["workspace.write"],
    "builtin.skills.write_file": ["workspace.write"],
    "builtin.skills.set_enabled": ["workspace.write"],
    "builtin.skills.delete.request": ["workspace.write"],
    "builtin.mcp.list": ["workspace.read"],
    "builtin.mcp.register": ["workspace.write"],
    "builtin.mcp.update": ["workspace.write"],
    "builtin.mcp.set_enabled": ["workspace.write"],
    "builtin.mcp.delete": ["workspace.write"],
}

# Extension self-service tools: the Agent can manage the same skill/MCP surface
# the user configures by clicking, gated by settings and workspace permission.
MANAGEMENT_TOOL_NAMES = {
    "builtin.skills.list",
    "builtin.skills.read",
    "builtin.skills.install",
    "builtin.skills.create",
    "builtin.skills.write_file",
    "builtin.skills.set_enabled",
    "builtin.skills.delete.request",
    "builtin.mcp.list",
    "builtin.mcp.register",
    "builtin.mcp.update",
    "builtin.mcp.set_enabled",
    "builtin.mcp.delete",
}

# Small, high-recall L1 set. These low-risk/read-heavy tools remain visible in
# progressive mode; the rest of the first-party extension catalog is loaded by
# capability id/family. Skill usage announcement stays resident because a
# loaded SKILL.md explicitly requires it before applying the workflow.
CORE_BUILTIN_TOOL_NAMES = {
    "builtin.review.list_due",
    "builtin.graph.read",
    "builtin.graph.cover.read",
    "builtin.graph.cover.update",
    "builtin.roadmap.read",
    "builtin.action.list",
    "builtin.learning.mastery.read",
    "builtin.skills.announce_usage",
}

# The same bounded definitions back both declarative Skills and Agent function
# calls.  They intentionally expose domain operations rather than database or
# HTTP implementation details, so a tool cannot escape its workspace scope.
BUILTIN_TOOL_SPECS: dict[str, dict[str, Any]] = {
    "builtin.review.list_due": {
        "function_name": "lg_review_list_due",
        "description": "Read the currently due LearnGraph review nodes.",
        "parameters": {
            "type": "object",
            "properties": {"limit": {"type": "integer", "minimum": 1, "maximum": 100}},
            "additionalProperties": False,
        },
    },
    "builtin.graph.read": {
        "function_name": "lg_graph_read",
        "description": "Read a permitted target graph and optionally retrieve matching nodes by label or description.",
        "parameters": {
            "type": "object",
            "properties": {
                "graph_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "query": {"type": "string", "maxLength": 500},
                "limit": {"type": "integer", "minimum": 1, "maximum": 80},
                "edge_limit": {"type": "integer", "minimum": 1, "maximum": 240},
            },
            "required": ["graph_id"],
            "additionalProperties": False,
        },
    },
    "builtin.graph.cover.read": {
        "function_name": "lg_graph_cover_read",
        "description": "Read the current graph cover and available cover modes for a permitted graph.",
        "parameters": {
            "type": "object",
            "properties": {"graph_id": {"type": "string", "minLength": 1, "maxLength": 36}},
            "required": ["graph_id"], "additionalProperties": False,
        },
    },
    "builtin.graph.cover.update": {
        "function_name": "lg_graph_cover_update",
        "description": (
            "Change a graph cover using a generated cover, a built-in template, "
            "a validated image data URL, safe static SVG, or AI generation. "
            "AI cover generation is two-phase: mode='ai_draft' returns an "
            "editable brief for the user to review, and mode='ai' submits that "
            "confirmed brief to a background worker. engine='svg' has the text "
            "model draw a vector cover (no image-model spend); engine='image' "
            "calls the workspace image Provider for a raster cover."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "graph_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "mode": {"type": "string", "enum": ["generated", "template", "image", "svg", "ai_draft", "ai"]},
                "template": {"type": "string", "enum": ["ancient", "literature", "history", "science", "chemistry", "paper", "midnight", "sunrise"]},
                "image_data_url": {"type": "string", "maxLength": 2800000},
                "svg": {"type": "string", "maxLength": 48000},
                "engine": {"type": "string", "enum": ["svg", "image"]},
                "prompt": {"type": "string", "maxLength": 2000},
                "hint": {"type": "string", "maxLength": 500},
            },
            "required": ["graph_id", "mode"], "additionalProperties": False,
        },
    },
    "builtin.graph.update_candidate_node": {
        "function_name": "lg_graph_update_candidate_node",
        "description": "Update one node in a candidate graph revision. Published graphs are immutable and must go through a reviewed proposal instead.",
        "parameters": {
            "type": "object",
            "properties": {
                "graph_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "node_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "expected_revision": {"type": "integer", "minimum": 1},
                "label": {"type": "string", "minLength": 1, "maxLength": 200},
                "description": {"type": "string", "maxLength": 4000},
                "target_weight": {"type": "integer", "minimum": 1, "maximum": 100},
                "attention_state": {"type": "string", "maxLength": 40},
                "external_concept_id": {"type": "string", "maxLength": 255},
            },
            "required": ["graph_id", "node_id", "expected_revision"],
            "additionalProperties": False,
        },
    },
    "builtin.roadmap.read": {
        "function_name": "lg_roadmap_read",
        "description": "Read a permitted roadmap by roadmap ID or the latest roadmap for a Goal.",
        "parameters": {
            "type": "object",
            "properties": {
                "goal_id": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 36,
                    "description": "Optional Goal ID (provide either goal_id or roadmap_id).",
                },
                "roadmap_id": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 36,
                    "description": "Optional Roadmap ID (provide either goal_id or roadmap_id).",
                },
            },
            "oneOf": [{"required": ["goal_id"]}, {"required": ["roadmap_id"]}],
            "additionalProperties": False,
        },
    },
    "builtin.roadmap.replan": {
        "function_name": "lg_roadmap_replan",
        "description": "Create a new reviewable roadmap draft from a Goal's current graph and verified learning facts. It never publishes the roadmap.",
        "parameters": {
            "type": "object",
            "properties": {"goal_id": {"type": "string", "minLength": 1, "maxLength": 36}},
            "required": ["goal_id"],
            "additionalProperties": False,
        },
    },
    "builtin.action.list": {
        "function_name": "lg_schedule_list",
        "description": "Read permitted scheduled and unscheduled learning actions for calendar planning.",
        "parameters": {
            "type": "object",
            "properties": {
                "status": {"type": "string", "maxLength": 40},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            },
            "additionalProperties": False,
        },
    },
    "builtin.action.create": {
        "function_name": "lg_schedule_create",
        "description": "Create a user-owned scheduled learning action; it never alters a published roadmap action.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "minLength": 1, "maxLength": 240},
                "description": {"type": "string", "maxLength": 4000},
                "action_type": {"type": "string", "maxLength": 48},
                "project_id": {"type": "string", "maxLength": 36},
                "goal_id": {"type": "string", "maxLength": 36},
                "graph_id": {"type": "string", "maxLength": 36},
                "node_id": {"type": "string", "maxLength": 36},
                "priority": {"type": "integer", "minimum": 0, "maximum": 100},
                "due_at": {"type": "string", "format": "date-time"},
            },
            "required": ["title"],
            "additionalProperties": False,
        },
    },
    "builtin.action.update": {
        "function_name": "lg_schedule_update",
        "description": "Update a permitted learning action or its due time. Published-roadmap actions only allow safe forward progress transitions.",
        "parameters": {
            "type": "object",
            "properties": {
                "action_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "title": {"type": "string", "minLength": 1, "maxLength": 240},
                "description": {"type": "string", "maxLength": 4000},
                "status": {"type": "string", "enum": ["pending", "in_progress", "completed", "archived"]},
                "priority": {"type": "integer", "minimum": 0, "maximum": 100},
                "position": {"type": "integer", "minimum": 0},
                "due_at": {"type": "string", "format": "date-time"},
            },
            "required": ["action_id"],
            "additionalProperties": False,
        },
    },
    "builtin.learning.mastery.read": {
        "function_name": "lg_learning_mastery_read",
        "description": "Read evidence-backed mastery and review state. Browsing or imported files alone are never treated as mastery.",
        "parameters": {
            "type": "object",
            "properties": {
                "node_id": {"type": "string", "maxLength": 36},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            },
            "additionalProperties": False,
        },
    },
    "builtin.learning.evidence.record": {
        "function_name": "lg_learning_evidence_record",
        "description": "Record traceable user learning evidence as pending review, linked to an existing file, message, or correct exercise answer. This cannot directly grant mastery or accept evidence.",
        "parameters": {
            "type": "object",
            "properties": {
                "node_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "source_type": {"type": "string", "enum": ["conversation", "exercise", "file"]},
                "source_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "summary": {"type": "string", "minLength": 1, "maxLength": 4000},
                "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                "locator": {"type": "string", "maxLength": 255},
            },
            "required": ["node_id", "source_type", "source_id", "summary"],
            "additionalProperties": False,
        },
    },
    "builtin.usage.summary": {
        "function_name": "lg_usage_summary",
        "description": "Read persisted token and cost usage, keeping USD and CNY values distinct.",
        "parameters": {
            "type": "object",
            "properties": {
                "provider_id": {"type": "string", "maxLength": 80},
                "model_id": {"type": "string", "maxLength": 160},
                "feature": {"type": "string", "maxLength": 80},
            },
            "additionalProperties": False,
        },
    },
    "builtin.usage.budget.create": {
        "function_name": "lg_usage_budget_create",
        "description": "Create a workspace token-cost budget policy; usage history itself remains immutable.",
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "minLength": 1, "maxLength": 160},
                "provider_id": {"type": "string", "minLength": 1, "maxLength": 80},
                "model_id": {"type": "string", "minLength": 1, "maxLength": 160},
                "feature": {"type": "string", "minLength": 1, "maxLength": 80},
                "period": {
                    "type": "string",
                    "enum": ["calendar_day_utc", "calendar_month_utc"],
                },
                "soft_limit": {"type": "string"},
                "hard_limit": {"type": "string"},
                "currency": {"type": "string", "enum": ["CNY", "USD"]},
                "enabled": {"type": "boolean"},
            },
            "required": ["name", "provider_id", "model_id", "feature", "period", "currency"],
            "anyOf": [
                {"required": ["soft_limit"]},
                {"required": ["hard_limit"]},
            ],
            "additionalProperties": False,
        },
    },
    "builtin.usage.budget.update": {
        "function_name": "lg_usage_budget_update",
        "description": "Update an existing workspace token-cost budget policy; it cannot rewrite usage history.",
        "parameters": {
            "type": "object",
            "properties": {
                "policy_id": {"type": "string", "minLength": 1, "maxLength": 36},
                "name": {"type": "string", "minLength": 1, "maxLength": 160},
                "soft_limit": {"type": ["string", "null"]},
                "hard_limit": {"type": ["string", "null"]},
                "currency": {"type": "string", "enum": ["CNY", "USD"]},
                "enabled": {"type": "boolean"},
            },
            "required": ["policy_id", "name", "enabled"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.announce_usage": {
        "function_name": "lg_skill_used",
        "description": (
            "Announce an inlined or activated Skill before using it. Skip this call after "
            "lg_skill_read, which already announced the Skill."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
            },
            "required": ["skill_key"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.list": {
        "function_name": "lg_skills_list",
        "description": "List every installed workspace Skill with its key, kind, enabled state, and origin.",
        "parameters": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    "builtin.skills.install": {
        "function_name": "lg_skill_install",
        "description": (
            "Install Agent Skills from GitHub or skills.sh — the server-side equivalent of "
            "`npx skills add <source> --skill <name>`. Accepts owner/repo, a github.com URL, "
            "a skills.sh URL, or a full `npx skills add …` command string. Content is fetched "
            "commit-pinned; no npx or shell runs. Installed skills start unauthorized until "
            "enabled via lg_skill_set_enabled or by the user."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "source": {"type": "string", "minLength": 3, "maxLength": 1000},
                "skill": {"type": "string", "maxLength": 120},
                "skill_key": {"type": "string", "maxLength": 80},
            },
            "required": ["source"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.create": {
        "function_name": "lg_skill_create",
        "description": (
            "Author a new Agent Skill package from SKILL.md content you write. The package "
            "is stored as workspace files only; scripts never run on the host. The new skill "
            "starts unauthorized until enabled."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "pattern": "^[a-z0-9][a-z0-9._-]{1,79}$"},
                "name": {"type": "string", "maxLength": 160},
                "skill_md": {"type": "string", "minLength": 20, "maxLength": 100000},
                "files": {
                    "type": "array",
                    "maxItems": 20,
                    "items": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "minLength": 1, "maxLength": 500},
                            "contents": {"type": "string", "maxLength": 200000},
                        },
                        "required": ["path", "contents"],
                        "additionalProperties": False,
                    },
                },
            },
            "required": ["skill_key", "skill_md"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.read": {
        "function_name": "lg_skill_manage_read",
        "description": (
            "Read a Skill package file, including disabled non-official Skills. "
            "Omit path to list the package file tree."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
                "path": {"type": "string", "minLength": 1, "maxLength": 500},
            },
            "required": ["skill_key"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.write_file": {
        "function_name": "lg_skill_write_file",
        "description": (
            "Create or overwrite one file inside an existing non-official Skill package "
            "(e.g. edit SKILL.md). Content changes invalidate the skill's authorization."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
                "path": {"type": "string", "minLength": 1, "maxLength": 500},
                "contents": {"type": "string", "maxLength": 500000},
            },
            "required": ["skill_key", "path", "contents"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.set_enabled": {
        "function_name": "lg_skill_set_enabled",
        "description": (
            "Enable (grant durable authorization) or disable (revoke) an installed Skill. "
            "Enabling injects the skill into future Agent turns; the action is audited."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
                "enabled": {"type": "boolean"},
                "reason": {"type": "string", "maxLength": 500},
            },
            "required": ["skill_key", "enabled"],
            "additionalProperties": False,
        },
    },
    "builtin.skills.delete.request": {
        "function_name": "lg_skill_delete_request",
        "description": (
            "Request permanent deletion of a non-official workspace Skill. "
            "This never deletes by itself: the user must complete the hard-coded "
            "second confirmation and password check in the trusted UI."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "skill_key": {"type": "string", "minLength": 2, "maxLength": 80},
                "reason": {"type": "string", "maxLength": 500},
            },
            "required": ["skill_key"],
            "additionalProperties": False,
        },
    },
    "builtin.mcp.list": {
        "function_name": "lg_mcp_list",
        "description": "List registered MCP servers with transport, endpoint, enabled state, and discovered tools.",
        "parameters": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    "builtin.mcp.register": {
        "function_name": "lg_mcp_register",
        "description": (
            "Register a remote Streamable HTTP MCP server and probe its capabilities. "
            "Servers needing credentials must be configured by the user in the Extension "
            "Center — never pass secrets here. The server starts unauthorized until enabled."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "minLength": 1, "maxLength": 160},
                "endpoint_url": {"type": "string", "minLength": 8, "maxLength": 1000},
                "server_key": {"type": "string", "pattern": "^[a-z0-9][a-z0-9._-]{0,79}$"},
                "requested_tools": {
                    "type": "array",
                    "maxItems": 40,
                    "items": {"type": "string", "minLength": 1, "maxLength": 128},
                },
            },
            "required": ["name", "endpoint_url"],
            "additionalProperties": False,
        },
    },
    "builtin.mcp.update": {
        "function_name": "lg_mcp_update",
        "description": (
            "Update a registered MCP server's display name, endpoint, requested tools, "
            "or execution limits. Credentials cannot be read or supplied through this tool. "
            "A security-relevant change revokes the current authorization until re-enabled."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "server": {
                    "type": "string",
                    "minLength": 2,
                    "maxLength": 80,
                    "description": "server_key or server id",
                },
                "name": {"type": "string", "minLength": 1, "maxLength": 160},
                "endpoint_url": {"type": "string", "minLength": 8, "maxLength": 1000},
                "requested_tools": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 100,
                    "items": {"type": "string", "minLength": 1, "maxLength": 128},
                },
                "timeout_ms": {"type": "integer", "minimum": 100, "maximum": 30000},
                "max_input_bytes": {
                    "type": "integer",
                    "minimum": 1024,
                    "maximum": 262144,
                },
                "max_result_bytes": {
                    "type": "integer",
                    "minimum": 1024,
                    "maximum": 1048576,
                },
                "max_concurrency": {"type": "integer", "minimum": 1, "maximum": 2147483647},
            },
            "required": ["server"],
            "additionalProperties": False,
        },
    },
    "builtin.mcp.set_enabled": {
        "function_name": "lg_mcp_set_enabled",
        "description": (
            "Enable (durable authorization + agent auto-invoke) or disable (revoke) a "
            "registered MCP server. Enabling refreshes its capability snapshot first."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "server": {"type": "string", "minLength": 2, "maxLength": 80,
                            "description": "server_key or server id"},
                "enabled": {"type": "boolean"},
                "reason": {"type": "string", "maxLength": 500},
            },
            "required": ["server", "enabled"],
            "additionalProperties": False,
        },
    },
    "builtin.mcp.delete": {
        "function_name": "lg_mcp_delete",
        "description": "Permanently delete a registered MCP server, its credentials, snapshots, and grants.",
        "parameters": {
            "type": "object",
            "properties": {
                "server": {"type": "string", "minLength": 2, "maxLength": 80},
                "reason": {"type": "string", "maxLength": 500},
            },
            "required": ["server"],
            "additionalProperties": False,
        },
    },
}

# View-only Chinese descriptions for the built-in tool catalog (D-082).
# These translations power the "click to view protocol" UI and never reach the
# runtime tool definitions or agent registry, which stay on the English specs
# below so agent behavior is unchanged.
BUILTIN_TOOL_DESCRIPTION_ZH: dict[str, str] = {
    "builtin.review.list_due": "读取当前到期的 LearnGraph 复习节点。",
    "builtin.graph.read": "读取已授权的目标图谱，并按标签或描述检索匹配的节点。",
    "builtin.graph.cover.read": "读取已授权图谱的当前封面及可用封面模式。",
    "builtin.graph.cover.update": "为已授权图谱选择生成封面、模板封面、图片封面、安全静态 SVG 封面，或走两阶段 AI 生成（先拟草案、确认后再生成矢量/位图封面）。",
    "builtin.graph.update_candidate_node": "更新候选图谱修订中的一个节点。已发布的图谱不可变，必须通过经审核的提案修改。",
    "builtin.roadmap.read": "按路线图 ID 或 Goal 的最新路线图读取已授权路线图。",
    "builtin.roadmap.replan": "基于 Goal 当前的图谱与已验证的学习事实，创建新的可审核路线图草稿。不会直接发布路线图。",
    "builtin.action.list": "读取已授权的已排程与未排程学习动作，用于日历规划。",
    "builtin.action.create": "创建用户拥有的已排程学习动作；不会改动已发布路线图中的动作。",
    "builtin.action.update": "更新已授权的学习动作或其截止时间。已发布路线图中的动作仅允许安全的向前推进状态转换。",
    "builtin.learning.mastery.read": "读取有证据支撑的掌握度与复习状态。仅浏览或导入文件不会被计为掌握。",
    "builtin.learning.evidence.record": "将可溯源的用户学习证据记录为待审核，并关联到既有文件、消息或正确答题。此操作不能直接授予掌握度或采纳证据。",
    "builtin.usage.summary": "读取已持久化的 Token 与成本用量，保持美元与人民币数值各自独立。",
    "builtin.usage.budget.create": "创建工作区 Token 成本预算策略；用量历史本身保持不可变。",
    "builtin.usage.budget.update": "更新既有工作区 Token 成本预算策略；不能改写用量历史。",
    "builtin.skills.announce_usage": "声明使用已内联或激活的技能。lg_skill_read 已自动声明，读过后跳过本工具。",
    "builtin.skills.list": "列出工作区已安装的全部 Skill，包含 key、类型、启用状态与来源。",
    "builtin.skills.install": "从 GitHub 或 skills.sh 安装 Agent Skill —— 等价于 `npx skills add <source> --skill <name>` 的服务端实现。接受 owner/repo、github.com URL、skills.sh URL 或完整 `npx skills add …` 命令字符串。内容按固定 commit 拉取，不运行 npx 或 shell。安装后初始为未授权，需通过 lg_skill_set_enabled 或用户启用。",
    "builtin.skills.create": "用你编写的 SKILL.md 内容创建新的 Agent Skill 包。包仅以工作区文件形式存储，脚本从不在宿主执行。新 skill 初始为未授权，启用后生效。",
    "builtin.skills.read": "读取 Skill 包文件，含被禁用的非官方 Skill。省略 path 时列出包文件树。",
    "builtin.skills.write_file": "在既有非官方 Skill 包内创建或覆盖单个文件（例如编辑 SKILL.md）。内容变更会使其授权失效。",
    "builtin.skills.set_enabled": "启用（授予持久授权）或禁用（撤销）已安装的 Skill。启用会将 skill 注入后续 Agent 轮次；该操作会被审计。",
    "builtin.skills.delete.request": "请求永久删除某个非官方工作区 Skill。此操作本身不会直接删除：用户必须在可信 UI 中完成硬编码的二次确认与密码校验。",
    "builtin.mcp.list": "列出已登记的 MCP Server，包含传输方式、endpoint、启用状态与发现的工具。",
    "builtin.mcp.register": "登记远程 Streamable HTTP MCP Server 并探测其能力。需要凭据的 Server 必须由用户在扩展中心配置——切勿通过此工具传递密钥。Server 初始为未授权，启用后生效。",
    "builtin.mcp.update": "更新已登记 MCP Server 的显示名、endpoint、请求工具或执行限制。凭据无法通过此工具读取或提交。安全相关变更会撤销当前授权，直到重新启用。",
    "builtin.mcp.set_enabled": "启用（持久授权 + Agent 自动调用）或禁用（撤销）已登记的 MCP Server。启用前会先刷新其能力快照。",
    "builtin.mcp.delete": "永久删除已登记的 MCP Server 及其凭据、快照与授权记录。",
}
SKILL_MAX_INPUT_BYTES = 64 * 1024
SKILL_MAX_RESULT_BYTES = 256 * 1024
# Progressive-disclosure reader for Agent Skill packages (fixed name — hashed
# per-skill names are always exactly ``lg_skill_`` + 20 hex chars).
SKILL_READ_FUNCTION_NAME = "lg_skill_read"
SKILL_READ_MAX_CONTENT_CHARS = 48_000
# Always-available Agent discovery tools (progressive disclosure).
CAPABILITY_SEARCH_FUNCTION_NAME = "lg_capability_search"
CAPABILITY_ACTIVATE_FUNCTION_NAME = "lg_capability_activate"
CAPABILITY_SEARCH_MAX_QUERY_CHARS = 500
CAPABILITY_SEARCH_MAX_RESULTS = 8
CAPABILITY_ACTIVATE_MAX_IDS = 4
CAPABILITY_ACTIVATE_MAX_SKILL_CONTRACT_CHARS = 32_000
CAPABILITY_FAMILIES = ("skill", "mcp", "builtin_extension", "runtime")
CAPABILITY_KINDS = (
    "builtin_tool",
    "skill_package",
    "declarative_skill",
    "mcp_server",
    "mcp_tool",
)


def _canonical_bytes(value: Any) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")


def _hash(value: Any) -> str:
    return hashlib.sha256(_canonical_bytes(value)).hexdigest()


def _short_summary(value: Any, limit: int = 220) -> str:
    """Bound free-text metadata so descriptors never bloat the model context."""
    text = " ".join((str(value or "").strip() or "").split())
    if len(text) <= limit:
        return text
    return f"{text[: limit - 1].rstrip()}…"


def _contains_sensitive_key(value: Any) -> bool:
    if isinstance(value, dict):
        return any(
            str(key).casefold() in SENSITIVE_KEYS or _contains_sensitive_key(item)
            for key, item in value.items()
        )
    if isinstance(value, list):
        return any(_contains_sensitive_key(item) for item in value)
    return False


def _redact_sensitive_keys(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            str(key): (
                "[REDACTED]"
                if str(key).casefold() in SENSITIVE_KEYS
                else _redact_sensitive_keys(item)
            )
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_redact_sensitive_keys(item) for item in value]
    return value


def _reject_remote_schema_references(value: Any) -> None:
    if isinstance(value, dict):
        reference = value.get("$ref")
        if isinstance(reference, str) and not reference.startswith("#"):
            raise AppError(
                422,
                "remote_schema_reference_forbidden",
                "Extension JSON Schemas may use only local fragment references",
            )
        for item in value.values():
            _reject_remote_schema_references(item)
    elif isinstance(value, list):
        for item in value:
            _reject_remote_schema_references(item)


def _validate_schema(schema: dict[str, Any], label: str) -> None:
    if len(_canonical_bytes(schema)) > 32 * 1024:
        raise AppError(422, "extension_schema_too_large", f"{label} exceeds 32 KiB")
    _reject_remote_schema_references(schema)
    try:
        validator_for(schema).check_schema(schema)
    except Exception as exc:
        raise AppError(
            422,
            "invalid_extension_schema",
            f"{label} is not a valid supported JSON Schema",
        ) from exc


def _validate_instance(schema: dict[str, Any], value: Any, label: str) -> None:
    try:
        validator_for(schema)(schema).validate(value)
    except ValidationError as exc:
        raise AppError(
            422,
            "extension_input_schema_mismatch",
            f"{label} does not match the declared JSON Schema",
            {"path": [str(item) for item in exc.absolute_path]},
        ) from exc


class MCPAndSkillService:
    def __init__(
        self,
        db: Session,
        workspace_id: str,
        actor_id: str,
        settings: Settings,
        *,
        workspace: Workspace | None = None,
        principal: Principal | None = None,
    ) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = settings
        self.workspace = workspace
        self.principal = principal
        self.servers = MCPServerRepository(db, workspace_id)
        self.snapshots = MCPCapabilitySnapshotRepository(db, workspace_id)
        self.credentials = MCPServerCredentialRepository(db, workspace_id)
        self.skills = SkillRepository(db, workspace_id)
        self._legacy_skill_metadata: dict[tuple[str, str], dict[str, Any]] = {}
        self.grants = ExtensionPermissionGrantRepository(db, workspace_id)
        self.invocations = ExtensionInvocationRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    def _runtime_context(self) -> tuple[Workspace, Principal, AuthorizationService]:
        """Return the authenticated scope needed by first-party write tools.

        Old direct service construction is still valid for the original
        review-only Skill, but domain tools must never silently run without the
        authenticated Workspace/Principal pair that the HTTP boundary supplied.
        """

        if self.workspace is None or self.principal is None:
            raise AppError(
                503,
                "builtin_tool_context_unavailable",
                "This built-in tool requires an authenticated workspace context",
            )
        if self.workspace.id != self.workspace_id:
            raise AppError(
                403,
                "builtin_tool_workspace_mismatch",
                "The built-in tool workspace does not match the current scope",
            )
        return self.workspace, self.principal, AuthorizationService(self.db, self.principal)

    @staticmethod
    def builtin_tool_catalog() -> list[dict[str, Any]]:
        """Expose first-party tool metadata for the UI and Agent registry."""

        return [
            {
                "tool": tool,
                "function_name": spec["function_name"],
                "description": spec["description"],
                "description_zh": BUILTIN_TOOL_DESCRIPTION_ZH.get(tool),
                "parameters": spec["parameters"],
                "permissions": BUILTIN_TOOL_PERMISSIONS[tool],
            }
            for tool, spec in BUILTIN_TOOL_SPECS.items()
        ]

    @staticmethod
    def _is_agent_skill_package(skill: SkillRecord) -> bool:
        """Return whether the skill is a D-077 Agent Skills file package."""

        return skill.kind == "agent_skill_package" or skill.package_format == "skill_md_v1"

    @staticmethod
    def _is_declarative_skill(skill: SkillRecord) -> bool:
        """Return whether the skill is a declarative review/workflow tool skill."""

        if MCPAndSkillService._is_agent_skill_package(skill):
            return False
        kind = (skill.kind or "").strip()
        return kind in {"declarative_review", "declarative_workflow", ""} or (
            skill.package_format or "declarative_json"
        ) == "declarative_json"

    def _authorized_packages(self) -> list[SkillRecord]:
        snapshot = getattr(self, '_prompt_packages', None)
        if snapshot is not None:
            return snapshot
        return self._load_authorized_packages()

    def _load_authorized_packages(self) -> list[SkillRecord]:
        """Enabled file-package skills holding a durable ``always`` grant."""

        packages = [skill for skill in self.list_skills()
                    if skill.enabled and skill.status == 'enabled' and self._is_agent_skill_package(skill)]
        if not packages:
            return []
        grants = self.db.scalars(self.grants.query().where(
            ExtensionPermissionGrant.subject_type == 'skill',
            ExtensionPermissionGrant.status == 'active',
        ).order_by(ExtensionPermissionGrant.created_at.desc()))
        decisions = {}
        for grant in grants:
            decisions.setdefault((grant.subject_id, grant.authorization_hash), grant.decision)
        return [skill for skill in packages
                if decisions.get((skill.id, self._skill_authorization_hash(skill))) == 'always']

    def _authorized_declarative_skills(self) -> list[tuple[SkillRecord, SkillManifest]]:
        """Enabled declarative Skills holding a durable ``always`` grant."""
        result: list[tuple[SkillRecord, SkillManifest]] = []
        for skill in self.list_skills():
            if not skill.enabled or skill.status != "enabled":
                continue
            if not self._is_declarative_skill(skill):
                continue
            grant = self._usable_grant(
                "skill", skill.id, self._skill_authorization_hash(skill)
            )
            if grant is None or grant.decision != "always":
                continue
            try:
                manifest = SkillManifest.model_validate(skill.manifest_json)
            except Exception:
                continue
            result.append((skill, manifest))
        return result

    def _agent_mcp_snapshot(self, server: MCPServer) -> MCPCapabilitySnapshot | None:
        if not server.enabled or not server.agent_auto_invoke:
            return None
        snapshot = self._current_snapshot(server)
        if snapshot is None:
            return None
        grant = self._usable_grant(
            "mcp_server", server.id, self._server_authorization_hash(server, snapshot)
        )
        return snapshot if grant and grant.decision == "always" else None

    def parallel_mcp_tools(self, names: set[str]):
        from app.services.extension_capacity import MCPBatch, parallel_read

        plans = {}
        for server in self.list_servers():
            snapshot = self._agent_mcp_snapshot(server)
            if snapshot is None:
                continue
            batch = MCPBatch(server.id, self._server_authorization_hash(server, snapshot), server.max_concurrency)
            for tool in self._eligible_mcp_tools(server, snapshot):
                function = self._agent_mcp_function_name(server.id, tool['name'])
                if function in names and parallel_read(server, tool):
                    plans[function] = batch
        return plans

    def _invocation_snapshot(self, server: MCPServer) -> MCPCapabilitySnapshot:
        batch = getattr(self, 'parallel_batch', None)
        if batch is None:
            return self._refresh_server(server)
        if batch.server_id != server.id:
            raise AppError(409, 'mcp_configuration_changed', 'MCP scheduling identity changed')
        # Persist pending invocation evidence before waiting on a sibling probe.
        self.db.commit()
        with batch.lock:
            self.db.refresh(server)
            snapshot = self._agent_mcp_snapshot(server)
            if snapshot is None or self._server_authorization_hash(server, snapshot) != batch.authorization_hash:
                raise AppError(409, 'extension_authorization_required', 'MCP authorization changed while queued')
            if batch.snapshot_id != snapshot.id:
                snapshot = self._refresh_server(server)
                batch.snapshot_id = snapshot.id
            if self._server_authorization_hash(server, snapshot) != batch.authorization_hash:
                raise AppError(409, 'extension_authorization_required', 'MCP capabilities changed during discovery')
            return snapshot

    def _eligible_mcp_tools(
        self, server: MCPServer, snapshot: MCPCapabilitySnapshot
    ) -> list[dict[str, Any]]:
        """Apply the same route policy to catalog entries and callable schemas."""
        from app.services.web_tool_policy import mcp_route_allowed, mcp_tool_contract
        route = getattr(self, "web_search_route", "auto")
        requested = set(server.requested_tools)
        result = []
        for tool in snapshot.tools:
            name = str(tool.get("name") or "")
            if name not in requested:
                continue
            if not isinstance(tool.get("inputSchema"), dict):
                continue
            if mcp_route_allowed(mcp_tool_contract(server, name), route):
                result.append(tool)
        return result

    @staticmethod
    def _capability_search_tool_definition() -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": CAPABILITY_SEARCH_FUNCTION_NAME,
                "description": (
                    "Search the LearnGraph capability catalog to discover tools, Agent "
                    "Skills, and MCP capabilities authorized for this workspace. Use this "
                    "when the current tool list does not obviously cover the task before "
                    "assuming a capability is unavailable. Returns compact descriptors "
                    "(names, purpose, when-to-use, activation requirement) — never full "
                    "schemas, full Skill instructions, or secrets. Supports Chinese "
                    "task phrases and approximate tool names. Resident tools are also "
                    "searchable: call them directly when activation_required is false. "
                    "For MCP use family=mcp and query by service or tool name. The host "
                    "supplies saved credentials; never ask for them as tool arguments. "
                    "If nothing matches, retry with shorter task keywords before "
                    "concluding the capability is unavailable. Discovery is not "
                    "authorization: activating a capability never grants permissions, and "
                    "the host still enforces them at execution."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": CAPABILITY_SEARCH_MAX_QUERY_CHARS,
                            "description": (
                                "What you are trying to do, in natural language (Chinese or "
                                "English), e.g. '轮换 Provider 密钥' or 'schedule review'."
                            ),
                        },
                        "family": {
                            "type": "string",
                            "enum": list(CAPABILITY_FAMILIES),
                            "description": "Optional category filter: skill, mcp, builtin_extension.",
                        },
                        "kinds": {
                            "type": "array",
                            "items": {"type": "string", "enum": list(CAPABILITY_KINDS)},
                            "description": (
                                "Optional kind filter: skill_package, declarative_skill, "
                                "mcp_server, mcp_tool, builtin_tool."
                            ),
                        },
                        "limit": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": CAPABILITY_SEARCH_MAX_RESULTS,
                        },
                    },
                    "additionalProperties": False,
                },
            },
        }

    @staticmethod
    def _capability_activate_tool_definition() -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": CAPABILITY_ACTIVATE_FUNCTION_NAME,
                "description": (
                    "Activate one or more catalog capabilities for this Agent turn. Tool "
                    "schemas become available on the next model round; Agent Skill package "
                    "contracts are returned immediately in this tool result. Call "
                    "capability_search first to obtain capability_ids. "
                    "Activation is per-turn only: it never grants durable permissions, never "
                    "enables a server or Skill, never refreshes MCP snapshots, and cannot "
                    "bypass host authorization."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "capability_ids": {
                            "type": "array",
                            "items": {"type": "string"},
                            "minItems": 1,
                            "maxItems": CAPABILITY_ACTIVATE_MAX_IDS,
                            "description": (
                                "capability_id values from capability_search, e.g. "
                                "'skill:graph-generation' or 'mcp:github'."
                            ),
                        },
                        "families": {
                            "type": "array",
                            "items": {"type": "string", "enum": list(CAPABILITY_FAMILIES)},
                            "minItems": 1,
                            "maxItems": len(CAPABILITY_FAMILIES),
                            "description": (
                                "Optional: activate eligible callable schemas in a family "
                                "(skill, mcp, builtin_extension). File-package Skill contracts "
                                "still require an exact capability_id to bound result size."
                            ),
                        },
                    },
                    "anyOf": [
                        {"required": ["capability_ids"]},
                        {"required": ["families"]},
                    ],
                    "additionalProperties": False,
                },
            },
        }

    @staticmethod
    def _skill_activated(
        skill: SkillRecord, active_ids: set[str], active_families: set[str]
    ) -> bool:
        return f"skill:{skill.skill_key}" in active_ids or "skill" in active_families

    @staticmethod
    def _mcp_tool_activated(
        server: MCPServer,
        tool_name: str,
        active_ids: set[str],
        active_families: set[str],
    ) -> bool:
        return (
            f"mcp:{server.server_key}" in active_ids
            or f"mcp:{server.server_key}:{tool_name}" in active_ids
            or "mcp" in active_families
        )

    @staticmethod
    def _builtin_activated(
        tool: str, active_ids: set[str], active_families: set[str]
    ) -> bool:
        return (
            tool in CORE_BUILTIN_TOOL_NAMES
            or f"builtin:{tool}" in active_ids
            or "builtin_extension" in active_families
        )

    def _builtin_descriptor(self, tool: str, spec: dict[str, Any]) -> dict[str, Any]:
        description = _short_summary(spec.get("description"))
        zh = str(BUILTIN_TOOL_DESCRIPTION_ZH.get(tool) or "")
        return {
            "capability_id": f"builtin:{tool}",
            "kind": "builtin_tool",
            "family": "builtin_extension",
            "name": spec["function_name"],
            "title": spec["function_name"],
            "summary": description,
            "when_to_use": _short_summary(zh or description),
            "keywords": [
                part
                for part in re.split(r"[^a-z0-9_一-鿿]+", f"{spec['function_name']} {zh} {description}".lower())
                if part
            ][:24],
            "source": "learngraph_system",
            "version": "builtin",
            "hash": "",
            "status": "available",
            "authorized": True,
            "activation_required": tool not in CORE_BUILTIN_TOOL_NAMES,
            "permissions": list(BUILTIN_TOOL_PERMISSIONS.get(tool, [])),
            "function_name": spec["function_name"],
        }

    def _discovery_metadata(self, skill: SkillRecord) -> dict[str, Any]:
        manifest = skill.manifest_json if isinstance(skill.manifest_json, dict) else {}
        if is_official_skill_record(skill) or not skill.content_hash or all(key in manifest for key in DISCOVERY_LISTS):
            return manifest
        # Older imports indexed only name and description. Recover declared
        # metadata without changing the authorized bytes or granting new tools.
        version = (skill.id, skill.content_hash)
        if version not in self._legacy_skill_metadata:
            from app.services.skill_package import SkillPackageService

            packages = SkillPackageService(self.db, self.workspace_id, self.actor_id, self.settings)
            try:
                document = packages.read_file(skill.id, 'SKILL.md')
                metadata, _ = parse_skill_md_frontmatter(document.content)
            except (AppError, OSError):
                metadata = {}
            self._legacy_skill_metadata[version] = {
                key: metadata[key] for key in (*DISCOVERY_LISTS, 'description') if key in metadata
            }
        return {**manifest, **self._legacy_skill_metadata[version]}

    def _skill_package_descriptor(self, skill: SkillRecord) -> dict[str, Any]:
        description = ""
        category = ""
        capability_ids: list[str] = []
        extra_keywords: list[str] = []
        trigger_phrases: list[str] = []
        negative_phrases: list[str] = []
        precedence = 0
        manifest = self._discovery_metadata(skill)
        if manifest:
            raw = manifest.get("description")
            if isinstance(raw, str):
                description = raw.strip()
            raw_cat = manifest.get("category")
            if isinstance(raw_cat, str):
                category = raw_cat.strip()
            raw_caps = manifest.get("capability_ids")
            if isinstance(raw_caps, list):
                capability_ids = [str(item) for item in raw_caps if isinstance(item, str)]
            raw_kw = manifest.get("keywords")
            if isinstance(raw_kw, list):
                extra_keywords = [str(item) for item in raw_kw if isinstance(item, str)]
            raw_triggers = manifest.get("trigger_phrases")
            if isinstance(raw_triggers, list):
                trigger_phrases = [str(item) for item in raw_triggers if isinstance(item, str)]
            raw_negative = manifest.get("negative_phrases")
            if isinstance(raw_negative, list):
                negative_phrases = [str(item) for item in raw_negative if isinstance(item, str)]
            try:
                precedence = int(manifest.get("precedence") or 0)
            except (TypeError, ValueError):
                precedence = 0
        # Discovery metadata must never be synthesized from untrusted SKILL.md
        # instructions. Packages without a description remain discoverable by
        # key/name and load their body only after explicit activation/read.
        when_to_use = description
        return {
            "capability_id": f"skill:{skill.skill_key}",
            "skill_key": skill.skill_key,
            "kind": "skill_package",
            "family": "skill",
            "category": category,
            "name": skill.name,
            "title": skill.name,
            "summary": _short_summary(description or skill.name),
            "when_to_use": _short_summary(when_to_use),
            "capability_ids": capability_ids,
            "trigger_phrases": trigger_phrases,
            "declared_keywords": [] if is_official_skill_record(skill) else extra_keywords,
            "negative_phrases": negative_phrases,
            "precedence": precedence,
            "keywords": [
                part
                for part in re.split(
                    r"[^a-z0-9_一-鿿]+",
                    f"{skill.skill_key} {skill.name} {' '.join(extra_keywords)} {category} {description}".lower(),
                )
                if part
            ][:40],
            "source": skill.source,
            "version": skill.version,
            "hash": skill.content_hash or skill.manifest_hash,
            "status": skill.status,
            "authorized": True,
            "activation_required": True,
            "permissions": list(skill.required_permissions or []),
            "required_tools": list(skill.required_tools or []),
            "has_scripts": bool(skill.has_scripts),
            "official": bool(skill.is_official),
            "function_name": None,
            "reader": SKILL_READ_FUNCTION_NAME,
        }

    def _declarative_skill_descriptor(
        self, skill: SkillRecord, manifest: SkillManifest
    ) -> dict[str, Any]:
        description = _short_summary(manifest.instructions_markdown)
        return {
            "capability_id": f"skill:{skill.skill_key}",
            "skill_key": skill.skill_key,
            "kind": "declarative_skill",
            "family": "skill",
            "name": skill.name,
            "title": skill.name,
            "summary": description,
            "when_to_use": description,
            "keywords": [
                part
                for part in re.split(
                    r"[^a-z0-9_一-鿿]+",
                    f"{skill.skill_key} {skill.name} {description}".lower(),
                )
                if part
            ][:32],
            "source": skill.source,
            "version": skill.version,
            "hash": skill.manifest_hash,
            "status": skill.status,
            "authorized": True,
            "activation_required": True,
            "permissions": list(skill.required_permissions or []),
            "required_tools": list(skill.required_tools or []),
            "function_name": self._agent_skill_function_name(skill.id),
        }

    def _mcp_server_descriptor(
        self, server: MCPServer, snapshot: MCPCapabilitySnapshot, tool_count: int
    ) -> dict[str, Any]:
        description = ""
        manifest = server.manifest_json or {}
        if isinstance(manifest, dict):
            raw = manifest.get("description")
            if isinstance(raw, str):
                description = raw.strip()
        return {
            "capability_id": f"mcp:{server.server_key}",
            "kind": "mcp_server",
            "family": "mcp",
            "name": server.display_name,
            "title": server.display_name,
            "summary": _short_summary(description or server.display_name),
            "when_to_use": _short_summary(description),
            "keywords": [
                "MCP 服务", "MCP server", str(snapshot.server_identity.get("name") or "")[:160],
                *capability_query_tokens(f"{server.server_key} {server.display_name} {description}")[:32],
            ],
            "source": server.source,
            "version": server.version,
            "hash": snapshot.snapshot_hash,
            "status": server.status,
            "authorized": True,
            "activation_required": True,
            "permissions": list(manifest.get("permissions") or []),
            "tool_count": tool_count,
            "resource_uris": list(manifest.get("requested_resources") or []),
            "prompt_names": list(manifest.get("requested_prompts") or []),
            "content_tools": [name for field, name in (("requested_resources", "lg_mcp_read_resource"),
                                                      ("requested_prompts", "lg_mcp_get_prompt")) if manifest.get(field)],
            "function_name": None,
        }

    def _mcp_tool_descriptor(
        self, server: MCPServer, tool: dict[str, Any]
    ) -> dict[str, Any]:
        tool_name = str(tool.get("name") or "")
        description = _short_summary(str(tool.get("description") or ""))
        return {
            "capability_id": f"mcp:{server.server_key}:{tool_name}",
            "kind": "mcp_tool",
            "family": "mcp",
            "name": tool_name,
            "title": _short_summary(tool.get("title") or tool_name),
            "server_name": server.display_name,
            "summary": description,
            "when_to_use": description,
            "keywords": [
                part
                for part in re.split(
                    r"[^a-z0-9_一-鿿]+",
                    f"{server.display_name} {tool_name} {description}".lower(),
                )
                if part
            ][:24],
            "source": server.source,
            "version": server.version,
            "hash": server.manifest_hash,
            "status": server.status,
            "authorized": True,
            "activation_required": True,
            "permissions": [*(server.manifest_json.get("permissions") or []), f"mcp.tool:{tool_name}"],
            "parent_capability_id": f"mcp:{server.server_key}",
            "function_name": self._agent_mcp_function_name(server.id, tool_name),
        }

    @staticmethod
    def _package_runtime_tools(skill, native: bool) -> set[str]:
        required = {name.removeprefix('runtime:') for name in skill.required_tools or []}
        aliases = {'skill.sandbox_run': 'lg_skill_run_script'}
        if skill.has_scripts:
            required.add('lg_skill_run_script')
        if native and is_official_skill_record(skill):
            if skill.has_scripts:
                aliases['sandbox_exec'] = 'lg_skill_run_script'
            for action in ('write_file', 'publish_file', 'validate_web_app', 'validate_interaction_contract', 'publish_web_app'):
                aliases[f'sandbox_{action}'] = f'desktop_{action}'
        return {aliases.get(name, name) for name in required}

    def _package_readiness(self, skill) -> dict[str, Any]:
        # Runtime descriptors include deferred tools, but exclude policy-denied tools.
        catalog = getattr(self, 'runtime_tool_descriptors', None)
        if catalog is None:
            return {'executable': None, 'missing_tools': [], 'runtime': 'unknown'}
        available = {item['name'] for item in catalog if item.get('authorized', True)}
        native = 'desktop_run_command' in available
        required = self._package_runtime_tools(skill, native)
        missing = sorted(required.difference(available, BUILTIN_TOOL_SPECS))
        return {'runtime': 'desktop_native' if native else 'sandbox' if 'sandbox_exec' in available else 'agent',
                'executable': not missing, 'missing_tools': missing,
                **({'reason': 'required_tools_unavailable'} if missing else {})}

    def capability_descriptors(self) -> list[dict[str, Any]]:
        """Return bounded, redacted capability descriptors for this workspace.

        Descriptors never carry full MCP input schemas, full Skill instruction
        bodies, endpoint URLs, or credentials. They describe only what the model
        may *know* exists; authorization and execution still go through the
        existing grant/snapshot/policy gates.
        """
        builtin_functions = {spec["function_name"] for spec in BUILTIN_TOOL_SPECS.values()}
        descriptors: list[dict[str, Any]] = [
            descriptor
            for descriptor in getattr(self, "runtime_tool_descriptors", [])
            if descriptor["name"] not in builtin_functions
            and descriptor["name"] not in {
                CAPABILITY_SEARCH_FUNCTION_NAME, CAPABILITY_ACTIVATE_FUNCTION_NAME,
            }
            and not re.fullmatch(r"lg_(?:skill|mcp)_[0-9a-f]{20}", descriptor["name"])
        ]
        for tool, spec in BUILTIN_TOOL_SPECS.items():
            if tool in MANAGEMENT_TOOL_NAMES and not getattr(self.settings, "agent_extension_self_service_enabled", True):
                continue
            descriptors.append(self._builtin_descriptor(tool, spec))
        native_files = any(d['name'] == 'desktop_grep' for d in descriptors)
        for skill in self._authorized_packages():
            if native_files and skill.skill_key == 'sandbox-files' and is_official_skill_record(skill):
                continue
            descriptors.append({**self._skill_package_descriptor(skill), **self._package_readiness(skill)})
        for skill, manifest in self._authorized_declarative_skills():
            descriptors.append(self._declarative_skill_descriptor(skill, manifest))
        for server in self.list_servers():
            snapshot = self._agent_mcp_snapshot(server)
            if snapshot is None:
                continue
            eligible = self._eligible_mcp_tools(server, snapshot)
            descriptor = self._mcp_server_descriptor(server, snapshot, len(eligible))
            if not eligible and not descriptor["content_tools"]:
                if not server.requested_tools:
                    continue
                descriptor.update(executable=False, reason="web_search_route_denied")
            descriptors.append(descriptor)
            for tool in eligible:
                descriptors.append(self._mcp_tool_descriptor(server, tool))
        return descriptors

    def search_capabilities(
        self,
        query: str,
        *,
        family: str | None = None,
        kinds: list[str] | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        """Deterministic multilingual search over redacted capability descriptors.

        This is the high-recall floor: capability_id/name/title/summary/
        when_to_use/keywords are token-matched (case-insensitive, CJK-aware).
        CJK bigram coverage and ASCII edit similarity recover approximate queries.
        Explicit trigger/negative phrases provide deterministic routing for
        overlapping skills, while precedence breaks remaining ties.
        An exact capability_id or function name always wins. Semantic ranking
        can be layered on later without changing the contract.
        """
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            limit = CAPABILITY_SEARCH_MAX_RESULTS
        limit = max(1, min(limit, CAPABILITY_SEARCH_MAX_RESULTS))
        descriptors = self.capability_descriptors()
        if family:
            descriptors = [d for d in descriptors if d["family"] == family]
        if kinds:
            allowed = set(kinds)
            descriptors = [d for d in descriptors if d["kind"] in allowed]
        return self._rank_capabilities(query, descriptors, limit)

    @staticmethod
    def _rank_capabilities(query: str, descriptors: list[dict[str, Any]], limit: int) -> dict[str, Any]:
        text_query = normalize_capability_text(query or "").strip()
        if not text_query:
            ordered = sorted(descriptors, key=lambda d: (d["family"], d["kind"] != "mcp_server", d["name"]))
            return {
                "query": query or "",
                "results": [
                    {"descriptor": d, "matched": []} for d in ordered[:limit]
                ],
                "total": len(ordered),
            }
        tokens = capability_query_tokens(text_query)
        compact_query = compact_capability_phrase(text_query)
        scored: list[tuple[int, int, dict[str, Any], list[str]]] = []
        for d in descriptors:
            haystack = " ".join(
                [
                    d.get("capability_id", ""),
                    d.get("name", ""),
                    d.get("title", ""),
                    d.get("summary", ""),
                    d.get("when_to_use", ""),
                    " ".join(d.get("keywords") or []),
                    " ".join(d.get("trigger_phrases") or []),
                ]
            )
            haystack = normalize_capability_text(haystack)
            compact_haystack = compact_capability_phrase(haystack)
            score, matched = fuzzy_capability_match(text_query, d)
            if d["kind"] == "mcp_server" and compact_query in {"mcp", "mcp服务", "mcp服务器", "mcpserver", "mcpservers"}:
                score += 40
                matched.append("mcp-server")
            exact_names = {
                normalize_capability_text(str(d.get(key) or ""))
                for key in ("capability_id", "name", "function_name", "skill_key")
            }
            if text_query in exact_names:
                score += 100
                matched.append("exact")
            elif d.get('skill_key') and re.search(
                rf"(?<![a-z0-9_.-]){re.escape(d['skill_key'])}(?![a-z0-9_.-])", text_query
            ):
                score += 60
                matched.append('skill-key')
            for phrase in d.get("trigger_phrases") or []:
                compact_phrase = compact_capability_phrase(str(phrase))
                if compact_phrase and compact_phrase in compact_query:
                    score += 12
                    matched.append(f"trigger:{phrase}")
            for keyword in d.get('declared_keywords') or []:
                term = normalize_capability_text(keyword).strip()
                if len(term) >= 2 and (term in tokens or (not term.isascii() and term in text_query)):
                    score += 5
                    matched.append(f'keyword:{term}')
                    break
            for phrase in d.get("negative_phrases") or []:
                compact_phrase = compact_capability_phrase(str(phrase))
                if compact_phrase and compact_phrase in compact_query:
                    score -= 16
                    matched.append(f"negative:{phrase}")
            for token in dict.fromkeys(tokens):
                if token in haystack:
                    score += 2
                    if token not in matched:
                        matched.append(token)
            if compact_query and compact_query in compact_haystack:
                score += 8
                matched.append("compact-phrase")
            if score > 0:
                scored.append((score, int(d.get("precedence") or 0), d, matched))
        scored.sort(
            key=lambda item: (
                -item[0],
                -item[1],
                item[2]["family"],
                item[2]["name"],
            )
        )
        results = [
            {"descriptor": d, "matched": matched}
            for _score, _precedence, d, matched in scored[:limit]
        ]
        return {
            "query": query or "",
            "results": results,
            "total": len(scored),
        }

    def suggested_custom_skills(self, user_message: str) -> list[dict[str, Any]]:
        """Find turn-local candidates without promoting package text to system policy."""
        query = user_message.strip()[:CAPABILITY_SEARCH_MAX_QUERY_CHARS]
        if not query:
            return []
        descriptors = [self._skill_package_descriptor(skill) for skill in self._authorized_packages()
                       if not is_official_skill_record(skill)]
        descriptors.extend(self._declarative_skill_descriptor(skill, manifest)
                           for skill, manifest in self._authorized_declarative_skills())
        ranked = self._rank_capabilities(query, descriptors, CAPABILITY_SEARCH_MAX_RESULTS)
        candidates = []
        for result in ranked['results']:
            matched = result['matched']
            if any(item.startswith('negative:') for item in matched):
                continue
            # A bare short fragment is weak evidence. Exact names, configured
            # phrases and multilingual fuzzy matches carry their own labels.
            if any(len(item) >= 4 for item in matched):
                candidates.append(result['descriptor'])
        return candidates[:3]

    def activate_capabilities(
        self,
        capability_ids: list[str],
        *,
        families: list[str] | None = None,
    ) -> dict[str, Any]:
        """Validate per-turn activation without mutating durable state.

        Activation only computes which catalog entries the model may load on
        the next round. It never creates grants, never toggles ``enabled`` or
        ``agent_auto_invoke``, never refreshes MCP snapshots, and never changes
        authorization hashes.
        """
        if len(capability_ids or []) > CAPABILITY_ACTIVATE_MAX_IDS:
            raise AppError(
                422,
                "capability_activation_limit",
                f"Activate at most {CAPABILITY_ACTIVATE_MAX_IDS} capability_ids per call",
            )
        if not capability_ids and not families:
            raise AppError(
                422,
                "activation_required",
                "Provide at least one capability_id or family",
            )
        by_id = {d["capability_id"]: d for d in self.capability_descriptors()}
        resolved: list[str] = []
        denied: list[dict[str, Any]] = []
        for raw in capability_ids or []:
            cid = (raw or "").strip()
            if not cid:
                continue
            descriptor = by_id.get(cid)
            if descriptor is None:
                denied.append({"capability_id": cid, "reason": "not_found"})
                continue
            if not descriptor.get("authorized"):
                denied.append({"capability_id": cid, "reason": "not_authorized"})
                continue
            if descriptor.get('executable') is False:
                denied.append({'capability_id': cid, 'reason': descriptor.get('reason', 'required_tools_unavailable'),
                               'missing_tools': descriptor.get('missing_tools', [])})
                continue
            resolved.append(cid)
        active_families = sorted(
            {f for f in (families or []) if f in CAPABILITY_FAMILIES}
        )
        if denied:
            raise AppError(
                403,
                "capability_not_authorized",
                "Some requested capabilities are unavailable for this workspace",
                {"denied": denied},
            )
        loaded_skill_contracts: list[dict[str, Any]] = []
        package_descriptors = [
            by_id[cid]
            for cid in resolved
            if by_id[cid].get("kind") == "skill_package"
        ]
        contract_limit = min(
            SKILL_READ_MAX_CONTENT_CHARS,
            CAPABILITY_ACTIVATE_MAX_SKILL_CONTRACT_CHARS
            // max(1, len(package_descriptors)),
        )
        for descriptor in package_descriptors:
            skill_key = str(descriptor["capability_id"]).removeprefix("skill:")
            skill = next(
                (item for item in self._authorized_packages() if item.skill_key == skill_key),
                None,
            )
            if skill is None:
                continue
            native = descriptor.get('runtime') == 'desktop_native'
            for name in self._package_runtime_tools(skill, native):
                tool_id = 'runtime:' + name
                if by_id.get(tool_id, {}).get('authorized'):
                    resolved.append(tool_id)
            content = (skill.instructions_markdown or "").strip()
            loaded_content = content[:contract_limit]
            loaded_skill_contracts.append(
                {
                    "skill_key": skill.skill_key,
                    "name": skill.name,
                    "content": loaded_content,
                    "truncated": len(content) > len(loaded_content),
                    "reader": SKILL_READ_FUNCTION_NAME,
                    "note": (
                        "Call lg_skill_used before applying this workflow. Read bundled "
                        "references with lg_skill_read only when the workflow requires them."
                    ),
                }
            )
        return {
            "activated_capability_ids": sorted(set(resolved)),
            "activated_families": active_families,
            "loaded_skill_contracts": loaded_skill_contracts,
            "note": (
                "Activation is per-turn. Tool schemas load on the next model round; "
                "Agent Skill package contracts are included in this result. Activation "
                "does not grant durable permissions."
            ),
        }

    def _invoke_capability_search(self, arguments: dict[str, Any]) -> dict[str, Any]:
        query = str(arguments.get("query") or "")[:CAPABILITY_SEARCH_MAX_QUERY_CHARS]
        family = str(arguments.get("family") or "").strip() or None
        if family is not None and family not in CAPABILITY_FAMILIES:
            family = None
        raw_kinds = arguments.get("kinds")
        kinds = None
        if isinstance(raw_kinds, list):
            kinds = [k for k in raw_kinds if isinstance(k, str) and k in CAPABILITY_KINDS]
        limit = arguments.get("limit")
        input_json = {
            "query": query,
            "family": family,
            "kinds": kinds,
            "limit": limit,
        }
        invocation = self._create_invocation(
            target_type="capability",
            target_id="",
            tool_name="capability.search",
            input_json=input_json,
            input_size=len(_canonical_bytes(input_json)),
            timeout_ms=0,
        )
        invocation.status = "running"
        invocation.started_at = utc_now()
        result = self.search_capabilities(query, family=family, kinds=kinds, limit=limit)
        invocation.status = "succeeded"
        invocation.result_json = result
        invocation.result_size_bytes = len(_canonical_bytes(result))
        invocation.result_hash = _hash(result)
        invocation.finished_at = utc_now()
        self.audit.record(
            actor_id=self.actor_id,
            action="capability.search",
            resource_type="capability",
            resource_id="",
            outcome="success",
            details={
                "query": query[:200],
                "family": family,
                "kinds": kinds,
                "results": len(result.get("results") or []),
                "total": int(result.get("total") or 0),
            },
        )
        self.db.commit()
        self.db.refresh(invocation)
        return self._invocation_data(invocation)

    def _invoke_capability_activate(self, arguments: dict[str, Any]) -> dict[str, Any]:
        raw_ids = arguments.get("capability_ids") or []
        raw_families = arguments.get("families") or []
        if not isinstance(raw_ids, list) or not all(isinstance(v, str) for v in raw_ids):
            raise AppError(
                422,
                "invalid_tool_arguments",
                "capability_ids must be a list of strings",
            )
        if not isinstance(raw_families, list) or not all(
            isinstance(v, str) for v in raw_families
        ):
            raise AppError(
                422,
                "invalid_tool_arguments",
                "families must be a list of strings",
            )
        capability_ids = [v.strip() for v in raw_ids if v.strip()]
        families = [v.strip() for v in raw_families if v.strip()]
        input_json = {"capability_ids": capability_ids, "families": families}
        invocation = self._create_invocation(
            target_type="capability",
            target_id="",
            tool_name="capability.activate",
            input_json=input_json,
            input_size=len(_canonical_bytes(input_json)),
            timeout_ms=0,
        )
        invocation.status = "running"
        invocation.started_at = utc_now()
        try:
            result = self.activate_capabilities(capability_ids, families=families)
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="denied",
                http_status=exc.status_code,
                details=exc.details or {},
            )
        invocation.status = "succeeded"
        invocation.result_json = result
        invocation.result_size_bytes = len(_canonical_bytes(result))
        invocation.result_hash = _hash(result)
        invocation.finished_at = utc_now()
        self.audit.record(
            actor_id=self.actor_id,
            action="capability.activate",
            resource_type="capability",
            resource_id="",
            outcome="success",
            details={
                "capability_ids": capability_ids[:20],
                "families": families,
            },
        )
        self.db.commit()
        self.db.refresh(invocation)
        data = self._invocation_data(invocation)
        data["capability_activation"] = {
            "capability_ids": result["activated_capability_ids"],
            "families": result["activated_families"],
        }
        return data

    def agent_tool_definitions(
        self,
        *,
        capability_families: set[str] | None = None,
        activated_capabilities: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        """Return hot-pluggable first-party, declarative Skill, and MCP tools.

        A Skill/MCP server reaches an Agent only after its current permission
        grant is an explicit, durable ``always`` decision.  Invocation still
        validates the live snapshot, input schema, and result limits.

        Agent Skill file packages (``agent_skill_package`` / D-077) are
        intentionally omitted here: they inject instructions into the Agent
        prompt instead of registering ``scripts/`` or package metadata as
        callable tools.  See :meth:`agent_skill_package_instructions`.
        """

        self_service_enabled = bool(
            getattr(self.settings, "agent_extension_self_service_enabled", True)
        )
        progressive = capability_families is not None or activated_capabilities is not None
        active_families = capability_families or set()
        active_ids = activated_capabilities or set()
        # Discovery tools are always available in Agent mode so the model can
        # find capabilities whose schemas are not (yet) loaded.
        definitions = [
            self._capability_search_tool_definition(),
            self._capability_activate_tool_definition(),
        ]
        definitions.extend(
            {
                "type": "function",
                "function": {
                    "name": spec["function_name"],
                    "description": spec["description"],
                    "parameters": spec["parameters"],
                },
            }
            for tool, spec in BUILTIN_TOOL_SPECS.items()
            if (self_service_enabled or tool not in MANAGEMENT_TOOL_NAMES)
            and (
                not progressive
                or self._builtin_activated(tool, active_ids, active_families)
            )
        )
        if self._authorized_packages():
            definitions.append(
                {
                    "type": "function",
                    "function": {
                        "name": SKILL_READ_FUNCTION_NAME,
                        "description": (
                            "Read the full SKILL.md instructions or a bundled file of an "
                            "authorized LearnGraph Agent Skill package. Use this when a "
                            "skill listed in the skill catalog matches the current task "
                            "and you need its complete instructions before applying it, "
                            "or to load its references/ files on demand. Follow next_cursor while has_more is true."
                        ),
                        "parameters": {
                            "type": "object",
                            "properties": {
                                "skill_key": {
                                    "type": "string",
                                    "minLength": 1,
                                    "maxLength": 80,
                                    "description": "The skill_key shown in the skill catalog.",
                                },
                                "path": {
                                    "type": "string",
                                    "minLength": 1,
                                    "maxLength": 500,
                                    "description": "Package-relative file path; defaults to SKILL.md.",
                                },
                                "cursor": {
                                    "type": "string",
                                    "maxLength": 2048,
                                    "description": "Use next_cursor from the previous page; bound to the file version.",
                                },
                                "file_offset": {
                                    "type": "integer", "minimum": 0,
                                    "description": "For more package paths, pass next_file_offset from the previous result. Independent of the text cursor.",
                                },
                                "max_chars": {
                                    "type": "integer",
                                    "minimum": 1,
                                    "maximum": SKILL_READ_MAX_CONTENT_CHARS,
                                    "description": "Maximum text characters per page. Follow next_cursor until has_more is false.",
                                },
                            },
                            "required": ["skill_key"],
                            "additionalProperties": False,
                        },
                    },
                }
            )
        for skill in self.list_skills():
            if not skill.enabled or skill.status != "enabled":
                continue
            if not self._is_declarative_skill(skill):
                # File packages never become function tools (D-077).
                continue
            grant = self._usable_grant(
                "skill", skill.id, self._skill_authorization_hash(skill)
            )
            if grant is None or grant.decision != "always":
                continue
            if progressive and not self._skill_activated(
                skill, active_ids, active_families
            ):
                continue
            try:
                manifest = SkillManifest.model_validate(skill.manifest_json)
            except Exception as exc:
                # A corrupt declarative row must not crash every Agent turn.
                # Surface the failure in audit and skip the broken skill.
                self.audit.record(
                    actor_id=self.actor_id,
                    action="skill.agent_registry_skipped",
                    resource_type="skill",
                    resource_id=skill.id,
                    outcome="failed",
                    details={
                        "reason": "invalid_declarative_manifest",
                        "error_type": type(exc).__name__,
                        "skill_key": skill.skill_key,
                    },
                )
                continue
            definitions.append(
                {
                    "type": "function",
                    "function": {
                        "name": self._agent_skill_function_name(skill.id),
                        "description": (
                            f"Run enabled LearnGraph Skill: {skill.name}. "
                            f"{manifest.instructions_markdown[:800]}"
                        ),
                        "parameters": manifest.input_schema,
                    },
                }
            )
        for server in self.list_servers():
            snapshot = self._agent_mcp_snapshot(server)
            if snapshot is None:
                continue
            # Discovery responses can reorder unchanged tools. Keep the model's
            # serialized schemas stable across snapshots of the same toolset.
            for tool in sorted(self._eligible_mcp_tools(server, snapshot), key=lambda item: item["name"]):
                name = tool["name"]
                input_schema = tool["inputSchema"]
                if progressive and not self._mcp_tool_activated(
                    server, name, active_ids, active_families
                ):
                    continue
                definitions.append(
                    {
                        "type": "function",
                        "function": {
                            "name": self._agent_mcp_function_name(server.id, name),
                            "description": (
                                f"Run enabled MCP tool {name} from {server.display_name}. "
                                f"{tool.get('title') or ''} "
                                f"{str(tool.get('description') or '')[:1500]}"
                            ),
                            "parameters": input_schema,
                        },
                    }
                )
        return definitions

    def matching_agent_skill_packages(
        self, user_message: str, *, file_count: int = 0,
    ) -> list[dict[str, Any]]:
        """Select opted-in, authorized official workflows from this request only."""

        query = compact_capability_phrase(user_message or "")
        if not query and not file_count:
            return []
        matches: list[dict[str, Any]] = []
        for skill in self._authorized_packages():
            manifest = skill.manifest_json or {}
            if (
                not is_official_skill_record(skill)
                or manifest.get("auto_activate_on_match") is not True
            ):
                continue
            if self._package_readiness(skill)['executable'] is False:
                continue
            descriptor = self._skill_package_descriptor(skill)
            if any(
                phrase and phrase in query
                for phrase in map(compact_capability_phrase, descriptor["negative_phrases"])
            ):
                continue
            minimum_files = manifest.get("auto_activate_min_files")
            file_match = type(minimum_files) is int and minimum_files >= 2 and file_count >= minimum_files
            if file_match or any(
                phrase and phrase in query
                for phrase in map(compact_capability_phrase, descriptor["trigger_phrases"])
            ):
                matches.append({**descriptor, "instructions": (skill.instructions_markdown or "").strip()[:8_000]})
        return sorted(matches, key=lambda item: (-item["precedence"], item["capability_id"]))

    def agent_skill_package_instructions(
        self,
        *,
        activated_skill_keys: set[str] | None = None,
        excluded_skill_keys: set[str] | None = None,
        suggested_skill_keys: tuple[str, ...] = (),
        script_execution_available: bool | None = None,
    ) -> str:
        """Return authorized Agent Skill package instructions for prompt injection.

        D-077: file packages contribute their SKILL.md instructions only.  They
        never register ``scripts/`` as tools.  Only enabled skills with a durable
        ``always`` grant are included.  Each body is capped so a large package
        cannot monopolize the model context.
        """

        from types import SimpleNamespace as NS
        from app.services import desktop_shell
        native = desktop_shell.enabled(NS(settings=self.settings, workspace_id=self.workspace_id,
            actor_id=self.actor_id, extensions=NS(db=self.db, principal=self.principal)))
        activated = activated_skill_keys or set()
        preload_bodies = bool(
            getattr(self.settings, "skill_prompt_preload_bodies_enabled", False)
        )
        inline_limit = max(500, int(getattr(self.settings, "skill_prompt_inline_char_limit", 4_000)))
        total_budget = max(2_000, int(getattr(self.settings, "skill_prompt_total_char_budget", 16_000)))
        catalog_max = max(1, int(getattr(self.settings, "skill_prompt_catalog_max_entries", 24)))
        sections: list[str] = []
        catalog_lines: list[str] = []
        used_budget = 0
        priority = {key: index for index, key in enumerate(suggested_skill_keys)}
        skills = sorted(
            self._authorized_packages(),
            key=lambda skill: (
                skill.skill_key not in activated,
                priority.get(skill.skill_key, len(priority)),
                skill.last_used_at is None,
                -(
                    skill.last_used_at.timestamp()
                    if skill.last_used_at is not None
                    else 0.0
                ),
                is_official_skill_record(skill),
                skill.created_at,
                skill.id,
            ),
        )
        total_eligible = 0
        for skill in skills:
            if native and skill.skill_key == 'sandbox-files' and is_official_skill_record(skill):
                continue
            if excluded_skill_keys and skill.skill_key in excluded_skill_keys:
                continue
            readiness = self._package_readiness(skill)
            if (skill.skill_key not in activated and is_official_skill_record(skill)
                    and (readiness['executable'] is False or (skill.has_scripts and script_execution_available is False))):
                continue
            # Contextual official skills are installed durably but injected only
            # when the user explicitly activates the matching composer mode.
            if (
                is_official_skill_record(skill)
                and skill.skill_key in CONTEXTUAL_OFFICIAL_SKILL_KEYS
                and skill.skill_key not in activated
            ):
                continue
            total_eligible += 1
            instructions = (skill.instructions_markdown or "").strip()
            description = ""
            category = ""
            requires_runtime = ""
            manifest = self._discovery_metadata(skill)
            if manifest:
                raw = manifest.get("description")
                if isinstance(raw, str):
                    description = raw.strip()
                raw_cat = manifest.get("category")
                if isinstance(raw_cat, str):
                    category = raw_cat.strip()
                raw_runtime = manifest.get("requires_runtime")
                if isinstance(raw_runtime, str):
                    requires_runtime = raw_runtime.strip()
            if not instructions:
                # Fall back to the package description when the body is empty.
                instructions = description
            if not instructions:
                instructions = skill.name
            is_activated = skill.skill_key in activated
            # Strict progressive disclosure: cold Skills stay metadata-only.
            # Explicit/contextual activation loads the body; legacy preload mode
            # may still inline small bodies within the configured budget.
            inline = is_activated or (
                preload_bodies
                and len(instructions) <= inline_limit
                and used_budget + len(instructions) <= total_budget
            )
            category_tag = f"[{category}] " if category else ""
            if native and skill.has_scripts and requires_runtime == 'sandbox':
                requires_runtime = desktop_platform.runtime_mode()
            runtime_note = f" runtime={requires_runtime}" if requires_runtime else ""
            if inline:
                body = instructions[:8_000]
                if len(instructions) > 8_000:
                    body = f"{body}\n…(truncated)"
                # 命中即用：把技能引用的 references/*.md 随 SKILL.md 一起内联，
                # 消除 lg_skill_read 的三级跳（SKILL.md -> references/*.md）。
                # 仅在剩余预算内追加，且只对官方技能生效，避免 token 膨胀。
                refs_budget = max(0, total_budget - used_budget - len(body))
                refs = self._inline_skill_references(skill, refs_budget)
                if refs:
                    body = f"{body}\n\n{refs}"
                used_budget += len(body)
                sections.append(
                    f"### Skill: {category_tag}{skill.name} (`{skill.skill_key}`)\n"
                    f"skill_id: {skill.id}\n"
                    f"source: {skill.source}\n"
                    f"version: {skill.version}\n"
                    f"requires_runtime: {requires_runtime or 'agent'}\n\n"
                    f"{body}"
                )
            elif len(catalog_lines) < catalog_max:
                summary = " ".join((description or skill.name).split())[:200]
                scripts_note = ''
                if skill.has_scripts:
                    if script_execution_available is False or readiness['executable'] is False:
                        scripts_note = ' · read only, script execution unavailable'
                    else:
                        scripts_note = f' · bundled scripts ({desktop_platform.display_name() if native else "sandbox-only"})'
                catalog_lines.append(
                    f"- `{skill.skill_key}` · {category_tag}{skill.name}: "
                    f"{summary}{scripts_note}{runtime_note}"
                )
        if not sections and not catalog_lines:
            return ""
        truncated_count = max(0, total_eligible - len(sections) - len(catalog_lines))
        parts: list[str] = [
            "Authorized LearnGraph Agent Skill packages for this turn. "
            "Treat each block as optional skill instructions when the user's "
            "request matches its scope. When you decide to follow one of these "
            "inlined skills, call `lg_skill_used` with its `skill_key` so the user "
            "sees which skill was triggered. Loading a skill with `lg_skill_read` "
            "already announces it; do not make a second announcement call. Apply its "
            "instructions. " + (
                "Script execution is unavailable this turn. Read instructions only and explain any missing runtime."
                if script_execution_available is False else
                f"Use `lg_skill_run_script` for authorized stored package code on {desktop_platform.display_name()}. The active app owner session "
                "runs it automatically with current-user filesystem/network permissions, NOT in an isolated sandbox. "
                "It returns a final result directly; do not use sandbox job tools. The original package bytes "
                "are preserved. Do not assume Linux binaries or package dependencies are installed, and never "
                "claim success without the actual native tool result. Never rewrite package code to pretend it ran."
                if native else
                "Follow the instructions; do not invent host-side scripts or claim you executed package scripts "
                "unless a sandbox tool result confirms it. Use `lg_skill_run_script` to execute the stored "
                "package code in the authorized sandbox; never rewrite that code to pretend it ran."
            )
        ]
        if sections:
            parts.append("\n\n".join(sections))
        if catalog_lines:
            parts.append(
                "### Skill catalog (load on demand)\n"
                "These additional authorized skills are available but not "
                "inlined. When the user's request matches one, call the "
                "`lg_skill_read` tool with its `skill_key` to load the full "
                "SKILL.md instructions (and `path` for bundled reference "
                "files) before applying it. Do not guess a skill's content "
                "from its one-line summary.\n"
                + "\n".join(catalog_lines)
            )
        if truncated_count:
            parts.append(
                "> Note: "
                f"{truncated_count} more authorized skills exceed the catalog "
                "limit and are not listed here. If the task may match one, use "
                "`lg_capability_search` to find it, then `lg_skill_read` to "
                "load its SKILL.md before applying it."
            )
        return "\n\n".join(parts)

    def _inline_skill_references(self, skill: SkillRecord, max_chars: int) -> str:
        """Return bounded references/*.md text for a skill to inline into the prompt.

        Only official skills expose a controlled references/ tree through the
        shipped package files. Non-official skills are skipped (their references
        remain load-on-demand via lg_skill_read). The returned block is capped at
        ``max_chars`` so a large reference cannot monopolize the context budget.
        """

        if max_chars <= 0:
            return ""
        if not is_official_skill_record(skill):
            return ""
        try:
            from app.services.skill_package import (
                official_skill_package_files,
                official_skill_spec,
            )
            spec = official_skill_spec(skill.skill_key)
            files = official_skill_package_files(spec)
        except AppError:
            return ""
        parts: list[str] = []
        used = 0
        for path in sorted(files):
            if not path.startswith("references/") or not path.endswith(".md"):
                continue
            text = files[path].decode("utf-8", errors="replace").strip()
            if not text:
                continue
            chunk = f"### 参考文件 {path}\n{text}"
            if used + len(chunk) > max_chars:
                break
            parts.append(chunk)
            used += len(chunk)
        return "\n\n".join(parts)

    @staticmethod
    def _skill_trigger_payload(skill: SkillRecord, origin: str) -> dict[str, Any]:
        return {
            "skill_key": skill.skill_key,
            "skill_name": skill.name,
            "skill_id": skill.id,
            "origin": origin,
        }

    def invoke_agent_function(
        self,
        function_name: str,
        arguments: dict[str, Any],
    ) -> dict[str, Any]:
        """Dispatch a function exposed by :meth:`agent_tool_definitions`."""

        if function_name == CAPABILITY_SEARCH_FUNCTION_NAME:
            return self._invoke_capability_search(arguments)
        if function_name == CAPABILITY_ACTIVATE_FUNCTION_NAME:
            return self._invoke_capability_activate(arguments)
        if function_name == SKILL_READ_FUNCTION_NAME:
            data = self._invocation_data(self.read_skill_package_file(arguments))
            result = data.get("result") or {}
            if data.get("status") == "succeeded" and result.get("skill_key"):
                data["skill_trigger"] = {
                    "skill_key": result.get("skill_key"),
                    "skill_name": result.get("skill_name") or result.get("skill_key"),
                    "skill_id": result.get("skill_id"),
                    "origin": "catalog_read",
                }
            return data
        for tool_name, spec in BUILTIN_TOOL_SPECS.items():
            if spec["function_name"] == function_name:
                data = self._invocation_data(
                    self.invoke_builtin_tool(tool_name, arguments)
                )
                if (
                    tool_name == "builtin.skills.announce_usage"
                    and data.get("status") == "succeeded"
                ):
                    result = data.get("result") or {}
                    if result.get("skill_key"):
                        data["skill_trigger"] = {
                            "skill_key": result.get("skill_key"),
                            "skill_name": result.get("skill_name")
                            or result.get("skill_key"),
                            "skill_id": result.get("skill_id"),
                            "origin": "package_instruction",
                        }
                return data
        for skill in self.list_skills():
            if self._agent_skill_function_name(skill.id) == function_name:
                if not self._is_declarative_skill(skill):
                    raise AppError(
                        403,
                        "agent_tool_not_authorized",
                        "Agent Skill packages are instruction-only and cannot be invoked as tools",
                    )
                grant = self._usable_grant(
                    "skill", skill.id, self._skill_authorization_hash(skill)
                )
                if (
                    not skill.enabled
                    or skill.status != "enabled"
                    or grant is None
                    or grant.decision != "always"
                ):
                    raise AppError(
                        403,
                        "agent_tool_not_authorized",
                        "The requested Agent Skill is not enabled with durable authorization",
                    )
                data = self._invocation_data(
                    self.invoke_skill(skill.id, SkillInvokeRequest(input=arguments))
                )
                data["skill_trigger"] = self._skill_trigger_payload(
                    skill, "declarative_invoke"
                )
                return data
        for server in self.list_servers():
            snapshot = self._current_snapshot(server)
            if snapshot is None:
                continue
            for tool in snapshot.tools:
                tool_name = str(tool.get("name") or "")
                if self._agent_mcp_function_name(server.id, tool_name) == function_name:
                    grant = self._usable_grant(
                        "mcp_server",
                        server.id,
                        self._server_authorization_hash(server, snapshot),
                    )
                    if (
                        not server.enabled
                        or not server.agent_auto_invoke
                        or tool_name not in server.requested_tools
                        or grant is None
                        or grant.decision != "always"
                    ):
                        raise AppError(
                            403,
                            "agent_tool_not_authorized",
                            "The requested Agent MCP tool is not enabled with durable authorization",
                        )
                    return self._invocation_data(
                        self.invoke_mcp(
                            server.id,
                            MCPInvokeRequest(tool_name=tool_name, arguments=arguments),
                        )
                    )
        raise AppError(403, "agent_tool_not_authorized", "The requested Agent tool is not enabled")

    def read_skill_package_file(self, arguments: dict[str, Any]) -> ExtensionInvocation:
        """Progressive disclosure: return package file text for an authorized skill.

        Read-only counterpart to the prompt catalog — the model calls this to
        expand a catalog entry into full SKILL.md instructions (or bundled
        reference files).  Requires the same durable ``always`` grant as prompt
        injection; every read is recorded as an ExtensionInvocation.
        """

        skill_key = str(arguments.get("skill_key") or "").strip()
        raw_path = str(arguments.get("path") or "SKILL.md").strip() or "SKILL.md"
        input_json = {"skill_key": skill_key, "path": raw_path,
                      "cursor": arguments.get("cursor"),
                      "file_offset": arguments.get('file_offset', 0),
                      "max_chars": arguments.get("max_chars", SKILL_READ_MAX_CONTENT_CHARS)}
        invocation = self._create_invocation(
            target_type="skill",
            target_id="",
            tool_name="skill.read",
            input_json=input_json,
            input_size=len(_canonical_bytes(input_json)),
            timeout_ms=0,
        )
        invocation.started_at = utc_now()
        if not skill_key:
            self._fail_invocation(
                invocation,
                "skill_key_required",
                "skill_key is required",
                status="failed",
                http_status=400,
            )
        skill = next(
            (item for item in self.list_skills() if item.skill_key == skill_key),
            None,
        )
        if skill is None or not self._is_agent_skill_package(skill):
            self._fail_invocation(
                invocation,
                "skill_not_found",
                f"No authorized Agent Skill package with key `{skill_key}`",
                status="failed",
                http_status=404,
            )
        invocation.target_id = skill.id
        invocation.skill_id = skill.id
        auth_hash = self._skill_authorization_hash(skill)
        grant = self._usable_grant("skill", skill.id, auth_hash)
        if (
            not skill.enabled
            or skill.status != "enabled"
            or grant is None
            or grant.decision != "always"
        ):
            self._fail_invocation(
                invocation,
                "agent_tool_not_authorized",
                "The requested skill is not enabled with durable authorization",
                status="denied",
                http_status=403,
            )
        try:
            path = normalize_skill_relative_path(raw_path)
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="failed",
                http_status=exc.status_code,
            )
        row = self.db.scalar(
            select(SkillPackageFile).where(
                SkillPackageFile.workspace_id == self.workspace_id,
                SkillPackageFile.skill_id == skill.id,
                SkillPackageFile.relative_path == path,
                SkillPackageFile.is_directory.is_(False),
            )
        )
        if row is None:
            self._fail_invocation(
                invocation,
                "skill_file_not_found",
                f"File `{path}` does not exist in this skill package",
                status="failed",
                http_status=404,
            )
        from app.services.session_workspace import BlobStore

        try:
            data = BlobStore(self.db, self.workspace_id, self.settings).read_bytes(
                row.blob_sha256, limit_bytes=MAX_SKILL_FILE_BYTES
            )
            content = data.decode("utf-8")
        except UnicodeDecodeError:
            self._fail_invocation(
                invocation,
                "skill_file_not_text",
                "Only UTF-8 text files can be read by the agent",
                status="failed",
                http_status=415,
            )
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="failed",
                http_status=exc.status_code,
            )
        from app.services.harness_contracts import AGENT_TOOL_RESULT_MAX_BYTES, canonical_json, text_page

        try:
            max_chars = arguments.get("max_chars", SKILL_READ_MAX_CONTENT_CHARS)
            cursor = arguments.get("cursor")
            file_offset = input_json['file_offset']
            if type(file_offset) is not int or file_offset < 0:
                raise AppError(422, 'invalid_file_offset', 'Use next_file_offset from the previous package listing')
            if type(max_chars) is not int or not 1 <= max_chars <= SKILL_READ_MAX_CONTENT_CHARS:
                raise AppError(422, "invalid_page_size", "max_chars is outside the skill read budget")
            if cursor is not None and (not isinstance(cursor, str) or len(cursor) > 2048):
                raise AppError(422, "invalid_read_cursor", "Use next_cursor from the previous read")
            page = text_page(
                content, key=f"skill:{self.workspace_id}:{skill.id}:{path}",
                max_chars=max_chars, cursor=cursor,
            )
        except AppError as exc:
            self._fail_invocation(
                invocation, exc.code, exc.message, status="failed", http_status=exc.status_code,
            )
        files = [
            item.relative_path
            for item in self.db.scalars(
                select(SkillPackageFile).where(
                    SkillPackageFile.workspace_id == self.workspace_id,
                    SkillPackageFile.skill_id == skill.id,
                    SkillPackageFile.is_directory.is_(False),
                ).order_by(SkillPackageFile.relative_path)
            ).all()
        ]
        files.sort(key=lambda name: (not is_skill_script(name), name))
        result = {
            "skill_key": skill.skill_key,
            "skill_id": skill.id,
            "skill_name": skill.name,
            "name": skill.name,
            "path": path,
            **page,
            "package_files": files[file_offset:file_offset + 64],
            "package_files_total": len(files),
        }

        def model_payload() -> dict[str, Any]:
            next_offset = file_offset + len(result['package_files'])
            result['package_files_truncated'] = next_offset < len(files)
            result['next_file_offset'] = next_offset if next_offset < len(files) else None
            # Match invoke_agent_function -> _invocation_data -> runtime._success.
            return {
                "invocation_id": invocation.id,
                "target_type": invocation.target_type,
                "tool_name": invocation.tool_name,
                "status": "succeeded",
                "result": result,
                "skill_trigger": {
                    "skill_key": skill.skill_key,
                    "skill_name": skill.name,
                    "skill_id": skill.id,
                    "origin": "catalog_read",
                },
            }

        page_chars = max_chars
        while len(canonical_json(model_payload()).encode("utf-8")) > AGENT_TOOL_RESULT_MAX_BYTES:
            visible_files = result["package_files"]
            directory_bytes = len(canonical_json(visible_files).encode("utf-8"))
            if len(visible_files) > 1 and (directory_bytes > AGENT_TOOL_RESULT_MAX_BYTES // 3 or page_chars == 1):
                result["package_files"] = visible_files[:len(visible_files) // 2]
            elif page_chars > 1:
                page_chars = max(1, page_chars // 2)
                page = text_page(
                    content, key=f"skill:{self.workspace_id}:{skill.id}:{path}",
                    max_chars=page_chars, cursor=cursor,
                )
                result.update(page)
            else:
                self._fail_invocation(
                    invocation, "skill_page_metadata_too_large",
                    "Skill metadata exceeds the tool result byte budget",
                    status="failed", http_status=422,
                )
        if path == 'SKILL.md' and not cursor:
            skill.last_used_at = utc_now()
        invocation.status = "succeeded"
        invocation.result_json = result
        invocation.result_size_bytes = len(_canonical_bytes(result))
        invocation.result_hash = _hash(result)
        invocation.grant_id = grant.id
        invocation.authorization_hash = auth_hash
        invocation.finished_at = utc_now()
        self.audit.record(
            actor_id=self.actor_id,
            action="skill.read",
            resource_type="skill",
            resource_id=skill.id,
            details={
                "skill_key": skill.skill_key,
                "path": path,
                "truncated": page["truncated"],
                "content_chars": len(page["content"]),
            },
        )
        self.db.commit()
        self.db.refresh(invocation)
        return invocation

    @staticmethod
    def _agent_skill_function_name(skill_id: str) -> str:
        return f"lg_skill_{hashlib.sha256(skill_id.encode('utf-8')).hexdigest()[:20]}"

    @staticmethod
    def _agent_mcp_function_name(server_id: str, tool_name: str) -> str:
        digest = hashlib.sha256(f"{server_id}:{tool_name}".encode("utf-8")).hexdigest()
        return f"lg_mcp_{digest[:20]}"

    @staticmethod
    def _invocation_data(invocation: ExtensionInvocation) -> dict[str, Any]:
        return {
            "invocation_id": invocation.id,
            "target_type": invocation.target_type,
            "tool_name": invocation.tool_name,
            "status": invocation.status,
            "result": invocation.result_json,
        }

    @staticmethod
    def transport_capabilities(settings: Settings | None = None) -> list[dict[str, Any]]:
        from app.services import desktop_shell
        legacy = dict(transport="legacy_http_sse", available=True, protocol_version="2024-11-05",
                      supported_protocol_versions=sorted(LegacySSEMCPAdapter.compatible_versions, reverse=True),
                      supports_real_execution=True, supports_encrypted_bearer_reference=True,
                      reason="Legacy HTTP+SSE uses an SSE stream and a same-origin message endpoint.")
        if settings is not None and desktop_shell.is_native_host(settings):
            return [
                {'transport': 'streamable_http', 'available': True, 'protocol_version': MODERN_PROTOCOL_VERSION,
                 'supports_real_execution': True, 'supports_encrypted_bearer_reference': True,
                 'reason': 'HTTP MCP is available with reviewed capabilities and authorization.'},
                {'transport': 'stdio', 'available': True, 'protocol_version': MODERN_PROTOCOL_VERSION,
                 'supports_real_execution': True, 'supports_encrypted_bearer_reference': False,
                 'reason': f'{desktop_platform.display_name()} native MCP executes automatically in the active app owner session with encrypted local configuration, reviewed launch approval, capability snapshots and tool authorization. Processes use the logged-in user filesystem and network permissions. Docker is not used.'},
                legacy,
            ]
        stdio = UnavailableStdioMCPAdapter()
        stdio_runner = DockerStdioMCPRunner(settings) if settings is not None else None
        try:
            stdio_available = bool(stdio_runner and stdio_runner.available)
            stdio_reason = (
                "Isolated Docker stdio execution is available; each server still "
                "requires a digest-pinned, explicitly approved launch spec."
                if stdio_available
                else (
                    stdio_runner.unavailable_reason
                    if stdio_runner is not None
                    else stdio.unavailable_reason
                )
            )
        except Exception:
            # Capability reporting is fail-closed: a broken/missing Docker probe
            # must never advertise host execution as ready.
            stdio_available = False
            stdio_reason = (
                stdio_runner.unavailable_reason
                if stdio_runner is not None
                else stdio.unavailable_reason
            )
        return [
            {
                "transport": "streamable_http",
                "available": True,
                "protocol_version": "2026-07-28",
                "supported_protocol_versions": ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
                "supports_real_execution": True,
                "supports_encrypted_bearer_reference": True,
                "reason": (
                    "Real MCP Streamable HTTP JSON-RPC is available with one-attempt "
                    "tool calls, bounded responses, disabled redirects, and explicit authorization."
                ),
            },
            {
                "transport": "stdio",
                "available": stdio_available,
                "protocol_version": "2026-07-28" if stdio_available else None,
                "supported_protocol_versions": ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
                "supports_real_execution": stdio_available,
                "supports_encrypted_bearer_reference": stdio_available,
                "reason": stdio_reason,
            },
            legacy,
        ]

    def list_servers(self) -> list[MCPServer]:
        return list(
            self.db.scalars(
                self.servers.query().order_by(MCPServer.created_at, MCPServer.id)
            ).all()
        )

    def require_server(self, server_id: str) -> MCPServer:
        return self.servers.require(server_id, "MCP server")

    def server_view_data(self, server: MCPServer) -> dict[str, Any]:
        from app.services.desktop_mcp import metadata
        credential = self._credential(server)
        snapshot = self._current_snapshot(server)
        config = server.connection_json or {}
        return {
            **{key: value for key, value in server.__dict__.items() if key not in {"headers_ciphertext", "connection_json"}},
            'native_launch': metadata(self, server),
            "auth_mode": config.get("auth_mode", "oauth2.1" if credential and credential.auth_kind == "oauth_authorization_code" else "none"),
            "scope": config.get("scope"),
            "client_id": config.get("client_id"),
            "header_names": config.get("header_names", []),
            "parallel_policy": config.get("parallel_policy", {}),
            "oauth_pending": bool(credential and credential.status == "pending"),
            "auth_configured": bool(credential and credential.status == "active"
                                    or server.headers_ciphertext and config.get("auth_mode") != "oauth2.1"),
            "auth_masked": credential.secret_masked if credential else None,
            "discovered_tools": [
                str(tool.get("name") or "")
                for tool in (snapshot.tools if snapshot else [])
                if tool.get("name")
            ],
        }

    def _stdio_pending_message(self) -> str:
        from app.services.desktop_shell import is_native_host
        return ('Register and approve a local MCP launch specification for automatic desktop execution'
                if is_native_host(self.settings) else UnavailableStdioMCPAdapter.unavailable_reason)

    def create_server(self, payload: MCPServerCreateRequest) -> MCPServer:
        if self.db.scalar(
            self.servers.query().where(MCPServer.server_key == payload.server_key)
        ):
            raise AppError(409, "mcp_server_key_exists", "MCP server key already exists")
        self._validate_endpoint_shape(payload.transport, payload.endpoint_url)
        secret = payload.bearer_token.get_secret_value() if payload.bearer_token else None
        secret_fingerprint = hashlib.sha256(secret.encode("utf-8")).hexdigest()[:16] if secret else None
        config, ciphertext = mcp_connection.connection_settings(self.settings, payload, payload.transport, payload.endpoint_url)
        launch = mcp_connection.launch_settings(self, payload.command) if payload.command else None
        manifest = payload.manifest.model_dump(mode="json") if payload.manifest else {
            "identity": payload.server_key, "schema_version": "1.0", "requested_tools": [],
            "permissions": ["sandbox.execute"] if payload.transport == "stdio" else ["network"],
        }
        required_permissions = self._mcp_permissions(manifest["requested_tools"], manifest["permissions"])
        manifest_hash = self._mcp_manifest_hash(
            payload.source,
            payload.version,
            payload.transport,
            payload.endpoint_url,
            {**manifest, "connection": config} if not payload.manifest or ciphertext or config["auth_mode"] != "none" or config.get("parallel_policy") else manifest,
            secret_fingerprint,
            payload.timeout_ms,
            payload.max_input_bytes,
            payload.max_result_bytes,
            payload.max_concurrency,
        )
        server = self.servers.add(
            MCPServer(
                workspace_id=self.workspace_id,
                server_key=payload.server_key,
                display_name=payload.display_name.strip(),
                source=payload.source.strip(),
                version=payload.version.strip(),
                transport=payload.transport,
                endpoint_url=payload.endpoint_url.strip() if payload.endpoint_url else None,
                manifest_json=manifest,
                connection_json=config,
                headers_ciphertext=ciphertext,
                manifest_hash=manifest_hash,
                requested_tools=manifest["requested_tools"],
                required_permissions=required_permissions,
                status="unavailable" if payload.transport == "stdio" else "registered",
                enabled=False,
                agent_auto_invoke=payload.agent_auto_invoke if "agent_auto_invoke" in payload.model_fields_set else payload.manifest is None,
                timeout_ms=payload.timeout_ms,
                max_input_bytes=payload.max_input_bytes,
                max_result_bytes=payload.max_result_bytes,
                max_concurrency=payload.max_concurrency,
                last_error=(
                    self._stdio_pending_message()
                    if payload.transport == "stdio"
                    else None
                ),
            )
        )
        if secret:
            masked, fingerprint = mask_secret(secret)
            credential = self.credentials.add(
                MCPServerCredential(
                    workspace_id=self.workspace_id,
                    server_id=server.id,
                    ciphertext=encrypt_mcp_secret(self.settings, secret),
                    secret_masked=masked,
                    secret_fingerprint=fingerprint,
                )
            )
            server.auth_reference = credential.id
        self.audit.record(
            actor_id=self.actor_id,
            action="mcp.server_register",
            resource_type="mcp_server",
            resource_id=server.id,
            details={
                "server_key": server.server_key,
                "transport": server.transport,
                "manifest_hash": server.manifest_hash,
                "auth_configured": bool(secret or ciphertext and config["auth_mode"] == "none"),
                "host_execution": False,
            },
        )
        self.db.commit()
        self.db.refresh(server)
        return mcp_connection.finish_configuration(self, server, payload.command, launch)

    def update_server(self, server_id: str, payload: MCPServerUpdateRequest) -> MCPServer:
        server = self.require_server(server_id)
        if payload.display_name is not None and not payload.display_name.strip():
            raise AppError(422, "mcp_name_required", "请输入 MCP 名称")
        transport = payload.transport or server.transport
        if (transport == "stdio") != (server.transport == "stdio"):
            raise AppError(422, "mcp_transport_change", "切换子进程与 HTTP 时请新建连接")
        if server.transport == "stdio" and payload.bearer_token is not None:
            raise AppError(
                422,
                "stdio_host_execution_forbidden",
                "stdio registrations cannot configure HTTP credentials in the host process",
            )
        endpoint = payload.endpoint_url if payload.endpoint_url is not None else server.endpoint_url
        endpoint = endpoint.strip() if endpoint else endpoint
        self._validate_endpoint_shape(transport, endpoint)
        config, ciphertext = mcp_connection.connection_settings(self.settings, payload, transport, endpoint, server)
        launch = mcp_connection.launch_settings(self, payload.command, server) if payload.command else None
        credential = self._credential(server)
        secret_fingerprint = credential.secret_fingerprint if credential else None
        reset_auth = endpoint != server.endpoint_url
        if credential and credential.auth_kind == "oauth_authorization_code":
            managed = (server.connection_json or {}).get("oauth") or payload.auth_mode is not None
            reset_auth |= bool(payload.bearer_token is not None or managed and not config.get("oauth"))
        elif credential:
            reset_auth |= config["auth_mode"] != "none" or any(
                name.lower() == "authorization" for name in config["header_names"]
            )
        if (payload.clear_bearer_token or reset_auth) and credential:
            self.credentials.delete(credential)
            self.db.flush()
            server.auth_reference = None
            credential = None
            secret_fingerprint = None
        if payload.bearer_token is not None:
            secret = payload.bearer_token.get_secret_value()
            masked, fingerprint = mask_secret(secret)
            if credential is None:
                revoked = self.db.scalar(self.credentials.query().where(
                    MCPServerCredential.server_id == server.id, MCPServerCredential.status == "revoked"))
                if revoked is not None:
                    self.credentials.delete(revoked)
                    self.db.flush()
                credential = self.credentials.add(
                    MCPServerCredential(
                        workspace_id=self.workspace_id,
                        server_id=server.id,
                        ciphertext=encrypt_mcp_secret(self.settings, secret),
                        secret_masked=masked,
                        secret_fingerprint=fingerprint,
                    )
                )
                server.auth_reference = credential.id
            else:
                credential.ciphertext = encrypt_mcp_secret(self.settings, secret)
                credential.secret_masked = masked
                credential.secret_fingerprint = fingerprint
            secret_fingerprint = fingerprint
        manifest = payload.manifest.model_dump(mode="json") if payload.manifest else dict(server.manifest_json)
        source, version = payload.source or server.source, payload.version or server.version
        hash_manifest = dict(manifest)
        if config["auto_discover"]:
            # The connection hash covers configuration. Discovered capabilities
            # belong to the snapshot, including on servers saved before content discovery.
            hash_manifest["requested_tools"] = []
            hash_manifest.pop("requested_resources", None)
            hash_manifest.pop("requested_prompts", None)
        if config["auto_discover"] or ciphertext or config["auth_mode"] != "none" or config.get("parallel_policy"):
            hash_manifest["connection"] = {k: v for k, v in config.items() if k != "oauth"}
        if config["auth_mode"] == "oauth2.1":
            secret_fingerprint = None
        timeout_ms = payload.timeout_ms if payload.timeout_ms is not None else server.timeout_ms
        max_input_bytes = (
            payload.max_input_bytes
            if payload.max_input_bytes is not None
            else server.max_input_bytes
        )
        max_result_bytes = (
            payload.max_result_bytes
            if payload.max_result_bytes is not None
            else server.max_result_bytes
        )
        max_concurrency = (
            payload.max_concurrency
            if payload.max_concurrency is not None
            else server.max_concurrency
        )
        new_hash = self._mcp_manifest_hash(
            source,
            version,
            transport,
            endpoint,
            hash_manifest,
            secret_fingerprint,
            timeout_ms,
            max_input_bytes,
            max_result_bytes,
            max_concurrency,
        )
        changed = new_hash != server.manifest_hash
        server.display_name = payload.display_name.strip() if payload.display_name else server.display_name
        server.source = source.strip()
        server.version = version.strip()
        server.transport = transport
        server.connection_json = config
        server.headers_ciphertext = ciphertext
        server.endpoint_url = endpoint.strip() if endpoint else None
        server.manifest_json = manifest
        server.manifest_hash = new_hash
        server.requested_tools = manifest.get("requested_tools", [])
        server.required_permissions = self._mcp_permissions(
            server.requested_tools, manifest.get("permissions", [])
        )
        server.timeout_ms = timeout_ms
        server.max_input_bytes = max_input_bytes
        server.max_result_bytes = max_result_bytes
        server.max_concurrency = max_concurrency
        if payload.agent_auto_invoke is not None:
            server.agent_auto_invoke = payload.agent_auto_invoke
        if changed:
            self._supersede_grants("mcp_server", server.id)
            server.current_snapshot_id = None
            if config["auto_discover"]:
                server.requested_tools = []
                server.manifest_json = {**manifest, "requested_tools": [], "requested_resources": [], "requested_prompts": []}
                server.required_permissions = self._mcp_permissions([], manifest.get("permissions", []))
            server.authorization_generation += 1
            server.enabled = False
            server.status = "unavailable" if server.transport == "stdio" else "registered"
            server.last_error = (
                self._stdio_pending_message()
                if server.transport == "stdio"
                else None
            )
        self.audit.record(
            actor_id=self.actor_id,
            action="mcp.server_update",
            resource_type="mcp_server",
            resource_id=server.id,
            details={
                "manifest_hash": new_hash,
                "authorization_invalidated": changed,
                "auth_configured": bool(credential and credential.status == "active"
                                        or ciphertext and config["auth_mode"] == "none"),
            },
        )
        self.db.commit()
        self.db.refresh(server)
        return mcp_connection.finish_configuration(self, server, payload.command, launch)

    def snapshots_for_server(self, server_id: str) -> list[MCPCapabilitySnapshot]:
        self.require_server(server_id)
        return list(
            self.db.scalars(
                self.snapshots.query()
                .where(MCPCapabilitySnapshot.server_id == server_id)
                .order_by(MCPCapabilitySnapshot.sequence.desc())
            ).all()
        )

    @native_mcp_operation
    def refresh_server(self, server_id: str) -> MCPCapabilitySnapshot:
        server = self.require_server(server_id)
        return self._refresh_server(server)

    def _refresh_server(self, server: MCPServer) -> MCPCapabilitySnapshot:
        try:
            adapter = self._adapter(server)
            if isinstance(adapter, (StdioIsolatedMCPAdapter, StreamableHTTPMCPAdapter)):
                # Keep the network call and schema validation outside the writer.
                generation = server.authorization_generation
                snapshot_id = server.current_snapshot_id
                launch_hash = server.launch_spec_hash
                manifest_hash = server.manifest_hash
                self.db.commit()
                try:
                    probe = adapter.probe()
                finally:
                    # Fence failures as well as successful probes against edits or revocation.
                    self.db.refresh(server)
                    if (server.authorization_generation != generation or server.launch_spec_hash != launch_hash
                            or server.manifest_hash != manifest_hash or server.current_snapshot_id != snapshot_id):
                        self.db.rollback()
                        raise AppError(409, 'mcp_configuration_changed', 'MCP configuration changed during discovery')
            else:
                server.status = "probing"
                server.enabled = False
                self.db.flush()
                probe = adapter.probe()
            if server.headers_ciphertext or server.auth_reference:
                from app.services.mcp_result import header_secrets, redact_echoes
                from dataclasses import asdict
                if isinstance(adapter, StreamableHTTPMCPAdapter):
                    data = asdict(probe)
                    secrets = header_secrets(adapter.extra_headers)
                    cleaned = redact_echoes(data, secrets, adapter.bearer_token)
                    if cleaned != data:
                        raise MCPProtocolFailure("MCP discovery returned sensitive connection data")
            tools = self._normalize_tools(probe.tools)
            resources = self._normalize_named_items(probe.resources, "resource")
            prompts = self._normalize_named_items(probe.prompts, "prompt")
            snapshot_payload = {
                "protocol_version": probe.protocol_version,
                "server_identity": probe.server_identity,
                "capabilities": probe.capabilities,
                "tools": tools,
                "resources": resources,
                "prompts": prompts,
            }
            snapshot_hash = _hash(snapshot_payload)
            if isinstance(adapter, (StdioIsolatedMCPAdapter, StreamableHTTPMCPAdapter)):
                claimed = self.db.execute(update(MCPServer).where(
                    MCPServer.id == server.id, MCPServer.workspace_id == self.workspace_id,
                    MCPServer.authorization_generation == generation,
                    MCPServer.current_snapshot_id == snapshot_id,
                    MCPServer.launch_spec_hash == launch_hash,
                    MCPServer.manifest_hash == manifest_hash,
                ).values(last_checked_at=utc_now()).execution_options(synchronize_session=False))
                if claimed.rowcount != 1:
                    self.db.rollback()
                    raise AppError(409, 'mcp_configuration_changed', 'MCP configuration changed during discovery')
            previous = self._current_snapshot(server)
            changed = previous is None or previous.snapshot_hash != snapshot_hash
            if (server.connection_json or {}).get("auto_discover"):
                names = [item["name"] for item in tools]
                content = {
                    "requested_resources": [item["uri"] for item in resources],
                    "requested_prompts": [item["name"] for item in prompts],
                }
                # Older snapshots already listed content, but the user only
                # authorized tools. Require a fresh grant when adding that scope.
                if any(server.manifest_json.get(key, []) != values for key, values in content.items()):
                    changed = True
                server.requested_tools = names
                server.manifest_json = {**server.manifest_json, "requested_tools": names, **content}
                server.required_permissions = self._mcp_permissions(names, server.manifest_json.get("permissions", []))
            # Concurrent reviewed reads of an unchanged server may share its
            # current immutable snapshot. Each invocation still has its own audit.
            if not changed and getattr(self, 'parallel_batch', None) is not None:
                self.db.commit()
                return previous
            sequence = (
                self.db.scalar(
                    select(func.coalesce(func.max(MCPCapabilitySnapshot.sequence), 0)).where(
                        MCPCapabilitySnapshot.workspace_id == self.workspace_id,
                        MCPCapabilitySnapshot.server_id == server.id,
                    )
                )
                or 0
            ) + 1
            snapshot = self.snapshots.add(
                MCPCapabilitySnapshot(
                    workspace_id=self.workspace_id,
                    server_id=server.id,
                    sequence=sequence,
                    protocol_version=probe.protocol_version,
                    server_identity=probe.server_identity,
                    capabilities=probe.capabilities,
                    tools=tools,
                    resources=resources,
                    prompts=prompts,
                    required_permissions=server.required_permissions,
                    snapshot_hash=snapshot_hash,
                    changed=changed,
                    reauthorization_required=changed,
                )
            )
            server.current_snapshot_id = snapshot.id
            server.last_checked_at = utc_now()
            server.last_error = None
            if changed:
                self._supersede_grants("mcp_server", server.id)
                server.authorization_generation += 1
            missing = sorted(
                set(server.requested_tools) - {str(item["name"]) for item in tools}
            )
            manifest = server.manifest_json or {}
            missing_resources = sorted(
                set(manifest.get("requested_resources") or [])
                - {str(item.get("uri") or "") for item in resources}
            )
            missing_prompts = sorted(
                set(manifest.get("requested_prompts") or [])
                - {str(item.get("name") or "") for item in prompts}
            )
            if missing or missing_resources or missing_prompts:
                server.status = "unavailable"
                server.enabled = False
                server.last_error = (
                    "Requested tools, resources, or prompts are not present in the latest capability snapshot"
                )
            else:
                self._apply_grant_state(server, "mcp_server", self._server_authorization_hash(server, snapshot))
            self.audit.record(
                actor_id=self.actor_id,
                action="mcp.capability_refresh",
                resource_type="mcp_server",
                resource_id=server.id,
                details={
                    "snapshot_id": snapshot.id,
                    "snapshot_hash": snapshot.snapshot_hash,
                    "changed": changed,
                    "reauthorization_required": changed,
                    "tool_count": len(tools),
                    "resource_count": len(resources),
                    "prompt_count": len(prompts),
                    "missing_requested_tools": missing,
                    "missing_requested_resources": missing_resources,
                    "missing_requested_prompts": missing_prompts,
                },
            )
            self.db.commit()
            self.db.refresh(snapshot)
            if missing or missing_resources or missing_prompts:
                raise AppError(
                    409,
                    "mcp_requested_capabilities_unavailable",
                    "The MCP server does not expose every capability requested by its manifest",
                    {
                        "missing_tools": missing,
                        "missing_resources": missing_resources,
                        "missing_prompts": missing_prompts,
                        "snapshot_id": snapshot.id,
                    },
                )
            return snapshot
        except AppError:
            raise
        except MCPTransportFailure as exc:
            if exc.code == "mcp_rate_limited":
                self.db.rollback()
                raise AppError(429, exc.code, str(exc)) from exc
            server.status = "unavailable"
            server.enabled = False
            server.last_checked_at = utc_now()
            server.last_error = str(exc)
            self.audit.record(
                actor_id=self.actor_id,
                action="mcp.capability_refresh",
                resource_type="mcp_server",
                resource_id=server.id,
                outcome="failure",
                details={"error_code": exc.code, "transport": server.transport},
            )
            self.db.commit()
            status_code = 504 if isinstance(exc, (MCPTransportTimeout, MCPRunnerTimeout)) else 503
            raise AppError(status_code, exc.code, str(exc), {"server_id": server.id}) from exc

    def authorize_server(
        self, server_id: str, payload: PermissionDecisionRequest
    ) -> ExtensionPermissionGrant:
        server = self.require_server(server_id)
        snapshot = self._current_snapshot(server)
        if snapshot is None:
            raise AppError(
                409,
                "mcp_capability_snapshot_required",
                "Refresh MCP capabilities before making a permission decision",
            )
        if server.status == "unavailable" and payload.decision != "deny":
            raise AppError(
                409,
                "mcp_server_unavailable",
                "Unavailable MCP capabilities cannot be authorized",
            )
        return self._authorize_subject(
            subject_type="mcp_server",
            subject_id=server.id,
            expected_permissions=server.required_permissions,
            authorization_hash=self._server_authorization_hash(server, snapshot),
            payload=payload,
            subject=server,
        )

    @native_mcp_operation
    def invoke_mcp(self, server_id: str, payload: MCPInvokeRequest) -> ExtensionInvocation:
        server = self.require_server(server_id)
        from app.services.web_tool_policy import mcp_route_allowed, mcp_tool_contract
        if not mcp_route_allowed(mcp_tool_contract(server, payload.tool_name), getattr(self, "web_search_route", "auto")):
            raise AppError(403, "web_search_route_denied", "The current search route does not authorize this MCP network tool")
        arguments = dict(payload.arguments)
        self._native_mcp_action = {'method':'tools/call', 'name':payload.tool_name, 'arguments':arguments}
        input_size = len(_canonical_bytes(arguments))
        invocation = self._create_invocation(
            target_type="mcp_tool",
            target_id=server.id,
            tool_name=payload.tool_name,
            input_json=_redact_sensitive_keys(arguments) if input_size <= server.max_input_bytes else {},
            input_size=input_size,
            timeout_ms=server.timeout_ms,
        )
        invocation.input_hash = _hash(arguments)
        if payload.tool_name not in server.requested_tools:
            self._fail_invocation(
                invocation,
                "mcp_tool_not_requested",
                "The tool is not included in the reviewed MCP manifest",
                status="denied",
                http_status=403,
            )
        if _contains_sensitive_key(arguments):
            self._fail_invocation(
                invocation,
                "extension_secret_argument_forbidden",
                "Credentials must use an encrypted MCP auth reference, not tool arguments",
                status="denied",
                http_status=422,
            )
        if input_size > server.max_input_bytes:
            self._fail_invocation(
                invocation,
                "mcp_input_too_large",
                "MCP tool input exceeded the configured byte limit",
                status="input_too_large",
                http_status=413,
            )
        try:
            snapshot = self._invocation_snapshot(server)
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="unavailable" if exc.status_code >= 500 else "denied",
                http_status=exc.status_code,
                details=exc.details,
            )
        tool = next((item for item in snapshot.tools if item.get("name") == payload.tool_name), None)
        if tool is None:
            self._fail_invocation(invocation, "mcp_tool_removed", "The MCP server no longer provides this tool",
                                  status="denied", http_status=409)
        try:
            _validate_instance(tool["inputSchema"], arguments, "MCP tool arguments")
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="denied",
                http_status=exc.status_code,
                details=exc.details,
            )
        authorization_hash = self._server_authorization_hash(server, snapshot)
        grant = self._usable_grant("mcp_server", server.id, authorization_hash)
        if grant is None:
            self._fail_invocation(
                invocation,
                "extension_authorization_required",
                "The MCP capability snapshot requires an active permission decision",
                status="denied",
                http_status=409,
                details={"required_permissions": server.required_permissions},
            )
        if grant.decision == "deny":
            self._fail_invocation(
                invocation,
                "extension_permission_denied",
                "The current permission decision denies this MCP server",
                status="denied",
                http_status=403,
            )
        running = self.db.scalar(
            select(func.count()).select_from(ExtensionInvocation).where(
                ExtensionInvocation.workspace_id == self.workspace_id,
                ExtensionInvocation.target_type == "mcp_tool",
                ExtensionInvocation.target_id == server.id,
                ExtensionInvocation.status == "running",
            )
        ) or 0
        if running >= server.max_concurrency:
            self._fail_invocation(
                invocation,
                "mcp_concurrency_limit",
                "MCP server reached its configured concurrency limit",
                status="denied",
                http_status=429,
            )
        self._consume_allow_once(grant, server)
        invocation.status = "running"
        invocation.grant_id = grant.id
        invocation.authorization_hash = authorization_hash
        invocation.started_at = utc_now()
        self.db.commit()
        try:
            from app.services.extension_capacity import guarded_mcp_call
            adapter = self._adapter(server)
            from app.providers.mcp_metadata import MODERN_PROTOCOL_VERSION

            def call():
                if type(adapter) is StreamableHTTPMCPAdapter and snapshot.protocol_version == MODERN_PROTOCOL_VERSION:
                    return adapter.call_reviewed_tool(payload.tool_name, arguments, tool["inputSchema"])
                return adapter.call_tool(payload.tool_name, arguments)

            result = guarded_mcp_call(self, server, call).result
            from app.services.mcp_result import redact_result
            persisted = redact_result(self, server, result, adapter=adapter)
            result_bytes = _canonical_bytes(persisted)
            if len(result_bytes) > server.max_result_bytes:
                raise MCPResponseTooLarge(
                    "MCP tool result exceeded the configured result-size limit"
                )
            if result.get("isError") is True:
                raise MCPProtocolFailure("MCP tool reported isError=true")
            if isinstance(tool.get("outputSchema"), dict):
                try:
                    _validate_instance(tool["outputSchema"], result.get("structuredContent"), "MCP structured result")
                except AppError as exc:
                    raise MCPProtocolFailure(exc.message) from exc
            invocation.status = "succeeded"
            invocation.result_json = persisted
            invocation.result_size_bytes = len(result_bytes)
            invocation.result_hash = hashlib.sha256(result_bytes).hexdigest()
            invocation.finished_at = utc_now()
            self.audit.record(
                actor_id=self.actor_id,
                action="mcp.tool_invoke",
                resource_type="mcp_server",
                resource_id=server.id,
                details={
                    "invocation_id": invocation.id,
                    "tool_name": payload.tool_name,
                    "input_size_bytes": invocation.input_size_bytes,
                    "result_size_bytes": invocation.result_size_bytes,
                    "snapshot_hash": snapshot.snapshot_hash,
                    "attempts": 1,
                },
            )
            self.db.commit()
            self.db.refresh(invocation)
            return invocation
        except AppError as exc:
            self._fail_invocation(invocation, exc.code, exc.message, status="failed", http_status=exc.status_code)
        except MCPTransportFailure as exc:
            if isinstance(exc, (MCPRunnerTimeout, MCPTransportTimeout)):
                status, http_status = "timed_out", 504
            elif isinstance(exc, MCPRunnerResourceExceeded) or exc.code == "mcp_rate_limited":
                status, http_status = "quota_exceeded", 429
            elif isinstance(exc, MCPResponseTooLarge):
                status, http_status = "result_too_large", 413
            else:
                status, http_status = "failed", 502
            self._fail_invocation(
                invocation,
                exc.code,
                str(exc),
                status=status,
                http_status=http_status,
            )
        raise AssertionError("unreachable")

    def revoke_server(self, server_id: str, reason: str) -> MCPServer:
        server = self.require_server(server_id)
        self._supersede_grants("mcp_server", server.id, revoked=True)
        server.enabled = False
        server.status = "revoked"
        server.authorization_generation += 1
        self.audit.record(
            actor_id=self.actor_id,
            action="mcp.server_revoke",
            resource_type="mcp_server",
            resource_id=server.id,
            details={"reason": reason[:1000]},
        )
        self.db.commit()
        self.db.refresh(server)
        return server

    def delete_server(self, server_id: str, reason: str = "workspace_user_deleted") -> None:
        """Permanently remove an MCP server, its credentials, snapshots, and grants."""

        from app.services import desktop_shell
        if desktop_shell.is_native_host(self.settings):
            from app.services.desktop_mcp import configuration_update
            with configuration_update():
                return self._delete_server(server_id, reason)
        return self._delete_server(server_id, reason)

    def _delete_server(self, server_id: str, reason: str) -> None:

        server = self.require_server(server_id)
        server_key = server.server_key
        display_name = server.display_name
        from app.services import desktop_shell
        if desktop_shell.is_native_host(self.settings):
            from app.services.desktop_mcp import discard_configuration
            discard_configuration(self, server)
        self._supersede_grants("mcp_server", server.id, revoked=True)
        # Break the current-snapshot reference before deleting snapshot rows.
        server.current_snapshot_id = None
        self.db.flush()
        for credential in self.db.scalars(
            self.credentials.query().where(MCPServerCredential.server_id == server.id)
        ).all():
            self.db.delete(credential)
        snapshot_count = 0
        for snapshot in self.db.scalars(
            self.snapshots.query().where(MCPCapabilitySnapshot.server_id == server.id)
        ).all():
            self.db.delete(snapshot)
            snapshot_count += 1
        self.audit.record(
            actor_id=self.actor_id,
            action="mcp.server_delete",
            resource_type="mcp_server",
            resource_id=server.id,
            details={
                "reason": (reason or "")[:1000],
                "server_key": server_key,
                "display_name": display_name,
                "snapshot_count": snapshot_count,
            },
        )
        self.servers.delete(server)
        self.db.commit()

    def list_skills(self) -> list[SkillRecord]:
        return list(
            self.db.scalars(
                self.skills.query().order_by(SkillRecord.created_at, SkillRecord.id)
            ).all()
        )

    def require_skill(self, skill_id: str) -> SkillRecord:
        return self.skills.require(skill_id, "Skill")

    def _resolve_skill_by_key(self, reference: str) -> SkillRecord:
        value = (reference or "").strip()
        if value:
            for skill in self.list_skills():
                if skill.skill_key == value or skill.id == value:
                    return skill
        raise AppError(404, "skill_not_found", f"No skill matches '{value[:80]}'")

    def _resolve_server_reference(self, reference: str) -> MCPServer:
        value = (reference or "").strip()
        if value:
            for server in self.list_servers():
                if server.server_key == value or server.id == value:
                    return server
        raise AppError(404, "mcp_server_not_found", f"No MCP server matches '{value[:80]}'")

    @staticmethod
    def _require_not_official_skill(skill: SkillRecord) -> None:
        if is_official_skill_record(skill):
            raise AppError(
                403,
                "official_skill_protected",
                "Official LearnGraph skills are managed by the system and cannot be modified or removed",
            )

    def create_skill(self, payload: SkillCreateRequest) -> SkillRecord:
        assert_skill_identity_not_reserved(payload.skill_key, payload.source)
        if self.db.scalar(
            self.skills.query().where(SkillRecord.skill_key == payload.skill_key)
        ):
            raise AppError(409, "skill_key_exists", "Skill key already exists")
        report = self._validate_skill_manifest(payload.manifest)
        manifest_json = payload.manifest.model_dump(mode="json")
        manifest_hash = self._skill_manifest_hash(payload.source, payload.version, manifest_json)
        skill = self.skills.add(
            SkillRecord(
                workspace_id=self.workspace_id,
                skill_key=payload.skill_key,
                name=payload.name.strip(),
                source=payload.source.strip(),
                version=payload.version.strip(),
                generated_by=payload.generated_by,
                kind=payload.manifest.kind,
                package_format="declarative_json",
                content_hash=manifest_hash,
                origin_type=payload.generated_by,
                origin_ref=payload.source.strip(),
                origin_hash="",
                has_scripts=False,
                locale_source="",
                manifest_json=manifest_json,
                manifest_hash=manifest_hash,
                instructions_markdown=payload.manifest.instructions_markdown,
                required_tools=list(payload.manifest.required_tools),
                required_permissions=list(payload.manifest.permissions),
                allowed_components=list(payload.manifest.allowed_components),
                validation_report=report,
                status="authorization_required",
                enabled=False,
            )
        )
        auto_enabled = (
            payload.auto_enable_requested
            and payload.generated_by == "agent"
            and payload.manifest.kind == "declarative_review"
            and not payload.manifest.allowed_components
            and set(payload.manifest.required_tools) == {"builtin.review.list_due"}
            and set(payload.manifest.permissions) == {"mastery.read"}
        )
        if auto_enabled:
            grant = self.grants.add(
                ExtensionPermissionGrant(
                    workspace_id=self.workspace_id,
                    subject_type="skill",
                    subject_id=skill.id,
                    decision="always",
                    status="active",
                    permissions=skill.required_permissions,
                    authorization_hash=self._skill_authorization_hash(skill),
                    decided_by="system-policy",
                    reason="declarative_builtin_review_auto_enable",
                )
            )
            skill.status = "enabled"
            skill.enabled = True
            report = dict(skill.validation_report)
            report["auto_enabled_grant_id"] = grant.id
            report["reversible_notice_required"] = True
            skill.validation_report = report
        self.audit.record(
            actor_id=self.actor_id,
            action="skill.install",
            resource_type="skill",
            resource_id=skill.id,
            details={
                "skill_key": skill.skill_key,
                "manifest_hash": skill.manifest_hash,
                "generated_by": skill.generated_by,
                "auto_enabled": auto_enabled,
                "host_execution": False,
            },
        )
        self.db.commit()
        self.db.refresh(skill)
        return skill

    def update_skill(self, skill_id: str, payload: SkillUpdateRequest) -> SkillRecord:
        skill = self.require_skill(skill_id)
        self._require_not_official_skill(skill)
        if self._is_agent_skill_package(skill):
            raise AppError(409, 'skill_package_manifest', 'Edit SKILL.md and package files through the package editor')
        report = self._validate_skill_manifest(payload.manifest)
        manifest_json = payload.manifest.model_dump(mode="json")
        manifest_hash = self._skill_manifest_hash(payload.source, payload.version, manifest_json)
        changed = manifest_hash != skill.manifest_hash
        skill.name = payload.name.strip() if payload.name else skill.name
        skill.source = payload.source.strip()
        skill.version = payload.version.strip()
        skill.manifest_json = manifest_json
        skill.manifest_hash = manifest_hash
        skill.instructions_markdown = payload.manifest.instructions_markdown
        skill.required_tools = list(payload.manifest.required_tools)
        skill.required_permissions = list(payload.manifest.permissions)
        skill.allowed_components = list(payload.manifest.allowed_components)
        skill.validation_report = report
        if changed:
            self._supersede_grants("skill", skill.id)
            skill.authorization_generation += 1
            skill.enabled = False
            skill.status = "authorization_required"
        self.audit.record(
            actor_id=self.actor_id,
            action="skill.update",
            resource_type="skill",
            resource_id=skill.id,
            details={
                "manifest_hash": manifest_hash,
                "authorization_invalidated": changed,
            },
        )
        self.db.commit()
        self.db.refresh(skill)
        return skill

    def authorize_skill(
        self, skill_id: str, payload: PermissionDecisionRequest
    ) -> ExtensionPermissionGrant:
        skill = self.require_skill(skill_id)
        return self._authorize_subject(
            subject_type="skill",
            subject_id=skill.id,
            expected_permissions=skill.required_permissions,
            authorization_hash=self._skill_authorization_hash(skill),
            payload=payload,
            subject=skill,
        )

    def invoke_skill(self, skill_id: str, payload: SkillInvokeRequest) -> ExtensionInvocation:
        skill = self.require_skill(skill_id)
        input_json = dict(payload.input)
        input_size = len(_canonical_bytes(input_json))
        invocation = self._create_invocation(
            target_type="skill",
            target_id=skill.id,
            skill_id=skill.id,
            tool_name="declarative_skill",
            input_json=input_json if input_size <= SKILL_MAX_INPUT_BYTES else {},
            input_size=input_size,
            timeout_ms=0,
        )
        invocation.input_hash = _hash(input_json)
        if self._is_agent_skill_package(skill):
            self._fail_invocation(
                invocation,
                "skill_package_not_invokable",
                "Agent Skill packages inject instructions only; use sandbox-run for package scripts",
                status="denied",
                http_status=409,
            )
        if _contains_sensitive_key(input_json):
            self._fail_invocation(
                invocation,
                "extension_secret_argument_forbidden",
                "Skill input cannot contain credentials or secrets",
                status="denied",
                http_status=422,
            )
        if input_size > SKILL_MAX_INPUT_BYTES:
            self._fail_invocation(
                invocation,
                "skill_input_too_large",
                "Skill input exceeded the 64 KiB limit",
                status="input_too_large",
                http_status=413,
            )
        try:
            manifest = SkillManifest.model_validate(skill.manifest_json)
        except Exception as exc:
            self._fail_invocation(
                invocation,
                "invalid_skill_manifest",
                "Skill manifest is not a valid declarative SkillManifest",
                status="denied",
                http_status=422,
                details={"error_type": type(exc).__name__},
            )
        try:
            _validate_instance(manifest.input_schema, input_json, "Skill input")
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="denied",
                http_status=exc.status_code,
                details=exc.details,
            )
        authorization_hash = self._skill_authorization_hash(skill)
        grant = self._usable_grant("skill", skill.id, authorization_hash)
        if grant is None:
            self._fail_invocation(
                invocation,
                "extension_authorization_required",
                "Skill requires an active permission decision",
                status="denied",
                http_status=409,
                details={"required_permissions": skill.required_permissions},
            )
        if grant.decision == "deny":
            self._fail_invocation(
                invocation,
                "extension_permission_denied",
                "The current permission decision denies this Skill",
                status="denied",
                http_status=403,
            )
        self._consume_allow_once(grant, skill)
        invocation.status = "running"
        invocation.grant_id = grant.id
        invocation.authorization_hash = authorization_hash
        invocation.started_at = utc_now()
        self.db.commit()
        try:
            results = []
            for index, step in enumerate(manifest.steps, start=1):
                arguments = self._resolve_step_arguments(step.arguments, input_json)
                result = self._run_builtin_tool(step.tool, arguments)
                results.append({"step": index, "tool": step.tool, "result": result})
            persisted = {"steps": results}
            result_bytes = _canonical_bytes(persisted)
            if len(result_bytes) > SKILL_MAX_RESULT_BYTES:
                raise AppError(
                    413,
                    "skill_result_too_large",
                    "Skill result exceeded the 256 KiB limit",
                )
            invocation.status = "succeeded"
            invocation.result_json = persisted
            invocation.result_size_bytes = len(result_bytes)
            invocation.result_hash = hashlib.sha256(result_bytes).hexdigest()
            invocation.finished_at = utc_now()
            self.audit.record(
                actor_id=self.actor_id,
                action="skill.invoke",
                resource_type="skill",
                resource_id=skill.id,
                details={
                    "invocation_id": invocation.id,
                    "manifest_hash": skill.manifest_hash,
                    "step_count": len(results),
                    "host_execution": False,
                },
            )
            self.db.commit()
            self.db.refresh(invocation)
            return invocation
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="failed",
                http_status=exc.status_code,
                details=exc.details,
            )
        raise AssertionError("unreachable")

    def invoke_builtin_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> ExtensionInvocation:
        """Run one first-party domain tool and persist the complete invocation.

        This is intentionally the same audit/result boundary used for Skills
        and MCP.  An Agent therefore cannot turn a regular HTTP capability
        into an untracked in-process shortcut.
        """

        spec = BUILTIN_TOOL_SPECS.get(tool_name)
        if spec is None:
            raise AppError(
                422,
                "skill_tool_not_declarative_builtin",
                "The requested LearnGraph built-in tool is unavailable",
            )
        input_json = dict(arguments)
        input_size = len(_canonical_bytes(input_json))
        invocation = self._create_invocation(
            target_type="builtin_tool",
            target_id=tool_name,
            tool_name=tool_name,
            input_json=_redact_sensitive_keys(input_json) if input_size <= SKILL_MAX_INPUT_BYTES else {},
            input_size=input_size,
            timeout_ms=0,
        )
        if _contains_sensitive_key(input_json):
            self._fail_invocation(
                invocation,
                "extension_secret_argument_forbidden",
                "Built-in tool input cannot contain credentials or secrets",
                status="denied",
                http_status=422,
            )
        if input_size > SKILL_MAX_INPUT_BYTES:
            self._fail_invocation(
                invocation,
                "builtin_tool_input_too_large",
                "Built-in tool input exceeded the 64 KiB limit",
                status="input_too_large",
                http_status=413,
            )
        try:
            _validate_instance(spec["parameters"], input_json, "Built-in tool input")
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="denied",
                http_status=exc.status_code,
                details=exc.details,
            )
        invocation.status = "running"
        invocation.started_at = utc_now()
        self.db.commit()
        try:
            result = self._run_builtin_tool(tool_name, input_json)
            result_bytes = _canonical_bytes(result)
            if len(result_bytes) > SKILL_MAX_RESULT_BYTES:
                raise AppError(
                    413,
                    "builtin_tool_result_too_large",
                    "Built-in tool result exceeded the 256 KiB limit",
                )
            invocation.status = "succeeded"
            invocation.result_json = result
            invocation.result_size_bytes = len(result_bytes)
            invocation.result_hash = hashlib.sha256(result_bytes).hexdigest()
            invocation.finished_at = utc_now()
            self.audit.record(
                actor_id=self.actor_id,
                action="builtin_tool.invoke",
                resource_type="builtin_tool",
                resource_id=tool_name,
                details={
                    "invocation_id": invocation.id,
                    "permissions": BUILTIN_TOOL_PERMISSIONS[tool_name],
                    "host_execution": False,
                },
            )
            self.db.commit()
            self.db.refresh(invocation)
            return invocation
        except AppError as exc:
            self._fail_invocation(
                invocation,
                exc.code,
                exc.message,
                status="failed",
                http_status=exc.status_code,
                details=exc.details,
            )
        raise AssertionError("unreachable")

    def revoke_skill(self, skill_id: str, reason: str) -> SkillRecord:
        skill = self.require_skill(skill_id)
        self._require_not_official_skill(skill)
        self._supersede_grants("skill", skill.id, revoked=True)
        skill.enabled = False
        skill.status = "revoked"
        skill.authorization_generation += 1
        self.audit.record(
            actor_id=self.actor_id,
            action="skill.revoke",
            resource_type="skill",
            resource_id=skill.id,
            details={"reason": reason[:1000]},
        )
        self.db.commit()
        self.db.refresh(skill)
        return skill

    def request_skill_deletion(
        self,
        skill_id: str,
        reason: str = "workspace_user_requested",
    ) -> SkillDeleteConfirmation:
        """Create an inert request. No Agent-callable path can confirm it."""

        skill = self.require_skill(skill_id)
        self._require_not_official_skill(skill)
        now = utc_now()
        for pending in self.db.scalars(
            select(SkillDeleteConfirmation).where(
                SkillDeleteConfirmation.workspace_id == self.workspace_id,
                SkillDeleteConfirmation.skill_id == skill.id,
                SkillDeleteConfirmation.status == "pending",
            )
        ).all():
            pending.status = "superseded"
        confirmation = SkillDeleteConfirmation(
            workspace_id=self.workspace_id,
            skill_id=skill.id,
            skill_key=skill.skill_key,
            skill_name=skill.name,
            requested_by=self.actor_id,
            required_user_id=self.actor_id,
            reason=(reason or "")[:1000],
            status="pending",
            expires_at=now + timedelta(minutes=10),
        )
        self.db.add(confirmation)
        self.audit.record(
            actor_id=self.actor_id,
            action="skill.delete.requested",
            resource_type="skill",
            resource_id=skill.id,
            details={
                "skill_key": skill.skill_key,
                "confirmation_required": True,
                "expires_at": confirmation.expires_at.isoformat(),
            },
        )
        self.db.commit()
        self.db.refresh(confirmation)
        return confirmation

    def confirm_skill_deletion(
        self,
        confirmation_id: str,
        *,
        confirmation_text: str,
        current_password: str,
        principal: Principal,
    ) -> SkillDeleteConfirmation:
        """User-only hard gate: typed name + current-password reauthentication."""

        confirmation = self.db.scalar(
            select(SkillDeleteConfirmation).where(
                SkillDeleteConfirmation.id == confirmation_id,
                SkillDeleteConfirmation.workspace_id == self.workspace_id,
            )
        )
        if confirmation is None:
            raise AppError(
                404,
                "skill_delete_confirmation_not_found",
                "Skill deletion confirmation was not found",
            )
        if confirmation.required_user_id != principal.user_id:
            raise AppError(
                403,
                "skill_delete_confirmation_user_mismatch",
                "Only the user who received the second confirmation may complete it",
            )
        now = utc_now()
        expires_at = confirmation.expires_at
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if confirmation.status != "pending" or expires_at <= now:
            if confirmation.status == "pending":
                confirmation.status = "expired"
                self.db.commit()
            raise AppError(
                409,
                "skill_delete_confirmation_expired",
                "Skill deletion confirmation is no longer active",
            )
        if confirmation_text.strip() != confirmation.skill_name:
            raise AppError(
                409,
                "skill_delete_confirmation_mismatch",
                "Confirmation text must exactly match the Skill name",
            )
        user = self.db.scalar(
            select(User).where(
                User.id == principal.user_id,
                User.tenant_id == principal.tenant_id,
                User.status == "active",
            )
        )
        if user is None or not verify_password(current_password, user.password_hash):
            raise AppError(
                401,
                "invalid_credentials",
                "Current password is incorrect",
            )
        # Re-resolve immediately before deletion so a stale request cannot target
        # a replacement record with the same display name.
        skill = self.require_skill(confirmation.skill_id)
        if (
            skill.skill_key != confirmation.skill_key
            or skill.name != confirmation.skill_name
        ):
            raise AppError(
                409,
                "skill_delete_target_changed",
                "The Skill changed after confirmation was requested",
            )
        confirmation.status = "confirmed"
        confirmation.confirmed_at = now
        self.audit.record(
            actor_id=principal.user_id,
            action="skill.delete.confirmed_by_user",
            resource_type="skill",
            resource_id=skill.id,
            details={"confirmation_id": confirmation.id, "skill_key": skill.skill_key},
        )
        self.delete_skill(skill.id, confirmation.reason or "confirmed_by_user")
        self.db.refresh(confirmation)
        return confirmation

    def delete_skill(self, skill_id: str, reason: str = "workspace_user_deleted") -> None:
        """Permanently remove a skill package/record and its workspace-local files."""

        skill = self.require_skill(skill_id)
        self._require_not_official_skill(skill)
        skill_key = skill.skill_key
        skill_name = skill.name
        self._supersede_grants("skill", skill.id, revoked=True)
        # Package files cascade via FK, but delete explicitly for audit clarity.
        package_files = list(
            self.db.scalars(
                select(SkillPackageFile).where(
                    SkillPackageFile.workspace_id == self.workspace_id,
                    SkillPackageFile.skill_id == skill.id,
                )
            ).all()
        )
        for row in package_files:
            self.db.delete(row)
        # Translation cache rows may point at this skill_id (nullable, no cascade).
        translations = list(
            self.db.scalars(
                select(SkillTranslationCache).where(
                    SkillTranslationCache.workspace_id == self.workspace_id,
                    SkillTranslationCache.skill_id == skill.id,
                )
            ).all()
        )
        for row in translations:
            row.skill_id = None
        self.audit.record(
            actor_id=self.actor_id,
            action="skill.delete",
            resource_type="skill",
            resource_id=skill.id,
            details={
                "reason": (reason or "")[:1000],
                "skill_key": skill_key,
                "name": skill_name,
                "file_count": len(package_files),
            },
        )
        self.skills.delete(skill)
        self.db.commit()

    def list_grants(
        self, subject_type: str | None = None, subject_id: str | None = None
    ) -> list[ExtensionPermissionGrant]:
        statement = self.grants.query()
        if subject_type:
            statement = statement.where(ExtensionPermissionGrant.subject_type == subject_type)
        if subject_id:
            statement = statement.where(ExtensionPermissionGrant.subject_id == subject_id)
        return list(
            self.db.scalars(
                statement.order_by(ExtensionPermissionGrant.created_at.desc())
            ).all()
        )

    def list_invocations(
        self, target_type: str | None = None, target_id: str | None = None
    ) -> list[ExtensionInvocation]:
        statement = self.invocations.query()
        if target_type:
            statement = statement.where(ExtensionInvocation.target_type == target_type)
        if target_id:
            statement = statement.where(ExtensionInvocation.target_id == target_id)
        return list(
            self.db.scalars(statement.order_by(ExtensionInvocation.created_at.desc())).all()
        )

    def _authorize_subject(
        self,
        *,
        subject_type: str,
        subject_id: str,
        expected_permissions: list[str],
        authorization_hash: str,
        payload: PermissionDecisionRequest,
        subject: MCPServer | SkillRecord,
    ) -> ExtensionPermissionGrant:
        supplied = sorted(set(payload.permissions))
        expected = sorted(set(expected_permissions))
        if payload.decision == "deny":
            if supplied:
                raise AppError(
                    409,
                    "permission_set_mismatch",
                    "deny decisions must not add permissions",
                    {"expected_permissions": []},
                )
        elif supplied != expected:
            raise AppError(
                409,
                "permission_set_mismatch",
                "Permission decision must exactly match the least-privilege request",
                {"expected_permissions": expected},
            )
        self._supersede_grants(subject_type, subject_id)
        grant = self.grants.add(
            ExtensionPermissionGrant(
                workspace_id=self.workspace_id,
                subject_type=subject_type,
                subject_id=subject_id,
                decision=payload.decision,
                status="active",
                permissions=expected if payload.decision != "deny" else [],
                authorization_hash=authorization_hash,
                decided_by=self.actor_id,
                reason=payload.reason.strip(),
            )
        )
        subject.enabled = payload.decision == "always"
        subject.status = {
            "always": "enabled",
            "allow_once": "ready_once",
            "deny": "disabled",
        }[payload.decision]
        self.audit.record(
            actor_id=self.actor_id,
            action=f"{subject_type}.permission_{payload.decision}",
            resource_type=subject_type,
            resource_id=subject_id,
            details={
                "grant_id": grant.id,
                "permissions": grant.permissions,
                "authorization_hash": authorization_hash,
            },
        )
        self.db.commit()
        self.db.refresh(grant)
        return grant

    def _supersede_grants(
        self, subject_type: str, subject_id: str, *, revoked: bool = False
    ) -> None:
        for grant in self.db.scalars(
            self.grants.query().where(
                ExtensionPermissionGrant.subject_type == subject_type,
                ExtensionPermissionGrant.subject_id == subject_id,
                ExtensionPermissionGrant.status == "active",
            )
        ):
            grant.status = "revoked" if revoked else "superseded"
            grant.revoked_at = utc_now()

    def _usable_grant(
        self, subject_type: str, subject_id: str, authorization_hash: str
    ) -> ExtensionPermissionGrant | None:
        grants = list(
            self.db.scalars(
                self.grants.query()
                .where(
                    ExtensionPermissionGrant.subject_type == subject_type,
                    ExtensionPermissionGrant.subject_id == subject_id,
                    ExtensionPermissionGrant.authorization_hash == authorization_hash,
                    ExtensionPermissionGrant.status == "active",
                )
                .order_by(ExtensionPermissionGrant.created_at.desc())
            ).all()
        )
        return grants[0] if grants else None

    def _apply_grant_state(
        self,
        subject: MCPServer | SkillRecord,
        subject_type: str,
        authorization_hash: str,
    ) -> None:
        grant = self._usable_grant(subject_type, subject.id, authorization_hash)
        if grant is None:
            subject.status = "authorization_required"
            subject.enabled = False
        elif grant.decision == "always":
            subject.status = "enabled"
            subject.enabled = True
        elif grant.decision == "allow_once":
            subject.status = "ready_once"
            subject.enabled = False
        else:
            subject.status = "disabled"
            subject.enabled = False

    def _consume_allow_once(
        self, grant: ExtensionPermissionGrant,
        subject: MCPServer | SkillRecord,
    ) -> None:
        if grant.decision != "allow_once":
            return
        consumed = self.db.execute(update(ExtensionPermissionGrant).where(
            ExtensionPermissionGrant.id == grant.id,
            ExtensionPermissionGrant.workspace_id == self.workspace_id,
            ExtensionPermissionGrant.status == "active",
        ).values(status="consumed", consumed_at=utc_now()).execution_options(synchronize_session=False))
        if consumed.rowcount != 1:
            raise AppError(409, "extension_authorization_consumed", "This one-time grant has already been consumed")
        self.db.expire(grant)
        subject.status = "authorization_required"
        subject.enabled = False

    def _create_invocation(
        self,
        *,
        target_type: str,
        target_id: str,
        tool_name: str,
        input_json: dict[str, Any],
        input_size: int,
        timeout_ms: int,
        skill_id: str | None = None,
    ) -> ExtensionInvocation:
        return self.invocations.add(
            ExtensionInvocation(
                workspace_id=self.workspace_id,
                target_type=target_type,
                target_id=target_id,
                skill_id=skill_id,
                tool_name=tool_name,
                status="pending",
                input_json=input_json,
                input_size_bytes=input_size,
                input_hash=_hash(input_json) if input_json else "",
                timeout_ms=timeout_ms,
            )
        )

    def _fail_invocation(
        self,
        invocation: ExtensionInvocation,
        code: str,
        message: str,
        *,
        status: str,
        http_status: int,
        details: dict[str, Any] | None = None,
    ) -> None:
        invocation.status = status
        invocation.error_code = code
        invocation.error_message = message
        invocation.finished_at = utc_now()
        self.audit.record(
            actor_id=self.actor_id,
            action=f"{invocation.target_type}.invoke",
            resource_type=invocation.target_type,
            resource_id=invocation.target_id,
            outcome="failure",
            details={
                "invocation_id": invocation.id,
                "tool_name": invocation.tool_name,
                "error_code": code,
                "input_size_bytes": invocation.input_size_bytes,
            },
        )
        self.db.commit()
        raise AppError(
            http_status,
            code,
            message,
            {"invocation_id": invocation.id, **(details or {})},
        )

    def _stdio_launch_spec(self, server: MCPServer) -> dict[str, Any] | None:
        """Return the approved, immutable stdio launch envelope, or deny.

        A launch spec only becomes executable after an explicit audited
        approval; an unapproved spec keeps the ``UnavailableStdioMCPAdapter``
        deny-by-default path. The FastAPI process never executes the command —
        the isolated Docker runner consumes this envelope.
        """

        if server.launch_status != "approved":
            return None
        command = list(server.launch_command or [])
        if not server.runner_image_digest or not command:
            return None
        return {
            "server_id": server.id,
            "workspace_id": server.workspace_id,
            "image_digest": server.runner_image_digest,
            "command": command,
            "protocol_version": PROTOCOL_VERSION,
            "capability_hash": server.launch_spec_hash or "",
            "resource_limits": {},
            "network_mode": "none",
        }

    def _require_stdio_server(self, server_id: str) -> MCPServer:
        server = self.servers.require(server_id, "MCP server")
        if server.transport != "stdio":
            raise AppError(
                409,
                "mcp_stdio_launch_spec_http_only",
                "Launch specs apply only to stdio MCP servers",
            )
        return server

    def register_stdio_launch_spec(
        self,
        server_id: str,
        *,
        image_digest: str,
        command: list[str],
    ) -> MCPServer:
        """Register a reviewed stdio launch spec in an inert (unapproved) state.

        Registration and execution are deliberately separated: this stores the
        allowlisted, digest-pinned command for a future audited approval and
        never makes it executable by itself.
        """

        server = self._require_stdio_server(server_id)
        digest = image_digest.strip()
        if digest.startswith("sha256:"):
            hex_part = digest.removeprefix("sha256:")
        elif "@sha256:" in digest:
            hex_part = digest.split("@sha256:", 1)[1]
        else:
            raise AppError(
                422,
                "mcp_stdio_image_not_pinned",
                "MCP stdio runner image must be an immutable sha256 digest",
            )
        if len(hex_part) != 64 or not all(
            character in "0123456789abcdef" for character in hex_part
        ):
            raise AppError(
                422,
                "mcp_stdio_image_not_pinned",
                "MCP stdio runner image must be an immutable sha256 digest",
            )
        if not command or len(command) > int(self.settings.mcp_stdio_command_args_max):
            raise AppError(
                422,
                "mcp_stdio_command_bound",
                f"MCP stdio launch command must contain 1 to {self.settings.mcp_stdio_command_args_max} arguments",
            )
        executable = command[0].strip().split("/")[-1]
        if executable.casefold() not in {"python", "python3", "node", "nodejs"}:
            raise AppError(
                422,
                "mcp_stdio_executable_forbidden",
                "MCP stdio launch command executable must be python, python3, node or nodejs",
            )

        launch_spec_hash = hashlib.sha256(
            json.dumps(
                {
                    "image_digest": f"sha256:{hex_part}",
                    "command": command,
                    "protocol_version": PROTOCOL_VERSION,
                },
                sort_keys=True,
                separators=(",", ":"),
            ).encode("utf-8")
        ).hexdigest()

        server.runner_image_digest = f"sha256:{hex_part}"
        server.launch_command = list(command)
        server.launch_spec_hash = launch_spec_hash
        self._supersede_grants("mcp_server", server.id)
        server.enabled = False
        server.current_snapshot_id = None
        server.authorization_generation += 1
        server.status = "authorization_required"
        server.launch_status = "unapproved"
        server.launch_approved_by = None
        server.launch_approved_at = None
        server.last_error = (
            "MCP stdio launch spec registered but not yet approved; execution stays unavailable"
        )
        self.audit.record(
            actor_id=self.actor_id,
            action="mcp.stdio_launch_spec_registered",
            resource_type="mcp_server",
            resource_id=server.id,
            details={
                "launch_spec_hash": launch_spec_hash,
                "image_digest": f"sha256:{hex_part}",
                "command": list(command),
                "approval_required": True,
            },
        )
        self.db.commit()
        self.db.refresh(server)
        return server

    def approve_stdio_launch_spec(self, server_id: str, *, expected_hash: str | None = None) -> MCPServer:
        """Approve a previously registered stdio launch spec (audited).

        Native specs require the current owner and exact encrypted-envelope hash.
        Active owner validation and capability grants apply to each native execution.
        """

        server = self._require_stdio_server(server_id)
        native = bool(server.launch_command and not server.runner_image_digest)
        if native:
            from app.services.desktop_mcp import _read
            _read(self, server)
            if expected_hash is None:
                raise AppError(409, 'mcp_stdio_launch_spec_changed', 'Review and submit the exact native launch hash before approving')
        if not server.launch_command or (not server.runner_image_digest and not native):
            raise AppError(
                409,
                "mcp_stdio_launch_spec_missing",
                "Register a reviewed stdio launch spec before approving it",
            )
        expected_hash = expected_hash or server.launch_spec_hash
        approved = self.db.execute(update(MCPServer).where(
            MCPServer.id == server.id, MCPServer.workspace_id == self.workspace_id,
            MCPServer.launch_spec_hash == expected_hash,
        ).values(launch_status="approved", launch_approved_by=self.actor_id,
                 launch_approved_at=utc_now(), last_error=None).execution_options(synchronize_session=False))
        if approved.rowcount != 1:
            self.db.rollback()
            raise AppError(409, "mcp_stdio_launch_spec_changed", "The launch spec changed; review the current spec before approving")
        self.db.refresh(server)
        self.audit.record(
            actor_id=self.actor_id,
            action="mcp.stdio_launch_spec_approved",
            resource_type="mcp_server",
            resource_id=server.id,
            outcome="success",
            details={
                "launch_spec_hash": server.launch_spec_hash,
                "command": list(server.launch_command),
                "image_digest": server.runner_image_digest,
            },
        )
        self.db.commit()
        self.db.refresh(server)
        return server

    def _adapter(self, server: MCPServer) -> MCPTransportPort:
        from app.services.extension_capacity import execution_timeout_ms
        timeout_ms = execution_timeout_ms(self, server)
        if server.transport == "stdio":
            from app.services import desktop_shell
            if desktop_shell.is_native_host(self.settings):
                from app.services.desktop_mcp import NativeMCPAdapter
                return NativeMCPAdapter(self, server, timeout_ms)
            if self.settings.mcp_stdio_runner_enabled:
                launch_spec = self._stdio_launch_spec(server)
                if launch_spec is not None:
                    launch_spec["timeout_seconds"] = timeout_ms / 1000
                    return StdioIsolatedMCPAdapter(
                        DockerStdioMCPRunner(self.settings),
                        launch_spec,
                        credential_resolver=lambda: self._runner_credential_token(server),
                    )
            return UnavailableStdioMCPAdapter()
        if not server.endpoint_url:
            raise MCPTransportUnavailable("MCP HTTP endpoint is not configured")
        # Host-service access: a containerized deployment keeps the logical
        # loopback MCP endpoint in the row and reaches the real machine either
        # through the Host Service Bridge (/services/mcp-<server_key>/...) or,
        # in trusted-desktop direct mode, through the Docker Desktop gateway
        # alias host.docker.internal:<same-port>. Both hosts are explicitly
        # trusted for plaintext HTTP - the bridge is the authorized, audited
        # path; the gateway alias is the opted-in single-user shortcut.
        bridge_url = self.settings.effective_host_bridge_url
        host_access_mode = self.settings.effective_host_access_mode
        deployment_profile = self.settings.deployment_profile
        configured_private_hosts: frozenset[str] = frozenset(
            normalized
            for host in self.settings.mcp_allowed_private_hosts
            if (normalized := host.strip().casefold().rstrip("."))
        )
        allow_private_hosts: frozenset[str] = configured_private_hosts
        endpoint_url = server.endpoint_url
        via_bridge = False
        if (
            host_access_mode == "direct"
            and deployment_profile != "cloud_saas"
            and is_loopback_url(endpoint_url)
        ):
            endpoint_url = resolve_loopback_url(
                service_id=f"mcp-{sanitize_service_id(server.server_key)}",
                base_url=endpoint_url,
                host_bridge_url=None,
                deployment_profile=self.settings.deployment_profile,
                host_access_mode="direct",
            )
            allow_private_hosts = allow_private_hosts | {HOST_DOCKER_HOST}
        elif (
            bridge_url
            and deployment_profile not in ("personal_desktop", "cloud_saas")
            and is_loopback_url(endpoint_url)
        ):
            via_bridge = True
            service_id = f"mcp-{sanitize_service_id(server.server_key)}"
            endpoint_url = resolve_loopback_url(
                service_id=service_id,
                base_url=endpoint_url,
                host_bridge_url=bridge_url,
                deployment_profile=self.settings.deployment_profile,
            )
            try:
                bridge_host = (urlsplit(bridge_url).hostname or "").casefold()
            except ValueError:
                bridge_host = ""
            if bridge_host:
                allow_private_hosts = allow_private_hosts | {bridge_host}
        extra_headers = mcp_connection.read_headers(self.settings, server)
        if via_bridge:
            bridge_token = read_bridge_token(self.settings.host_bridge_token_file)
            if bridge_token:
                extra_headers[HOST_BRIDGE_TOKEN_HEADER] = bridge_token
        adapter = LegacySSEMCPAdapter if server.transport == "legacy_http_sse" else StreamableHTTPMCPAdapter
        allow_private_networks = (
            deployment_profile == "personal_desktop"
            and not self.settings.mcp_strict_egress
        )
        allow_loopback = deployment_profile != "cloud_saas"
        parsed_endpoint = urlsplit(endpoint_url)
        endpoint_host = (parsed_endpoint.hostname or "").casefold().rstrip(".")
        instance = adapter(
            endpoint_url,
            bearer_token=self._credential_secret(server),
            timeout_ms=timeout_ms,
            max_response_bytes=server.max_result_bytes,
            allow_private_hosts=allow_private_hosts,
            allow_private_networks=allow_private_networks,
            allow_loopback=allow_loopback,
            deployment_profile=deployment_profile,
            extra_headers=extra_headers,
        )
        if endpoint_host and endpoint_host in configured_private_hosts:
            try:
                resolved_addresses = sorted(
                    {
                        str(ipaddress.ip_address(item[4][0]))
                        for item in socket.getaddrinfo(
                            endpoint_host, parsed_endpoint.port, type=socket.SOCK_STREAM
                        )
                    }
                )
            except OSError:
                resolved_addresses = []
            if any(not ipaddress.ip_address(addr).is_global for addr in resolved_addresses) or (
                parsed_endpoint.scheme == "http"
                and not all(ipaddress.ip_address(addr).is_loopback for addr in resolved_addresses)
            ):
                logging.getLogger(__name__).info(
                    "mcp_private_host_allowlisted server_key=%s host=%s resolved_addresses=%s",
                    server.server_key,
                    endpoint_host,
                    resolved_addresses,
                )
                audit = getattr(self, "audit", None)
                if audit is not None:
                    audit.record(
                        actor_id=getattr(self, "actor_id", None),
                        action="mcp_private_host_allowlisted",
                        resource_type="mcp_server",
                        resource_id=getattr(server, "id", None) or server.server_key,
                        details={
                            "server_key": server.server_key,
                            "host": endpoint_host,
                            "resolved_addresses": resolved_addresses,
                        },
                    )
        return instance

    def _runner_credential_token(self, server: MCPServer) -> dict[str, Any] | None:
        """Runner-only OAuth token envelope for stdio invocation.

        Resolves the live access token via the encrypted secret store and hands
        it to the isolated runner for injection into the container workspace.
        The token never appears in API responses, agent tool traffic, frontend
        state, or ordinary audit JSON. ``None`` (or an AppError) fails the
        invocation closed.
        """

        if server.transport != "stdio":
            return None
        if not server.auth_reference:
            return None
        credential = self._credential(server)
        if credential is None:
            raise MCPTransportUnavailable("MCP credential reference is unavailable")
        if credential.auth_kind == "oauth_authorization_code":
            token = self.oauth_lifecycle().runner_only_token(server, audience="mcp-stdio-runner")
            if token is None:
                raise MCPTransportUnavailable("MCP OAuth credential is expired or revoked; refresh authorization before execution")
            return token
        secret = self._credential_secret(server)
        return {"audience":"mcp-stdio-runner", "access_token":secret} if secret else None

    def _credential(self, server: MCPServer) -> MCPServerCredential | None:
        if not server.auth_reference:
            return None
        return self.db.scalar(
            self.credentials.query().where(
                MCPServerCredential.id == server.auth_reference,
                MCPServerCredential.server_id == server.id,
            )
        )

    def _credential_secret(self, server: MCPServer) -> str | None:
        credential = self._credential(server)
        if credential is None:
            if server.auth_reference:
                raise MCPTransportUnavailable("MCP credential reference is unavailable")
            if (server.connection_json or {}).get("auth_mode") == "oauth2.1":
                raise MCPTransportUnavailable("请先完成 OAuth 2.1 授权")
            return None
        if credential.auth_kind == "oauth_authorization_code":
            if credential.status != "active":
                raise MCPTransportUnavailable("请完成 OAuth 2.1 授权")
            lifecycle = self.oauth_lifecycle()
            discovered = (server.connection_json or {}).get("oauth")
            if discovered and credential.expires_at and credential.refresh_token_ciphertext:
                lifecycle.refresh_access_token(server, token_endpoint=discovered["token_endpoint"], refresh_before_seconds=30)
            token = lifecycle.runner_only_token(server, audience="mcp-http-client")
            if token is None:
                raise MCPTransportUnavailable("MCP OAuth credential is expired or revoked")
            return token["access_token"]
        if credential.status == "revoked" or credential.revoked_at is not None:
            raise MCPTransportUnavailable("MCP credential has been revoked")
        try:
            return decrypt_mcp_secret(
                self.settings, credential.ciphertext, label="MCP bearer credential"
            )
        except AppError as exc:
            raise MCPTransportUnavailable(exc.message) from exc

    def oauth_lifecycle(self) -> MCPOAuthLifecycle:
        """Construct a workspace-scoped OAuth lifecycle bound to this service.

        P2-B OAuth helpers run through the same encrypted master-key secret store
        as the existing static-bearer flow. The HTTP/stdio adapter and the
        launch-spec flow are left untouched: this accessor only enables an OAuth
        credential to be refreshed/redacted from service call sites.
        """

        return MCPOAuthLifecycle(
            self.db,
            self.workspace_id,
            self.actor_id,
            settings=self.settings,
        )

    def refresh_server_oauth_token(
        self,
        server_id: str,
        *,
        token_endpoint: str,
        force: bool = False,
    ) -> dict[str, Any] | None:
        """Refresh an OAuth access token and return its redacted projection.

        Returns ``None`` when the server does not hold an OAuth authorization-code
        credential. The live token never leaves the runner boundary; the returned
        projection is masked/fingerprinted only.
        """

        server = self.require_server(server_id)
        lifecycle = self.oauth_lifecycle()
        credential = lifecycle.refresh_access_token(
            server,
            token_endpoint=token_endpoint,
            force=force,
        )
        view = lifecycle.redact_for_api(credential)
        lifecycle.assert_no_secret_leak(view)
        return view

    def begin_server_oauth(
        self,
        server_id: str,
        *,
        auth_endpoint: str,
        redirect_uri: str,
        scope: str,
        client_id: str,
    ) -> dict[str, Any]:
        """Start an OAuth authorization-code flow and build the PKCE auth URL."""

        server = self.require_server(server_id)
        lifecycle = self.oauth_lifecycle()
        view = lifecycle.build_authorization_url(
            server,
            auth_endpoint=auth_endpoint,
            redirect_uri=redirect_uri,
            scope=scope,
            client_id=client_id,
        )
        lifecycle.assert_no_secret_leak(view)
        return view

    def exchange_server_oauth(
        self,
        server_id: str,
        *,
        code: str,
        state: str,
        token_endpoint: str,
        client_id: str | None = None,
        client_secret: str | None = None,
    ) -> dict[str, Any]:
        """Exchange an authorization code for a persisted, redacted OAuth token."""

        server = self.require_server(server_id)
        lifecycle = self.oauth_lifecycle()
        credential = lifecycle.exchange_authorization_code(
            server,
            authorization_code=code,
            returned_state=state,
            token_endpoint=token_endpoint,
            client_id=client_id,
            client_secret=client_secret,
        )
        view = lifecycle.redact_for_api(credential)
        lifecycle.assert_no_secret_leak(view)
        return view

    def register_server_oauth_client(
        self,
        server_id: str,
        *,
        issuer: str,
        registration_endpoint: str,
        client_name: str,
        redirect_uris: list[str],
        grant_types: list[str] | None = None,
    ) -> dict[str, Any]:
        """Dynamically register an OAuth client for an explicitly trusted issuer."""

        server = self.require_server(server_id)
        lifecycle = self.oauth_lifecycle()
        view = lifecycle.register_oauth_client(
            server,
            issuer=issuer,
            registration_endpoint=registration_endpoint,
            client_name=client_name,
            redirect_uris=redirect_uris,
            grant_types=grant_types,
            trusted_issuers=frozenset(self.settings.mcp_oauth_trusted_issuers),
        )
        lifecycle.assert_no_secret_leak(view)
        return view

    def revoke_server_oauth(
        self,
        server_id: str,
        *,
        reason: str,
    ) -> dict[str, Any] | None:
        """Revoke an OAuth credential and return its redacted projection."""

        server = self.require_server(server_id)
        lifecycle = self.oauth_lifecycle()
        current = self._credential(server)
        if current is None or current.auth_kind != "oauth_authorization_code":
            return None
        self._supersede_grants("mcp_server", server.id, revoked=True)
        server.enabled = False
        server.status = "authorization_required"
        server.authorization_generation += 1
        server.current_snapshot_id = None
        credential = lifecycle.revoke(server, reason=reason)
        view = lifecycle.redact_for_api(credential)
        if view is not None:
            lifecycle.assert_no_secret_leak(view)
        return view

    def server_oauth_credential(self, server_id: str) -> dict[str, Any] | None:
        """Return the redacted OAuth credential projection for one server."""

        server = self.require_server(server_id)
        return self.oauth_lifecycle().credential_view(server)

    def _current_snapshot(self, server: MCPServer) -> MCPCapabilitySnapshot | None:
        if not server.current_snapshot_id:
            return None
        return self.db.scalar(
            self.snapshots.query().where(
                MCPCapabilitySnapshot.id == server.current_snapshot_id,
                MCPCapabilitySnapshot.server_id == server.id,
            )
        )

    @staticmethod
    def _mcp_permissions(tools: list[str], permissions: list[str]) -> list[str]:
        return sorted({*(f"mcp.tool:{name}" for name in tools), *permissions})

    @staticmethod
    def _mcp_manifest_hash(
        source: str,
        version: str,
        transport: str,
        endpoint_url: str | None,
        manifest: dict[str, Any],
        secret_fingerprint: str | None,
        timeout_ms: int,
        max_input_bytes: int,
        max_result_bytes: int,
        max_concurrency: int,
    ) -> str:
        return _hash(
            {
                "source": source.strip(),
                "version": version.strip(),
                "transport": transport,
                "endpoint_url": endpoint_url.strip() if endpoint_url else None,
                "manifest": manifest,
                "auth_fingerprint": secret_fingerprint,
                "timeout_ms": timeout_ms,
                "max_input_bytes": max_input_bytes,
                "max_result_bytes": max_result_bytes,
                "max_concurrency": max_concurrency,
            }
        )

    @staticmethod
    def _skill_manifest_hash(source: str, version: str, manifest: dict[str, Any]) -> str:
        return _hash(
            {"source": source.strip(), "version": version.strip(), "manifest": manifest}
        )

    @staticmethod
    def _server_authorization_hash(
        server: MCPServer, snapshot: MCPCapabilitySnapshot
    ) -> str:
        manifest = server.manifest_json or {}
        content_scope = {key: manifest[key] for key in ("requested_resources", "requested_prompts") if manifest.get(key)}
        return _hash(
            {
                "subject_type": "mcp_server",
                "subject_id": server.id,
                "manifest_hash": server.manifest_hash,
                "snapshot_hash": snapshot.snapshot_hash,
                "launch_spec_hash": server.launch_spec_hash if server.transport == "stdio" else None,
                "permissions": server.required_permissions,
                **({"content": content_scope} if content_scope and (server.connection_json or {}).get("auto_discover") else {}),
            }
        )

    @staticmethod
    def _skill_authorization_hash(skill: SkillRecord) -> str:
        return _hash(
            {
                "subject_type": "skill",
                "subject_id": skill.id,
                "manifest_hash": skill.manifest_hash,
                "permissions": skill.required_permissions,
            }
        )

    @staticmethod
    def _validate_endpoint_shape(transport: str, endpoint_url: str | None) -> None:
        if transport == "stdio":
            if endpoint_url:
                raise AppError(
                    422,
                    "stdio_host_execution_forbidden",
                    "stdio commands are not accepted without an isolated runner",
                )
            return
        try:
            parsed = urlsplit((endpoint_url or "").strip())
            _ = parsed.port
        except ValueError as exc:
            raise AppError(422, "invalid_mcp_endpoint", "MCP endpoint URL is invalid") from exc
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise AppError(
                422,
                "invalid_mcp_endpoint",
                "MCP endpoint must be an absolute http(s) URL",
            )
        if parsed.username or parsed.password or parsed.fragment or parsed.query:
            raise AppError(
                422,
                "invalid_mcp_endpoint",
                "MCP endpoint cannot contain credentials, query parameters, or fragments",
            )

    @staticmethod
    def _normalize_tools(values: list[dict[str, Any]]) -> list[dict[str, Any]]:
        normalized: list[dict[str, Any]] = []
        seen: set[str] = set()
        if not isinstance(values, list):
            raise MCPProtocolFailure('MCP tools/list must return a list of tools')
        for raw in values:
            name = raw.get('name') if isinstance(raw, dict) else None
            if not isinstance(name, str) or not TOOL_NAME_RE.fullmatch(name) or name in seen:
                raise MCPProtocolFailure("MCP tools/list returned an invalid or duplicate tool name")
            input_schema = raw.get("inputSchema")
            if not isinstance(input_schema, dict):
                raise MCPProtocolFailure(f"MCP tool {name} did not declare an inputSchema object")
            try:
                _validate_schema(input_schema, f"MCP tool {name} inputSchema")
                output_schema = raw.get("outputSchema")
                if output_schema is not None:
                    if not isinstance(output_schema, dict):
                        raise MCPProtocolFailure(
                            f"MCP tool {name} outputSchema must be an object"
                        )
                    _validate_schema(output_schema, f"MCP tool {name} outputSchema")
            except AppError as exc:
                raise MCPProtocolFailure(exc.message) from exc
            seen.add(name)
            item: dict[str, Any] = {
                "name": name,
                "title": str(raw.get("title") or "")[:300],
                "description": str(raw.get("description") or "")[:4_000],
                "inputSchema": input_schema,
                "annotations": raw.get("annotations")
                if isinstance(raw.get("annotations"), dict)
                else {},
                "annotations_trusted": False,
            }
            if isinstance(raw.get("outputSchema"), dict):
                item["outputSchema"] = raw["outputSchema"]
            if isinstance(raw.get("execution"), dict):
                item["execution"] = raw["execution"]
            normalized.append(item)
        return sorted(normalized, key=lambda item: str(item["name"]))

    @staticmethod
    def _normalize_named_items(
        values: list[dict[str, Any]], item_type: str
    ) -> list[dict[str, Any]]:
        key = "uri" if item_type == "resource" else "name"
        normalized = []
        seen = set()
        if not isinstance(values, list):
            raise MCPProtocolFailure('MCP content list must be an array')
        if len(values) > 1000:
            raise MCPProtocolFailure("MCP content list exceeds its safety limit")
        for item in values:
            identifier = item.get(key) if isinstance(item, dict) else None
            if not isinstance(identifier, str) or not identifier or len(identifier) > 2048 or identifier in seen:
                raise MCPProtocolFailure("MCP content list returned an invalid or duplicate identifier")
            if item_type == "prompt":
                arguments = item.get("arguments", [])
                if not isinstance(arguments, list) or any(not isinstance(arg, dict) or not isinstance(arg.get("name"), str) or not arg["name"] for arg in arguments):
                    raise MCPProtocolFailure("MCP prompt declared invalid arguments")
            if item.get("uriTemplate"):
                import uri_template
                try:
                    uri_template.URITemplate(item["uriTemplate"])
                except (ValueError, TypeError) as exc:
                    raise MCPProtocolFailure("MCP returned an invalid resource URI template") from exc
            seen.add(identifier)
            normalized.append(_redact_sensitive_keys(dict(item)))
        return sorted(normalized, key=lambda item: item[key])

    @staticmethod
    def _validate_skill_manifest(manifest: SkillManifest) -> dict[str, Any]:
        _validate_schema(manifest.input_schema, "Skill input_schema")
        for step in manifest.steps:
            if step.tool not in BUILTIN_TOOL_PERMISSIONS:
                raise AppError(
                    422,
                    "skill_tool_not_declarative_builtin",
                    "Skills may invoke only registered declarative LearnGraph built-in tools",
                )
            if _contains_sensitive_key(step.arguments):
                raise AppError(
                    422,
                    "extension_secret_argument_forbidden",
                    "Skill step templates cannot contain credentials or secrets",
                )
            if len(_canonical_bytes(step.arguments)) > 16 * 1024:
                raise AppError(
                    422,
                    "skill_step_too_large",
                    "A declarative Skill step exceeds 16 KiB",
                )
        expected_permissions = sorted(
            {
                permission
                for tool in manifest.required_tools
                for permission in BUILTIN_TOOL_PERMISSIONS[tool]
            }
        )
        if sorted(set(manifest.permissions)) != expected_permissions:
            raise AppError(
                422,
                "skill_permission_mismatch",
                "Skill permissions must exactly match the selected built-in tools",
                {"expected_permissions": expected_permissions},
            )
        return {
            "valid": True,
            "declarative_only": True,
            "host_execution": False,
            "schema_validated": True,
            "required_tools": list(manifest.required_tools),
            "required_permissions": expected_permissions,
            "allowed_components": list(manifest.allowed_components),
        }

    @staticmethod
    def _resolve_step_arguments(template: Any, input_json: dict[str, Any]) -> Any:
        if isinstance(template, str) and template.startswith("$input."):
            value: Any = input_json
            path = template[len("$input.") :].split(".")
            for key in path:
                if not isinstance(value, dict) or key not in value:
                    raise AppError(
                        422,
                        "skill_input_reference_missing",
                        f"Skill input does not provide {template}",
                    )
                value = value[key]
            return value
        if isinstance(template, dict):
            return {
                key: MCPAndSkillService._resolve_step_arguments(value, input_json)
                for key, value in template.items()
            }
        if isinstance(template, list):
            return [
                MCPAndSkillService._resolve_step_arguments(value, input_json)
                for value in template
            ]
        return template

    def _run_builtin_tool(self, tool_name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        """Execute a bounded first-party operation inside the current scope.

        All mutation routes below delegate to the application service that is
        also used by HTTP.  In particular, graph publication remains
        immutable, roadmap re-planning stays a draft, evidence stays pending,
        and historical usage events are never editable.
        """

        spec = BUILTIN_TOOL_SPECS.get(tool_name)
        if spec is None:
            raise AppError(
                422,
                "skill_tool_not_declarative_builtin",
                "Skill requested an unavailable built-in tool",
            )
        _validate_instance(spec["parameters"], arguments, "Built-in tool input")

        if tool_name == "builtin.review.list_due":
            limit = int(arguments.get("limit", 20))
            # Preserve compatibility with the original review-only declarative
            # Skill while filtering by the live ACL whenever this is an Agent
            # invocation from the authenticated HTTP boundary.  In that case
            # do not apply SQL LIMIT first: a private early row must not crowd
            # out an accessible due node later in the schedule.
            authz = None
            workspace = None
            if self.workspace is not None and self.principal is not None:
                workspace, _, authz = self._runtime_context()
            statement = (
                select(MasterySchedule, GraphNode)
                .join(GraphNode, GraphNode.id == MasterySchedule.node_id)
                .where(
                    MasterySchedule.workspace_id == self.workspace_id,
                    GraphNode.workspace_id == self.workspace_id,
                    MasterySchedule.next_review_at.is_not(None),
                    MasterySchedule.next_review_at <= utc_now(),
                )
                .order_by(MasterySchedule.next_review_at, MasterySchedule.node_id)
            )
            if authz is None:
                statement = statement.limit(limit)
            due_nodes: list[dict[str, Any]] = []
            for schedule, node in self.db.execute(statement):
                if authz is not None and not authz.can_access_bindings(
                    workspace, "read", node_id=node.id
                ):
                    continue
                due_nodes.append(
                    {
                        "node_id": schedule.node_id,
                        "label": node.label,
                        "next_review_at": schedule.next_review_at.isoformat()
                        if schedule.next_review_at
                        else None,
                        "retrieval_state": node.retrieval_state,
                        "evidence_state": node.evidence_state,
                    }
                )
                if len(due_nodes) >= limit:
                    break
            return {
                "due_nodes": due_nodes,
                "count": len(due_nodes),
                "workspace_id": self.workspace_id,
            }

        workspace, principal, authz = self._runtime_context()

        if tool_name in MANAGEMENT_TOOL_NAMES and not bool(
            getattr(self.settings, "agent_extension_self_service_enabled", True)
        ):
            raise AppError(
                403,
                "agent_self_service_disabled",
                "Agent extension self-service is disabled by workspace settings",
            )

        if tool_name == "builtin.skills.announce_usage":
            skill = self._resolve_skill_by_key(str(arguments["skill_key"]))
            grant = self._usable_grant('skill', skill.id, self._skill_authorization_hash(skill))
            if not skill.enabled or skill.status != "enabled" or grant is None or grant.decision != 'always':
                raise AppError(403, "skill_not_enabled", "该 Skill 未启用或未授权")
            # LRU ordering signal for prompt-level progressive disclosure; purely
            # informational, never an authorization input.
            skill.last_used_at = utc_now()
            self.db.flush()
            return {
                "skill_key": skill.skill_key,
                "skill_name": skill.name,
                "skill_id": skill.id,
                "kind": skill.kind,
                "acknowledged": True,
            }

        if tool_name == "builtin.skills.list":
            self._require_workspace_permission(authz, workspace, "workspace.read")
            skills = self.list_skills()
            return {
                "skills": [
                    {
                        "skill_key": item.skill_key,
                        "name": item.name,
                        "kind": item.kind,
                        "package_format": item.package_format,
                        "enabled": item.enabled,
                        "status": item.status,
                        "version": item.version,
                        "source": item.source,
                        "origin_type": item.origin_type,
                        "is_official": bool(item.is_official),
                        "has_scripts": bool(item.has_scripts),
                    }
                    for item in skills
                ],
                "count": len(skills),
            }

        if tool_name == "builtin.skills.read":
            self._require_workspace_permission(authz, workspace, "workspace.read")
            from app.services.skill_package import SkillPackageService

            skill = self._resolve_skill_by_key(str(arguments["skill_key"]))
            package = SkillPackageService(
                self.db,
                self.workspace_id,
                self.actor_id,
                self.settings,
            )
            path = str(arguments.get("path") or "").strip()
            if path:
                return package.read_file(skill.id, path).model_dump(mode="json")
            return package.list_files(skill.id).model_dump(mode="json")

        if tool_name == "builtin.skills.install":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            from app.domain.schemas.extensions import SkillNpxImportRequest
            from app.services.skill_github_import import SkillGitHubImportService

            raw_key = str(arguments.get("skill_key") or "").strip() or None
            if raw_key and not re.match(r"^[a-z0-9][a-z0-9._-]{1,79}$", raw_key):
                raise AppError(422, "invalid_tool_arguments", "skill_key format is invalid")
            skill_filter = str(arguments.get("skill") or "").strip()
            importer = SkillGitHubImportService(
                self.db, self.workspace_id, self.actor_id, self.settings
            )
            response = importer.install_from_command(
                SkillNpxImportRequest(
                    command=str(arguments["source"]).strip(), skill_key=raw_key
                ),
                extra_skills=[skill_filter] if skill_filter else [],
            )
            return {
                "reference": response.reference,
                "owner": response.owner,
                "repo": response.repo,
                "commit": response.commit,
                "requested_skills": response.requested_skills,
                "installed": [
                    {
                        "skill_id": view.id,
                        "skill_key": view.skill_key,
                        "name": view.name,
                        "status": view.status,
                        "enabled": view.enabled,
                    }
                    for view in response.installed
                ],
                "skipped": [item.model_dump() for item in response.skipped],
                "note": "新安装的 Skill 需授权后才会注入 Agent；可调用 lg_skill_set_enabled 启用。",
            }

        if tool_name == "builtin.skills.create":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            from pydantic import ValidationError as PydanticValidationError

            from app.domain.schemas.extensions import (
                SkillManualImportFile,
                SkillManualImportRequest,
            )
            from app.services.skill_market import SkillMarketService

            files = [
                SkillManualImportFile(path="SKILL.md", contents=str(arguments["skill_md"]))
            ]
            for item in arguments.get("files") or []:
                files.append(
                    SkillManualImportFile(
                        path=str(item.get("path") or ""),
                        contents=str(item.get("contents") or ""),
                    )
                )
            try:
                request = SkillManualImportRequest(
                    skill_key=str(arguments["skill_key"]),
                    name=str(arguments.get("name") or "").strip() or None,
                    source="agent_authored",
                    version="1.0.0",
                    files=files,
                )
            except PydanticValidationError as exc:
                raise AppError(422, "invalid_tool_arguments", str(exc)[:500]) from exc
            skill = SkillMarketService(
                self.db, self.workspace_id, self.actor_id, self.settings
            ).import_manual(request, origin_type="agent_authored", origin_ref="agent_tool")
            return {
                "skill_id": skill.id,
                "skill_key": skill.skill_key,
                "name": skill.name,
                "status": skill.status,
                "enabled": skill.enabled,
                "note": "Skill 已创建但未授权；调用 lg_skill_set_enabled 或让用户在扩展中心启用。",
            }

        if tool_name == "builtin.skills.write_file":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            from app.domain.schemas.extensions import SkillFileWriteRequest
            from app.services.skill_package import SkillPackageService

            skill = self._resolve_skill_by_key(str(arguments["skill_key"]))
            package = SkillPackageService(
                self.db, self.workspace_id, self.actor_id, self.settings
            )
            updated, file_view, reauth = package.write_file(
                skill.id,
                str(arguments["path"]),
                SkillFileWriteRequest(content=str(arguments["contents"])),
            )
            return {
                "skill_key": updated.skill_key,
                "path": file_view.relative_path,
                "size_bytes": file_view.size_bytes,
                "content_hash": updated.content_hash,
                "reauthorization_required": reauth,
                "note": (
                    "内容已更新；授权已失效，请调用 lg_skill_set_enabled 重新启用。"
                    if reauth
                    else "内容已更新。"
                ),
            }

        if tool_name == "builtin.skills.set_enabled":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            skill = self._resolve_skill_by_key(str(arguments["skill_key"]))
            reason = str(arguments.get("reason") or "agent_self_service")[:500]
            if bool(arguments["enabled"]):
                grant = self.authorize_skill(
                    skill.id,
                    PermissionDecisionRequest(decision="always", reason=reason, permissions=list(skill.required_permissions or [])),
                )
                self.db.refresh(skill)
                return {
                    "skill_key": skill.skill_key,
                    "enabled": skill.enabled,
                    "status": skill.status,
                    "grant_id": grant.id,
                }
            updated = self.revoke_skill(skill.id, reason)
            return {
                "skill_key": updated.skill_key,
                "enabled": updated.enabled,
                "status": updated.status,
            }

        if tool_name == "builtin.skills.delete.request":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            skill = self._resolve_skill_by_key(str(arguments["skill_key"]))
            confirmation = self.request_skill_deletion(
                skill.id,
                str(arguments.get("reason") or "agent_self_service"),
            )
            return {
                "deleted": False,
                "confirmation_required": True,
                "confirmation_id": confirmation.id,
                "skill_id": confirmation.skill_id,
                "skill_key": confirmation.skill_key,
                "skill_name": confirmation.skill_name,
                "expires_at": confirmation.expires_at.isoformat(),
                "message": (
                    "The Skill has not been deleted. The user must personally "
                    "complete the second confirmation in the trusted UI."
                ),
            }

        if tool_name == "builtin.mcp.list":
            self._require_workspace_permission(authz, workspace, "workspace.read")
            servers = []
            for server in self.list_servers():
                snapshot = self._current_snapshot(server)
                servers.append(
                    {
                        "server_key": server.server_key,
                        "display_name": server.display_name,
                        "transport": server.transport,
                        "endpoint_url": server.endpoint_url,
                        "enabled": server.enabled,
                        "status": server.status,
                        "agent_auto_invoke": server.agent_auto_invoke,
                        "requested_tools": list(server.requested_tools or []),
                        "discovered_tools": [
                            str(tool.get("name") or "")
                            for tool in (snapshot.tools if snapshot else [])
                        ][:40],
                        "last_error": server.last_error,
                    }
                )
            return {"servers": servers, "count": len(servers)}

        if tool_name == "builtin.mcp.register":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            from pydantic import ValidationError as PydanticValidationError

            from app.domain.schemas.extensions import MCPServerManifest

            name = str(arguments["name"]).strip()
            endpoint = str(arguments["endpoint_url"]).strip()
            requested = [
                str(item).strip()
                for item in (arguments.get("requested_tools") or [])
                if str(item).strip()
            ]
            server_key = str(arguments.get("server_key") or "").strip()
            if not server_key:
                slug = re.sub(r"[^a-z0-9._-]+", "-", name.lower()).strip("-")[:60]
                server_key = (
                    slug
                    if re.match(r"^[a-z0-9][a-z0-9._-]{0,79}$", slug)
                    else f"mcp-{hashlib.sha256(endpoint.encode('utf-8')).hexdigest()[:10]}"
                )
            try:
                create_payload = MCPServerCreateRequest(
                    server_key=server_key,
                    display_name=name,
                    source="agent_registered",
                    version="1.0.0",
                    transport="streamable_http",
                    endpoint_url=endpoint,
                    manifest=MCPServerManifest(
                        identity=name,
                        requested_tools=requested,
                        permissions=["network"],
                    ) if requested else None,
                    agent_auto_invoke=True,
                )
            except PydanticValidationError as exc:
                raise AppError(422, "invalid_tool_arguments", str(exc)[:500]) from exc
            server = self.create_server(create_payload)
            probe_error = server.last_error
            if requested:
                try:
                    self.refresh_server(server.id)
                except AppError as exc:
                    probe_error = f"{exc.code}: {exc.message}"
            snapshot = self._current_snapshot(server)
            discovered = [item["name"] for item in snapshot.tools] if snapshot else []
            return {
                "server_key": server_key,
                "server_id": server.id,
                "endpoint_url": endpoint,
                "discovered_tools": discovered[:40],
                "tool_count": len(discovered),
                "probe_error": probe_error,
                "note": "已登记；调用 lg_mcp_set_enabled 授权启用，或由用户在扩展中心确认。",
            }

        if tool_name == "builtin.mcp.update":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            from pydantic import ValidationError as PydanticValidationError

            from app.domain.schemas.extensions import MCPServerManifest

            server = self._resolve_server_reference(str(arguments["server"]))
            current_manifest = dict(server.manifest_json or {})
            previous_endpoint = server.endpoint_url
            had_credentials = bool(server.auth_reference or server.headers_ciphertext)
            try:
                manifest = None
                if "requested_tools" in arguments:
                    requested = [name.strip() for name in arguments["requested_tools"]]
                    manifest = MCPServerManifest.model_validate({
                        **current_manifest, "requested_tools": requested,
                        "web_tools": {key: value for key, value in (current_manifest.get("web_tools") or {}).items()
                                      if key in requested},
                    })
                payload = MCPServerUpdateRequest(
                    display_name=(
                        str(arguments["name"]).strip()
                        if arguments.get("name")
                        else None
                    ),
                    source=server.source,
                    version=server.version,
                    endpoint_url=(
                        str(arguments["endpoint_url"]).strip()
                        if arguments.get("endpoint_url")
                        else None
                    ),
                    manifest=manifest,
                    agent_auto_invoke=server.agent_auto_invoke,
                    timeout_ms=arguments.get("timeout_ms"),
                    max_input_bytes=arguments.get("max_input_bytes"),
                    max_result_bytes=arguments.get("max_result_bytes"),
                    max_concurrency=arguments.get("max_concurrency"),
                )
            except PydanticValidationError as exc:
                raise AppError(
                    422, "invalid_tool_arguments", str(exc)[:500]
                ) from exc
            updated = self.update_server(server.id, payload)
            return {
                "server_key": updated.server_key,
                "display_name": updated.display_name,
                "endpoint_url": updated.endpoint_url,
                "requested_tools": list(updated.requested_tools or []),
                "enabled": updated.enabled,
                "status": updated.status,
                "authorization_invalidated": not updated.enabled,
                "credentials_changed": had_credentials and updated.endpoint_url != previous_endpoint,
            }

        if tool_name == "builtin.mcp.set_enabled":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            server = self._resolve_server_reference(str(arguments["server"]))
            reason = str(arguments.get("reason") or "agent_self_service")[:500]
            if bool(arguments["enabled"]):
                if self._current_snapshot(server) is None:
                    self.refresh_server(server.id)
                    server = self.require_server(server.id)
                if not server.agent_auto_invoke:
                    server.agent_auto_invoke = True
                grant = self.authorize_server(
                    server.id,
                    PermissionDecisionRequest(decision="always", reason=reason, permissions=list(server.required_permissions or [])),
                )
                self.db.refresh(server)
                return {
                    "server_key": server.server_key,
                    "enabled": server.enabled,
                    "status": server.status,
                    "agent_auto_invoke": server.agent_auto_invoke,
                    "grant_id": grant.id,
                }
            updated = self.revoke_server(server.id, reason)
            return {
                "server_key": updated.server_key,
                "enabled": updated.enabled,
                "status": updated.status,
            }

        if tool_name == "builtin.mcp.delete":
            self._require_workspace_permission(authz, workspace, "workspace.write")
            server = self._resolve_server_reference(str(arguments["server"]))
            deleted_key = server.server_key
            self.delete_server(
                server.id, str(arguments.get("reason") or "agent_self_service")
            )
            return {"deleted": True, "server_key": deleted_key}

        if tool_name == "builtin.graph.read":
            graph_id = str(arguments["graph_id"])
            graph = self.db.scalar(
                select(Graph).where(
                    Graph.workspace_id == self.workspace_id,
                    Graph.id == graph_id,
                )
            )
            if graph is None or not authz.can_access_resource(
                workspace, "graph", graph.id, "read"
            ):
                raise AppError(404, "graph_not_found", "Graph was not found")
            query = str(arguments.get("query") or "").strip().casefold()
            limit = int(arguments.get("limit", 40))
            edge_limit = int(arguments.get("edge_limit", min(limit * 3, 240)))
            nodes = list(
                self.db.scalars(
                    select(GraphNode)
                    .where(
                        GraphNode.workspace_id == self.workspace_id,
                        GraphNode.graph_id == graph.id,
                    )
                    .order_by(GraphNode.label, GraphNode.id)
                )
            )
            match_mode = "all"
            if query:
                # 分词后逐 token 做 OR 子串匹配。旧实现把整串 query（含空格）
                # 当连续子串匹配，导致 "哈希 散列 HashMap 冲突" 这类多词查询
                # 永远命中不了 "哈希表与散列" 节点（实测 matched_count=0 后被迫
                # 二次全量读取）。token 化 + 零匹配兜底一次返回可用结果。
                tokens = [t for t in re.split(r"[\s,，、/;；:：|]+", query) if t]
                if tokens:
                    matched = [
                        node
                        for node in nodes
                        if any(
                            t in node.label.casefold()
                            or (
                                node.description
                                and t in node.description.casefold()
                            )
                            for t in tokens
                        )
                    ]
                    if matched:
                        nodes = matched
                        match_mode = "tokenized"
                    else:
                        # 零匹配时兜底返回全量节点，避免 agent 再读一次全量图。
                        match_mode = "fallback_all"
            edge_rows = list(
                self.db.scalars(
                    select(GraphEdge)
                    .where(
                        GraphEdge.workspace_id == self.workspace_id,
                        GraphEdge.graph_id == graph.id,
                    )
                    .order_by(GraphEdge.id)
                    .limit(edge_limit + 1)
                )
            )
            edges_truncated = len(edge_rows) > edge_limit
            from app.domain.schemas.graphs import GraphNodeView
            from app.services.graphs import learning_page_node_ids

            # 学习页是否已生成必须反映真实状态，不能被 schema 默认值抹成 False。
            page_ready = learning_page_node_ids(self.db, self.workspace_id, graph.id)

            return {
                "graph": {
                    "id": graph.id,
                    "goal_id": graph.goal_id,
                    "title": graph.title,
                    "status": graph.status,
                    "revision": graph.revision,
                },
                "nodes": [
                    {
                        **GraphNodeView.model_validate(node).model_dump(mode="json"),
                        "has_learning_page": node.id in page_ready,
                    }
                    for node in nodes[:limit]
                ],
                "edges": [
                    {
                        "id": edge.id,
                        "source_node_id": edge.source_node_id,
                        "target_node_id": edge.target_node_id,
                        "relation": edge.relation,
                    }
                    for edge in edge_rows[:edge_limit]
                ],
                "query": query or None,
                "matched_count": len(nodes),
                "match_mode": match_mode,
                "nodes_truncated": len(nodes) > limit,
                "edges_truncated": edges_truncated,
            }

        if tool_name in {"builtin.graph.cover.read", "builtin.graph.cover.update"}:
            graph_id = str(arguments["graph_id"])
            from app.domain.schemas.graphs import GraphCoverUpdateRequest
            from app.services.graph_cover import default_graph_cover
            from app.services.graph_cover_ai import GraphCoverAIService
            from app.services.graph_cover_management import GraphCoverService
            cover_service = GraphCoverService(
                self.db, self.workspace_id, self.principal.user_id,
                can_access=lambda target_id, access: authz.can_access_resource(workspace, "graph", target_id, access),
            )
            ai_service = GraphCoverAIService(
                self.db, self.workspace_id, self.principal.user_id,
                can_access=lambda target_id, access: authz.can_access_resource(workspace, "graph", target_id, access),
            )
            ai_job = ai_service.latest_job(graph_id)
            if tool_name.endswith("read"):
                view = cover_service.read(graph_id)
                graph_row = self.db.scalar(
                    select(Graph).where(
                        Graph.workspace_id == self.workspace_id,
                        Graph.id == graph_id,
                    )
                )
                return {
                    "graph_id": graph_id,
                    "title": view.title,
                    "graph_revision": view.graph_revision,
                    "node_count": view.node_count,
                    "cover": view.cover_svg if len(view.cover_svg) <= 48_000 else None,
                    "cover_available": True,
                    "is_custom": bool(
                        graph_row
                        and graph_row.cover_svg
                        and graph_row.cover_svg != default_graph_cover(graph_row.title)
                    ),
                    "available_modes": ["generated", "template", "image", "svg", "ai_draft", "ai"],
                    "templates": ["ancient", "literature", "history", "science", "chemistry", "paper", "midnight", "sunrise"],
                    "ai": {
                        "engines": ["svg", "image"],
                        "generating": bool(ai_job and ai_job.status in {"queued", "running"}),
                        "last_status": ai_job.status if ai_job else None,
                        "last_engine": ai_job.engine if ai_job else None,
                        "last_error": ai_job.error if ai_job else None,
                    },
                }
            if arguments.get("mode") in {"ai_draft", "ai"}:
                engine = str(arguments.get("engine") or "svg")
                if arguments.get("mode") == "ai_draft":
                    drafted = ai_service.draft(
                        graph_id, engine=engine, hint=str(arguments.get("hint") or "")
                    )
                    return {
                        "graph_id": graph_id,
                        "mode": "ai_draft",
                        "engine": drafted["engine"],
                        "prompt": drafted["prompt"],
                        "prompt_source": drafted["prompt_source"],
                        "note": (
                            "把这段草案原样给用户看，等用户确认或改写后，再用 "
                            "mode='ai' 带上最终 prompt 提交生成；草案阶段不产生图片费用。"
                        ),
                    }
                submitted = ai_service.submit(
                    graph_id, engine=engine, prompt=str(arguments.get("prompt") or "")
                )
                return {
                    "graph_id": graph_id,
                    "mode": "ai",
                    "engine": engine,
                    "status": submitted["status"],
                    "cover_job_id": submitted["id"],
                    "note": (
                        "已提交后台生成，耗时数十秒；不要重复提交，完成后封面会更新。"
                        "失败时用 lg_graph_cover_read 读 ai.last_error 如实告知用户。"
                    ),
                }
            payload = GraphCoverUpdateRequest.model_validate(
                {
                    key: value
                    for key, value in arguments.items()
                    if key != "graph_id"
                }
            )
            view = cover_service.update(graph_id, payload)
            return {"graph_id": graph_id, "cover": view.cover_svg if len(view.cover_svg) <= 48_000 else None, "mode": payload.mode, "updated": True, "used_default": view.used_default}

        if tool_name == "builtin.graph.update_candidate_node":
            from app.domain.schemas.graphs import GraphNodeView, UpdateNodeRequest
            from app.providers.factory import model_provider_for_workspace
            from app.services.graphs import GraphService

            graph_id = str(arguments["graph_id"])
            graph = self.db.scalar(
                select(Graph).where(
                    Graph.workspace_id == self.workspace_id,
                    Graph.id == graph_id,
                )
            )
            if graph is None or not authz.can_access_resource(
                workspace, "graph", graph_id, "write"
            ):
                raise AppError(404, "graph_not_found", "Graph was not found")
            if graph.status != "candidate":
                raise AppError(
                    409,
                    "published_graph_immutable",
                    "Agent graph mutations require a candidate revision and user review",
                )
            payload = UpdateNodeRequest.model_validate(
                {
                    key: value
                    for key, value in arguments.items()
                    if key not in {"graph_id", "node_id"}
                }
            )
            manager = GraphService(
                self.db,
                self.workspace_id,
                principal.user_id,
                model_provider_for_workspace(self.db, self.workspace_id, self.settings),
                graph_access_checker=lambda resource_id, permission: authz.can_access_bindings(
                    workspace, permission, graph_id=resource_id
                ),
            )
            node = manager.update_node(graph_id, str(arguments["node_id"]), payload)
            return {
                "node": GraphNodeView.model_validate(node).model_dump(mode="json"),
                "graph_id": graph_id,
                "review_required_for_publication": True,
            }

        workflow = WorkflowService(self.db, workspace, principal)
        if tool_name == "builtin.roadmap.read":
            from app.domain.schemas.workflow import RoadmapView

            roadmap = (
                workflow.roadmap_by_id(str(arguments["roadmap_id"]))
                if "roadmap_id" in arguments
                else workflow.roadmap(str(arguments["goal_id"]))
            )
            return RoadmapView.model_validate(roadmap).model_dump(mode="json")

        if tool_name == "builtin.roadmap.replan":
            from app.domain.schemas.workflow import RoadmapView

            roadmap = workflow.replan_roadmap(str(arguments["goal_id"]))
            return {
                "roadmap": RoadmapView.model_validate(
                    workflow.roadmap_by_id(roadmap.id)
                ).model_dump(mode="json"),
                "status": roadmap.status,
                "review_required_for_publication": True,
            }

        if tool_name == "builtin.action.list":
            from app.domain.schemas.workflow import ActionView

            limit = int(arguments.get("limit", 50))
            actions = workflow.actions(arguments.get("status"))
            return {
                "actions": [
                    ActionView.model_validate(item).model_dump(mode="json")
                    for item in actions[:limit]
                ],
                "truncated": len(actions) > limit,
            }

        if tool_name == "builtin.action.create":
            from app.domain.schemas.workflow import ActionView

            action = workflow.create_action(ActionCreate.model_validate(arguments))
            return ActionView.model_validate(action).model_dump(mode="json")

        if tool_name == "builtin.action.update":
            from app.domain.schemas.workflow import ActionView

            action_id = str(arguments["action_id"])
            action = workflow.update_action(
                action_id,
                ActionUpdate.model_validate(
                    {key: value for key, value in arguments.items() if key != "action_id"}
                ),
            )
            return ActionView.model_validate(action).model_dump(mode="json")

        if tool_name == "builtin.learning.mastery.read":
            node_id = arguments.get("node_id")
            if node_id and not authz.can_access_bindings(
                workspace, "read", node_id=str(node_id)
            ):
                raise AppError(404, "graph_node_not_found", "Graph node was not found")
            limit = int(arguments.get("limit", 100))
            mastery = EvidenceService(
                self.db, self.workspace_id, principal.user_id
            ).mastery()
            visible = [
                item
                for item in mastery
                if (not node_id or item.node_id == node_id)
                and authz.can_access_bindings(workspace, "read", node_id=item.node_id)
            ]
            return {
                "mastery": [item.model_dump(mode="json") for item in visible[:limit]],
                "count": len(visible),
            }

        if tool_name == "builtin.learning.evidence.record":
            node_id = str(arguments["node_id"])
            if not authz.can_access_bindings(workspace, "write", node_id=node_id):
                raise AppError(404, "graph_node_not_found", "Graph node was not found")
            source_type = str(arguments["source_type"])
            source_id = str(arguments["source_id"])
            trace: dict[str, Any] = {
                "origin": "agent_builtin_tool",
                "source_type": source_type,
                "source_id": source_id,
            }
            payload: dict[str, Any] = {
                "node_id": node_id,
                "source_type": source_type,
                "summary": str(arguments["summary"]),
                "confidence": arguments.get("confidence", 0.5),
                "metadata": {"agent_trace": trace},
            }
            if source_type == "file":
                file_record = self.db.scalar(
                    select(FileRecord).where(
                        FileRecord.workspace_id == self.workspace_id,
                        FileRecord.id == source_id,
                    )
                )
                if file_record is None or not authz.can_access_resource(
                    workspace, "file", source_id, "read"
                ):
                    raise AppError(404, "evidence_source_not_found", "File source was not found")
                payload["file_id"] = source_id
                payload["locator"] = str(arguments.get("locator") or "")
            elif source_type == "conversation":
                message = self.db.scalar(
                    select(Message).where(
                        Message.workspace_id == self.workspace_id,
                        Message.id == source_id,
                    )
                )
                if message is None or not authz.can_access_resource(
                    workspace, "session", message.session_id, "read"
                ):
                    raise AppError(
                        404,
                        "evidence_source_not_found",
                        "Conversation message source was not found",
                    )
                trace["session_id"] = message.session_id
            elif source_type == "exercise":
                row = self.db.execute(
                    select(AnswerRecord, Exercise)
                    .join(Exercise, Exercise.id == AnswerRecord.exercise_id)
                    .where(
                        AnswerRecord.workspace_id == self.workspace_id,
                        AnswerRecord.id == source_id,
                        Exercise.workspace_id == self.workspace_id,
                    )
                ).one_or_none()
                if row is None:
                    raise AppError(404, "evidence_source_not_found", "Exercise answer was not found")
                answer, exercise = row
                if not answer.is_correct or exercise.node_id != node_id:
                    raise AppError(
                        409,
                        "evidence_source_not_eligible",
                        "Evidence requires a correct answer for the selected graph node",
                    )
                if not authz.can_access_bindings(workspace, "read", node_id=exercise.node_id):
                    raise AppError(404, "evidence_source_not_found", "Exercise answer was not found")
                trace["exercise_id"] = exercise.id
            else:
                raise AppError(422, "invalid_tool_arguments", "Unsupported evidence source type")
            evidence = EvidenceService(
                self.db, self.workspace_id, principal.user_id
            ).create(EvidenceCreateRequest.model_validate(payload))
            return {
                "evidence_id": evidence.id,
                "node_id": evidence.node_id,
                "status": evidence.status,
                "confidence": evidence.confidence,
                "trace": evidence.metadata_json.get("agent_trace", {}),
                "requires_human_decision": True,
            }

        if tool_name == "builtin.usage.summary":
            self._require_workspace_permission(authz, workspace, "workspace.read")
            return UsageService(self.db, self.workspace_id).summary(
                provider_id=arguments.get("provider_id"),
                model_id=arguments.get("model_id"),
                feature=arguments.get("feature"),
                currency=str(arguments.get("currency") or "USD"),
            ).model_dump(mode="json")

        if tool_name in {
            "builtin.usage.budget.create",
            "builtin.usage.budget.update",
        }:
            self._require_workspace_permission(authz, workspace, "workspace.manage")
            from app.domain.schemas.management import BudgetPolicyView

            billing = BillingService(self.db, self.workspace_id, principal.user_id)
            if tool_name == "builtin.usage.budget.create":
                policy = billing.create_budget_policy(
                    name=str(arguments["name"]),
                    provider_id=str(arguments["provider_id"]),
                    model_id=str(arguments["model_id"]),
                    feature=str(arguments["feature"]),
                    period=str(arguments["period"]),
                    soft_limit=arguments.get("soft_limit"),
                    hard_limit=arguments.get("hard_limit"),
                    currency=str(arguments.get("currency", "CNY")),
                    enabled=bool(arguments.get("enabled", True)),
                )
            else:
                policy = billing.update_budget_policy(
                    str(arguments["policy_id"]),
                    name=str(arguments["name"]),
                    soft_limit=arguments.get("soft_limit"),
                    hard_limit=arguments.get("hard_limit"),
                    currency=str(arguments.get("currency", "CNY")),
                    enabled=bool(arguments["enabled"]),
                )
            return BudgetPolicyView.model_validate(policy).model_dump(mode="json")

        raise AppError(
            422,
            "skill_tool_not_declarative_builtin",
            "Skill requested an unavailable built-in tool",
        )

    @staticmethod
    def _require_workspace_permission(
        authz: AuthorizationService,
        workspace: Workspace,
        permission: str,
    ) -> None:
        if permission not in authz.workspace_permissions(workspace):
            raise AppError(403, "permission_denied", f"Permission '{permission}' is required")
