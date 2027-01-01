"""Discovery tool names, limits and schemas used by the runtime and MCP catalogue."""

from typing import Any

# Always-available Agent discovery tools (progressive disclosure).
CAPABILITY_SEARCH_FUNCTION_NAME = "lg_capability_search"
CAPABILITY_ACTIVATE_FUNCTION_NAME = "lg_capability_activate"
CAPABILITY_SEARCH_MAX_QUERY_CHARS = 500
CAPABILITY_SEARCH_MAX_RESULTS = 8
CAPABILITY_ACTIVATE_MAX_IDS = 4
CAPABILITY_FAMILIES = ("skill", "mcp", "builtin_extension", "runtime")
CAPABILITY_KINDS = (
    "builtin_tool",
    "skill_package",
    "declarative_skill",
    "mcp_server",
    "mcp_tool",
)


def search_definition() -> dict[str, Any]:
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


def activate_definition() -> dict[str, Any]:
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
