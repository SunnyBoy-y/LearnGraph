from copy import deepcopy

import pytest
from jsonschema import Draft202012Validator
from pydantic import ValidationError

from app.domain.schemas.sandbox import SandboxAgentCommandRequest, SandboxAgentFileReadRequest
from app.providers.remote.openai import OpenAIResponsesProvider
from app.providers.remote.schema_compat import sanitize_json_schema, sanitize_tool_definitions
from app.services.sandbox import SandboxAgentWorkspaceService


SANDBOX_CASES = [
    (
        "sandbox_read_file",
        SandboxAgentFileReadRequest,
        [{"path": "work/a.txt"}, {"paths": ["work/a.txt"]}, {"items": [{"path": "work/a.txt"}]}],
        [{}, {"path": "work/a.txt", "paths": ["work/a.txt"]}, {"paths": ["work/a.txt"], "cursor": "next"}],
    ),
    (
        "sandbox_exec",
        SandboxAgentCommandRequest,
        [{"command": "printf ok"}, {"argv": ["printf", "ok"]}],
        [{}, {"command": "printf ok", "argv": ["printf", "ok"]}],
    ),
]


@pytest.mark.parametrize(("name", "request_model", "valid_args", "invalid_args"), SANDBOX_CASES)
def test_sandbox_tool_advertises_all_argument_modes(name, request_model, valid_args, invalid_args):
    tools = SandboxAgentWorkspaceService.agent_tool_definitions()
    tool = next(tool for tool in tools if tool["function"]["name"] == name)
    [wire_tool] = OpenAIResponsesProvider._response_tool_definitions(sanitize_tool_definitions([tool]))

    schema = wire_tool["parameters"]
    assert wire_tool["strict"] is False
    assert not {"required", "anyOf", "oneOf", "not"} & schema.keys()
    assert schema["additionalProperties"] is False
    validator = Draft202012Validator(schema)
    for args in valid_args:
        validator.validate(args)
        request_model.model_validate({"chat_session_id": "chat", **args})
    for args in invalid_args:
        with pytest.raises(ValidationError):
            request_model.model_validate({"chat_session_id": "chat", **args})


@pytest.mark.parametrize(
    ("schema", "examples"),
    [
        ({"anyOf": [{"required": ["a"]}, {"required": ["b"]}]}, [{}, {"a": 1}, {"b": 2}, {"a": 1, "b": 2}]),
        (
            {"oneOf": [
                {"required": ["a"], "not": {"required": ["b"]}},
                {"required": ["b"], "not": {"required": ["a"]}},
            ]},
            [{}, {"a": 1}, {"b": 2}, {"a": 1, "b": 2}],
        ),
        ({"oneOf": [{"type": "string"}, {"type": "array"}]}, ["word", ["word"], 42]),
        ({"type": ["string", "array", "null"]}, ["word", ["word"], None, 42]),
        ({"anyOf": [{"type": "string"}, {"type": "array"}, {"type": "null"}]}, ["word", ["word"], None, 42]),
        ({"type": "string", "anyOf": [{"type": "string"}, {"type": "null"}]}, ["word", None, 42]),
        (
            {"not": {"anyOf": [{"required": ["a"]}, {"required": ["b"]}]}},
            [{}, {"a": 1}, {"b": 2}],
        ),
    ],
)
def test_genuine_unions_keep_all_branches(schema, examples):
    original = deepcopy(schema)
    converted = sanitize_json_schema(schema)
    assert schema == original
    assert "Accepted alternatives (JSON Schema)" in converted["description"]
    for args in examples:
        if Draft202012Validator(original).is_valid(args):
            assert Draft202012Validator(converted).is_valid(args)


def test_nullable_compatibility_preserves_nested_schema_constraints():
    schema = {
        "type": "object",
        "properties": {
            "label": {"type": ["string", "null"], "maxLength": 10},
            "entries": {
                "type": "array",
                "items": {"anyOf": [{"type": "integer", "minimum": 1}, {"type": "null"}]},
            },
        },
        "required": ["entries"],
        "additionalProperties": False,
    }
    converted = sanitize_json_schema(schema)
    assert converted["properties"]["label"] == {"type": "string", "nullable": True, "maxLength": 10}
    assert converted["properties"]["entries"]["items"] == {"type": "integer", "minimum": 1, "nullable": True}
    assert converted["required"] == ["entries"]
    assert converted["additionalProperties"] is False
