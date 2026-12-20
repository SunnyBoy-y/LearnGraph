"""Cross-provider JSON Schema sanitization for Agent tool definitions.

OpenAI-compatible gateways that translate ``tools`` into Gemini
``function_declarations`` enforce the Gemini ``FunctionDeclaration``
subset of JSON Schema (an OpenAPI 3.0 style object).  Two constructs used
by LearnGraph's tool definitions break that subset and make the upstream
stream fail with HTTP 400:

- ``"type": ["string", "null"]`` — the protobuf ``type`` field is not
  repeating, so the array form is rejected with ``Proto field is not
  repeating, cannot start list``.
- ``{"type": "null"}`` as a standalone branch inside ``anyOf``/``oneOf``
  — ``null`` is not a valid standalone type in the Gemini subset.

Normalize simple nullable schemas to a single type with an OpenAPI
``nullable`` hint. Describe other alternatives without narrowing the
schema, so every original valid argument remains available to the model.
"""

from __future__ import annotations

import json
from typing import Any

_UNION_KEYS = ("anyOf", "oneOf")
# Keywords whose values are themselves schema maps that must be walked.
_SCHEMA_MAP_KEYS = ("properties", "$defs", "definitions", "patternProperties")


def sanitize_json_schema(node: Any) -> Any:
    """Copy a schema, retaining all valid alternatives in a compatible form."""

    if isinstance(node, list):
        return [sanitize_json_schema(item) for item in node]
    if not isinstance(node, dict):
        return node

    result: dict[str, Any] = {}

    raw_type = node.get("type")
    if isinstance(raw_type, list) and len(raw_type) == 2 and "null" in raw_type:
        non_null = [item for item in raw_type if item != "null"]
        if len(non_null) == 1:
            result["nullable"] = True
            result["type"] = non_null[0]

    alternative_notes: list[str] = []
    for key, value in node.items():
        if key == "not":
            converted = sanitize_json_schema(value)
            if converted != value:
                alternative_notes.append(f"not: {json.dumps(value, ensure_ascii=True, separators=(',', ':'))}")
            else:
                result[key] = converted
            continue
        if key in _UNION_KEYS and isinstance(value, list) and len(value) == 2 and {"type": "null"} in value:
            branch = next((item for item in value if item != {"type": "null"}), None)
            if isinstance(branch, dict) and (
                isinstance(branch.get("type"), str) or isinstance(branch.get("$ref"), str)
            ) and not branch.keys() & node.keys() and not branch.keys() & result.keys():
                # Keep sibling constraints rather than overwriting them on flattening.
                result.update(sanitize_json_schema(branch))
                result["nullable"] = True
                continue
        if key in _UNION_KEYS and isinstance(value, list):
            alternative_notes.append(f"{key}: {json.dumps(value, ensure_ascii=True, separators=(',', ':'))}")
            continue
        if key == "type" and key in result:
            continue
        if key == "type" and isinstance(value, list):
            alternative_notes.append(f"type: {json.dumps(value, ensure_ascii=True, separators=(',', ':'))}")
            continue
        if key in _SCHEMA_MAP_KEYS and isinstance(value, dict):
            result[key] = {
                str(name): sanitize_json_schema(item)
                for name, item in value.items()
            }
            continue
        result[key] = sanitize_json_schema(value)

    if alternative_notes:
        description = result.get("description")
        notes = "Accepted alternatives (JSON Schema): " + "; ".join(alternative_notes)
        result["description"] = f"{description}\n{notes}" if isinstance(description, str) and description else notes
    return result


def sanitize_tool_definitions(
    tools: list[dict[str, Any]], *, preserve_schema: bool = False
) -> list[dict[str, Any]]:
    """Sanitize a list of tool definitions for cross-provider compatibility.

    Accepts the OpenAI Chat Completions shape
    (``{"type": "function", "function": {"name", "description",
    "parameters"}}``), the Responses shape (``{"type": "function",
    "name", "parameters"}``) and the Anthropic shape (``{"name",
    "description", "input_schema"}``).  Only the parameter schema is
    rewritten; the outer tool structure is preserved so providers can
    still apply their own conversions afterwards.
    """

    if preserve_schema:
        # Native schemas and compatible subsets are distinct wire contracts.
        from copy import deepcopy
        return deepcopy(tools)
    sanitized: list[dict[str, Any]] = []
    for tool in tools:
        if not isinstance(tool, dict):
            sanitized.append(tool)
            continue
        copy = dict(tool)
        function = copy.get("function")
        if isinstance(function, dict):
            function_copy = dict(function)
            parameters = function_copy.get("parameters")
            if isinstance(parameters, dict):
                function_copy["parameters"] = sanitize_json_schema(parameters)
            copy["function"] = function_copy
        elif isinstance(copy.get("parameters"), dict):
            copy["parameters"] = sanitize_json_schema(copy["parameters"])
        elif isinstance(copy.get("input_schema"), dict):
            copy["input_schema"] = sanitize_json_schema(copy["input_schema"])
        sanitized.append(copy)
    return sanitized
