from __future__ import annotations

from app.services.acp.event_mapper import ACPTurnEventMapper


def test_event_mapper_translates_stream_updates_and_meta() -> None:
    mapper = ACPTurnEventMapper(session_id="chat-1", message_id="msg-1")

    events = []
    events.extend(
        mapper.apply_notification(
            {
                "sessionUpdate": "agent_thought_chunk",
                "content": {"type": "text", "text": "Think "},
            }
        )
    )
    events.extend(
        mapper.apply_notification(
            {
                "sessionUpdate": "agent_thought_chunk",
                "content": {"type": "text", "text": "step."},
            }
        )
    )
    events.extend(
        mapper.apply_notification(
            {
                "sessionUpdate": "plan",
                "entries": [{"content": "Inspect code", "status": "in_progress"}],
            }
        )
    )
    events.extend(
        mapper.apply_notification(
            {
                "sessionUpdate": "tool_call",
                "toolCallId": "tc-1",
                "title": "Read file",
                "kind": "read",
                "status": "in_progress",
            }
        )
    )
    events.extend(
        mapper.apply_notification(
            {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tc-1",
                "status": "completed",
                "rawOutput": {"lines": 42},
            }
        )
    )
    events.extend(
        mapper.apply_notification(
            {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "Hello "},
            }
        )
    )
    events.extend(
        mapper.apply_notification(
            {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "world"},
            }
        )
    )
    events.extend(
        mapper.apply_notification(
            {
                "sessionUpdate": "available_commands_update",
                "availableCommands": [{"name": "plan", "description": "Plan mode"}],
            }
        )
    )
    events.extend(
        mapper.apply_notification(
            {"sessionUpdate": "usage_update", "used": 120, "size": 1000}
        )
    )
    events.extend(
        mapper.apply_notification(
            {"sessionUpdate": "current_mode_update", "currentModeId": "plan"}
        )
    )

    assert any(e["type"] == "acp.session_meta" and e["key"] == "usage" for e in events)
    assert mapper.meta_updates["current_mode"] == "plan"
    assert mapper.meta_updates["usage"] == {"used": 120, "size": 1000}

    text, parts = mapper.finalize("completed")
    assert text == "Hello world"
    part_types = [p["type"] for p in parts]
    assert part_types == ["reasoning_content", "agent_step", "tool_call", "text"]
    assert parts[0]["content"] == "Think step."
    assert parts[1]["status"] == "completed"
    assert parts[2]["status"] == "completed"
    assert parts[2]["data"]["output"] == {"lines": 42}
    assert parts[3]["content"] == "Hello world"


def test_event_mapper_populates_tool_name_locations_and_diff_summary() -> None:
    mapper = ACPTurnEventMapper(session_id="chat-2", message_id="msg-2")
    mapper.apply_notification(
        {
            "sessionUpdate": "tool_call",
            "toolCallId": "tc-diff",
            "title": "Edit README.md",
            "kind": "edit",
            "status": "completed",
            "locations": [{"path": "README.md", "line": 12}],
            "content": [
                {
                    "type": "diff",
                    "path": "README.md",
                    "oldText": "old line",
                    "newText": "new line",
                },
                {"type": "content", "content": {"type": "text", "text": "Applied patch"}},
                {"type": "terminal", "terminalId": "term-1"},
            ],
        }
    )

    _, parts = mapper.finalize("completed")
    assert len(parts) == 1
    part = parts[0]
    assert part["data"]["tool_name"] == "Edit README.md"
    assert part["data"]["locations"] == [{"path": "README.md", "line": 12}]
    assert part["data"]["content"][0]["type"] == "diff"
    assert "diff: README.md" in part["content"]
    assert "Applied patch" in part["content"]
    assert "terminal: term-1" in part["content"]


def test_event_mapper_handles_list_chunks_and_config_model_meta() -> None:
    mapper = ACPTurnEventMapper(session_id="chat-3", message_id="msg-3")
    events = mapper.apply_notification(
        {
            "sessionUpdate": "agent_message_chunk",
            "content": [
                {"type": "text", "text": "Part 1 "},
                {"type": "text", "text": "Part 2"},
            ],
        }
    )
    meta_events = mapper.apply_notification(
        {
            "sessionUpdate": "config_option_update",
            "configOptions": [
                {"id": "model", "name": "Model", "type": "select", "currentValue": "gpt-5"},
            ],
        }
    )
    assert events and events[0]["part"]["content_delta"] == "Part 1 Part 2"
    assert mapper.meta_updates["current_model"] == "gpt-5"
    assert any(e["type"] == "acp.session_meta" and e["key"] == "current_model" and e["value"] == "gpt-5" for e in meta_events)
    text, _ = mapper.finalize("completed")
    assert text == "Part 1 Part 2"
