from types import SimpleNamespace

from app.providers.remote.openai import OpenAIResponsesProvider
from app.providers.remote.schema_compat import sanitize_tool_definitions
from app.services.agent_runtime import AgentToolRuntime, _classify_tool_failure
from app.services.agent_tool_batch import PARALLEL_SAFE_TOOL_NAMES
from app.services.desktop_coding import definitions as desktop_coding_tools
from app.services.desktop_commands import definition as desktop_cmd_tool
from app.services.desktop_files import definitions as desktop_file_tools
from app.services.feishu_ecosystem import tool_definitions as feishu_tools
from app.services.mcp_skills import BUILTIN_TOOL_SPECS
from app.services.runtime_tool_catalog import compact_definitions
from app.services.sandbox import SandboxAgentWorkspaceService


def _collect_all_tool_definitions() -> list[dict]:
    rt = SimpleNamespace(fetch_provider=None, search_provider=None)
    all_defs: list[dict] = []
    all_defs.extend(AgentToolRuntime._voice_practice_tool_definitions())
    all_defs.extend(AgentToolRuntime._learning_orchestration_tool_definitions())
    all_defs.extend(AgentToolRuntime._memory_tool_definitions())
    all_defs.extend(AgentToolRuntime._session_retrieval_tool_definitions())
    all_defs.extend(AgentToolRuntime._canvas_tool_definitions())
    all_defs.extend(AgentToolRuntime._clock_tool_definitions())
    all_defs.extend(AgentToolRuntime._runtime_snapshot_tool_definitions())
    all_defs.extend(AgentToolRuntime._subapp_observe_tool_definitions())
    all_defs.extend(AgentToolRuntime._subapp_patch_state_tool_definitions())
    all_defs.extend(AgentToolRuntime._session_file_tool_definitions(native=False))
    all_defs.extend(AgentToolRuntime._external_acquisition_tool_definitions())
    all_defs.extend(AgentToolRuntime._fetch_tool_definitions(rt))
    all_defs.extend(AgentToolRuntime._web_tool_definitions(rt))
    all_defs.extend(SandboxAgentWorkspaceService.agent_tool_definitions())
    all_defs.extend(feishu_tools())
    all_defs.extend(desktop_coding_tools())
    all_defs.extend(desktop_file_tools())
    all_defs.append(desktop_cmd_tool())
    for spec in BUILTIN_TOOL_SPECS.values():
        all_defs.append({
            "type": "function",
            "function": {
                "name": spec["function_name"],
                "description": spec.get("description", ""),
                "parameters": spec["parameters"],
            },
        })
    return all_defs


def test_runtime_snapshot_uses_session_goal_graph_and_durable_files(monkeypatch):
    import json
    from unittest.mock import Mock

    from app.services import session_files
    from app.services.agent_handlers import goals

    db = Mock()
    runtime = AgentToolRuntime(
        workspace_id="w", actor_id="u", extensions=SimpleNamespace(db=db),
        search_provider=None, sandbox=None, sandbox_authorized=False,
    )
    goal = SimpleNamespace(id="goal", title="Math", status="confirmed")
    monkeypatch.setattr(goals, "load_session_goal", lambda *_: (None, goal, SimpleNamespace(id="graph")))
    collect = Mock(return_value=[{}, {}])
    monkeypatch.setattr(session_files, "collect_session_files", collect)
    content, _, _ = runtime._agent_runtime_snapshot(chat_session_id="s")
    snapshot = json.loads(content)
    assert snapshot["goal"] == {"id": "goal", "title": "Math", "status": "confirmed", "graph_id": "graph"}
    assert snapshot["resources"]["session_files_count"] == 2
    collect.assert_called_once_with(db, workspace_id="w", session_id="s", settings=None, include_native=False)


def test_tool_contract_linter_and_responses_strict_false():
    all_defs = _collect_all_tool_definitions()
    assert len(all_defs) >= 100
    wire_tools = OpenAIResponsesProvider._response_tool_definitions(
        sanitize_tool_definitions(all_defs)
    )
    by_name = {tool["name"]: tool for tool in wire_tools}

    for tool in wire_tools:
        params = tool["parameters"]
        props = params.get("properties", {})
        required = set(params.get("required", []))
        assert required <= set(props.keys()), f"{tool['name']} has unknown required keys"
        if tool.get("strict") is True:
            assert required == set(props.keys())
        else:
            assert tool["strict"] is False
        for prop_name, prop_schema in props.items():
            desc = str(prop_schema.get("description") or "").lower()
            if prop_name in required:
                assert "optional" not in desc and "omit" not in desc, (
                    f"{tool['name']}.{prop_name} is required but described as optional"
                )

    assert "session_id" not in by_name["list_session_files"]["parameters"].get("required", [])
    assert "goal_id" not in by_name["lg_goal_read"]["parameters"].get("required", [])
    roadmap_req = by_name["lg_roadmap_read"]["parameters"].get("required", [])
    assert "goal_id" not in roadmap_req and "roadmap_id" not in roadmap_req
    edit_props = by_name["sandbox_edit_file"]["parameters"]["properties"]
    assert "expected_sha256" not in by_name["sandbox_edit_file"]["parameters"].get("required", [])
    assert "optional" in edit_props["expected_sha256"]["description"].lower()


def test_runtime_catalog_defers_specialist_tools_for_web_and_desktop():
    items = [
        {"function": {"name": name, "description": name}}
        for name in (
            "lg_capability_search",
            "lg_capability_activate",
            "lg_scheduled_tasks",
            "feishu_doc_manage",
            "feishu_calendar_manage",
            "transcribe_audio",
            "download_github_source",
            "get_news",
            "subapp_observe",
        )
    ]
    visible, descriptors = compact_definitions(
        items,
        management_names={"lg_scheduled_tasks"},
        active_ids=set(),
        active_families=set(),
        progressive=True,
    )
    visible_names = {d["function"]["name"] for d in visible}
    assert {"lg_capability_search", "lg_capability_activate", "lg_scheduled_tasks"} <= visible_names
    assert not ({"feishu_doc_manage", "feishu_calendar_manage", "transcribe_audio", "download_github_source", "get_news", "subapp_observe"} & visible_names)
    desc_by_name = {d["name"]: d for d in descriptors}
    assert desc_by_name["feishu_doc_manage"]["activation_required"] is True
    assert desc_by_name["transcribe_audio"]["activation_required"] is True


def test_tool_failure_classification_and_runtime_snapshot():
    import json

    conflict = _classify_tool_failure("sandbox_file_conflict", "sha256 mismatch")
    assert conflict["category"] == "conflict"
    assert conflict["retryable"] is True
    assert conflict["side_effects"] == "none"
    assert conflict["recovery"]["suggested_tool"] == "sandbox_read_file"

    not_found = _classify_tool_failure("session_file_not_found", "missing file_id")
    assert not_found["category"] == "not_found"
    assert not_found["recovery"]["suggested_tool"] == "list_session_files"

    rt = SimpleNamespace(
        _result_max_bytes=65536,
        settings=None,
        workspace_id="ws",
        actor_id="user",
        _result_session_id="sess",
        _bounded_content=lambda val: (json.dumps(val), False),
        sandbox=None,
        sandbox_authorized=False,
        _native_browser_available=False,
        db=None,
        _success=lambda data, meta, sources: (json.dumps(data), meta, sources),
    )
    content, meta, _ = AgentToolRuntime._failure(rt, "invalid_tool_arguments", "bad field")
    parsed = json.loads(content)
    assert parsed["ok"] is False
    assert parsed["error"] == "invalid_tool_arguments"
    assert parsed["category"] == "validation"
    assert parsed["retryable"] is True
    assert parsed["side_effects"] == "none"
    assert meta["error_category"] == "validation"

    assert "agent_runtime_snapshot" in PARALLEL_SAFE_TOOL_NAMES
    snap_content, snap_meta, _ = AgentToolRuntime._agent_runtime_snapshot(rt, chat_session_id="sess")
    snap = json.loads(snap_content)
    assert snap["environment"]["mode"] == "web"
    assert snap_meta["tool"] == "agent_runtime_snapshot"
