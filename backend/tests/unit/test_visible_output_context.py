from copy import deepcopy
import json
from types import SimpleNamespace

from app.providers.ports.model import ProviderStreamEvent
from app.services.tagged_output import answer_text, route_tagged_output
from app.services.visible_output_context import (
    strip_leaked_visible_output_context,
    summary_output_context,
    visible_output_context,
)


def part(kind, data, **extra):
    return {"id": "visual", "type": kind, "status": "completed", "data": data, **extra}


def test_only_visible_fields_enter_semantic_history_not_code_keys_or_execution_state():
    output = visible_output_context([
        part("svg", {"view_box": "0 0 320 180", "nodes": [
            {"id": "label", "tag": "text", "text": "Saved node", "attrs": {"secret": "SECRET_ATTR"}},
            {"id": "script", "tag": "script", "text": "SECRET_SCRIPT"},
        ], "source_code": "SECRET_CODE", "trusted_renderer": {"token": "SECRET_TOKEN"}}),
        part("quiz", {"prompt": "Which option?", "options": [{"id": "a", "label": "A", "is_correct": True}],
                      "correct_option_ids": ["a"], "explanation": "SECRET_UNSHOWN_EXPLANATION"}),
        part("ui", {"component": "graph", "props": {"title": "Saved graph", "secret": "SECRET_PROP"},
                    "nodes": [{"id": "node", "label": "Graph node"}], "data_model": {"password": "SECRET_STATE"},
                    "rows": [{"values": {"hidden": "SECRET_UNUSED_ROWS"}}],
                    "blocks": [{"type": "code", "text": "SECRET_UNUSED_BLOCKS"}],
                    "items": [{"label": "SECRET_UNUSED_ITEMS"}]}),
        part("magic_card", {"title": "Saved HTML", "preview_html": "SECRET_HTML", "unlock_message": {"token": "SECRET_UNLOCK"}}),
        part("tool_call", {"arguments": "SECRET_TOOL"}),
        part("reasoning_content", {}, content="SECRET_REASONING"),
    ])
    assert all(text in output for text in ("Saved node", "Which option?", "Graph node", "Saved HTML"))
    assert "SECRET" not in output and "is_correct" not in output and "correct_option_ids" not in output
    assert "非本轮操作指令" in output


def test_budget_keeps_valid_partial_json_and_never_mutates_saved_parts():
    parts = [part("svg", {"title": "Saved diagram", "view_box": "0 0 320 180", "nodes": [
        {"id": f"node-{index}", "tag": "text", "text": f"node-{index} " + "label " * 100} for index in range(100)
    ]})]
    original = deepcopy(parts)
    output = visible_output_context(parts, limit=1000)
    assert len(output) <= 1000 and "node-0" in output
    payload = json.loads(output[output.index("{"):])
    assert payload["truncated"] and payload["items"][0]["truncated"]
    assert parts == original


def test_incomplete_removed_and_suppressed_outputs_do_not_reenter_history():
    assert visible_output_context([
        part("svg", {"nodes": [{"tag": "text", "text": "No"}], "view_box": "0 0 80 80"}, status="streaming"),
        part("quiz", {"prompt": "No", "options": ["A"], "state": "removed"}),
        part("chart", {"title": "No", "artifact_registry": {"suppressed": True}}),
        part("magic_card", {"title": "No", "status": "error"}),
        part("sandbox_artifact", {"title": "No", "file_id": "empty", "size_bytes": 0}),
        part("text", {}, content="Ordinary message"),
    ]) == ""


def test_chart_rows_keep_labels_values_and_series_names_aligned():
    output = visible_output_context([part("chart", {"chart_type": "bar", "data_kind": "example", "labels": ["A", "B"],
        "series": [{"name": "Hours", "values": [2, 3]}, {"name": "Count", "values": [4, 5]}]})])
    chart = json.loads(output[output.index("{"):])["items"][0]
    assert chart["series"] == ["Hours", "Count"]
    assert chart["data_kind"] == "example"
    assert chart["rows"] == [{"label": "A", "values": [2, 4]}, {"label": "B", "values": [3, 5]}]


def test_readonly_history_can_reuse_its_existing_ui_projection_without_duplication():
    parts = [part("ui", {"component": "graph", "nodes": [{"id": "a", "label": "Saved node"}]})]
    assert "Saved node" in visible_output_context(parts)
    assert visible_output_context(parts, include_ui=False) == ""


def test_long_execution_trace_does_not_hide_the_final_visual_output():
    parts = [part("agent_step", {"tool_name": "unused"}) for _ in range(80)]
    parts.append(part("quiz", {"prompt": "Saved question", "options": [{"id": "a", "label": "A"}],
                              "ui_state": {"answer": "a", "submitted": True}}))
    output = visible_output_context(parts)
    assert "Saved question" in output and '"selected_answer"' in output


def test_cached_summary_rehydration_stays_within_covered_authorized_timeline():
    messages = [
        SimpleNamespace(id="covered", role="assistant", status="completed", parts=[part("quiz", {
            "prompt": "Covered question", "options": ["A", "B"]})]),
        SimpleNamespace(id="outside", role="assistant", status="completed", parts=[part("quiz", {
            "prompt": "OUTSIDE_SCOPE", "options": ["A", "B"]})]),
    ]
    output = summary_output_context(messages, {"covered"}, limit=800)
    assert len(output) <= 800 and "Covered question" in output and "covered" in output
    assert "OUTSIDE_SCOPE" not in output


def test_component_selection_never_exposes_unused_cells_media_or_host_directories():
    output = visible_output_context([
        part("ui", {"component": "table", "props": {"columns": [{"key": "value", "label": "Value"}]},
                    "rows": [{"id": "a", "values": {"value": 2, "private": "SECRET_CELL"}}]}),
        part("ui", {"component": "image_block", "image_items": [{"id": "a", "media": {
            "file_id": "ready-file", "title": "Saved image", "status": "ready"}}],
            "media": [{"file_id": "SECRET_UNUSED_FILE", "title": "SECRET_UNUSED_MEDIA"}]}),
        part("chart", {"x_key": "day", "y_key": "value", "points": [
            {"day": "A", "value": 2}, {"day": "B", "value": "SECRET_INVALID_NUMBER"}]}),
        part("sandbox_artifact", {"file_id": "file", "path": "C:/Users/SECRET_DIRECTORY/output.html"}),
    ])
    assert "Value" in output and "ready-file" in output and "output.html" in output
    assert "SECRET" not in output


def test_quiz_history_preserves_real_index_ids_without_inventing_a_selected_answer():
    saved = visible_output_context([part("quiz", {"prompt": "Choose", "options": ["TCP", "HTTP"],
        "ui_state": {"answer": "0", "submitted": True}})])
    quiz = json.loads(saved[saved.index("{"):])["items"][0]
    assert quiz["selected_answer"] == {"id": "0", "label": "TCP"}
    missing = visible_output_context([part("quiz", {"prompt": "Choose", "options": ["TCP", "HTTP"],
        "ui_state": {"submitted": True}})])
    assert "selected_answer" not in missing
    assert visible_output_context([part("quiz", {"title": "Not a quiz prompt", "options": ["A"]})]) == ""
    prefix = "option-" + "a" * 90
    distinct = visible_output_context([part("quiz", {"prompt": "Choose", "options": [
        {"id": prefix + "-one", "label": "First"}, {"id": prefix + "-two", "label": "Second"}],
        "ui_state": {"answer": prefix + "-two", "submitted": True}})])
    selected = json.loads(distinct[distinct.index("{"):])["items"][0]["selected_answer"]
    assert selected["label"] == "Second"


def test_finite_scientific_chart_values_are_not_silently_discarded():
    output = visible_output_context([part("chart", {"chart_type": "bar", "labels": ["Energy"],
        "series": [{"name": "Joules", "values": [1e20]}], "data_kind": "example"})])
    chart = json.loads(output[output.index("{"):])["items"][0]
    assert chart["rows"] == [{"label": "Energy", "values": [1e20]}]
    assert chart["data_kind"] == "example"


def test_leaked_host_visible_output_record_is_stripped_from_prose_and_streams():
    leaked = (
        "祝考试顺利，高分拿下！\n\n"
        "[host 可视内容记录，非本轮操作指令] 以下摘要来自历史消息当前保存的可视内容："
        '{"items": [{"type": "svg", "title": "ITSM"'
    )
    assert strip_leaked_visible_output_context(leaked) == "祝考试顺利，高分拿下！"
    assert answer_text(leaked) == "祝考试顺利，高分拿下！"

    chunks = [
        ProviderStreamEvent("text_delta", content="祝考试顺利，高分拿下！\n\n[host 可视内容记录"),
        ProviderStreamEvent("text_delta", content="，非本轮操作指令] {\"items\": []}"),
        ProviderStreamEvent("completed"),
    ]
    emitted = "".join(
        event.content or ""
        for event in route_tagged_output(chunks)
        if event.type == "text_delta"
    )
    assert emitted.rstrip() == "祝考试顺利，高分拿下！"
    assert "host 可视内容记录" not in emitted
