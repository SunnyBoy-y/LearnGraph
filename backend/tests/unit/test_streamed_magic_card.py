"""Unit tests for incremental Magic Card JSON & HTML streaming."""
import json

from app.providers.ports.model import ProviderStreamEvent
from app.services.rich_response import UICommandEvent, rich_events
from app.services.streamed_magic_card import (
    MagicCardArgumentStream,
    extract_streaming_html_snapshot,
)


def test_extract_streaming_html_snapshot_splits_css_withholds_scripts_and_trims_unclosed_tag():
    partial = (
        "<!doctype html><html><head><style>.card{padding:12px}</style></head>"
        '<body><div class="card"><h3>今日学习计划</h3>'
        '<button onclick="alert(1)">开始</button>'
        '<script>window.__ran = true;</script>'
        '<div class="task">高频词汇</div>'
        '<div class="half-tag'
    )
    snap = extract_streaming_html_snapshot(partial)
    assert ".card{padding:12px}" in snap["styles"]
    assert "<h3>今日学习计划</h3>" in snap["body_html"]
    assert '<div class="task">高频词汇</div>' in snap["body_html"]
    assert "onclick=" not in snap["body_html"]
    assert "<script" not in snap["body_html"]
    assert "half-tag" not in snap["body_html"]
    assert snap["has_pending_script"] is True
    assert snap["node_chunks"] >= 2


def test_magic_card_argument_stream_emits_progressively_and_decodes_unicode():
    args = json.dumps(
        {
            "title": "今日学习计划",
            "card_id": "study-plan-1",
            "display_mode": "inline",
            "height_mode": "auto",
            "preview_html": (
                "<style>.wrap{display:grid;gap:8px}</style>"
                '<div class="wrap">'
                "<h3>大学英语六级</h3>"
                "<p>复习核心词汇与听力训练</p>"
                "<script>console.log('ready')</script>"
                "</div>"
            ),
        },
        ensure_ascii=True,
    )
    stream = MagicCardArgumentStream()
    emitted = []
    step = 48
    for idx in range(0, len(args), step):
        chunk = args[idx : idx + step]
        preview = stream.feed(chunk)
        if preview is not None:
            emitted.append(preview)

    assert len(emitted) >= 2
    assert emitted[0]["title"] == "今日学习计划"
    assert emitted[-1]["card_id"] == "study-plan-1"
    assert ".wrap{display:grid;gap:8px}" in emitted[-1]["stream_styles"]
    assert "<h3>大学英语六级</h3>" in emitted[-1]["stream_body_html"]
    assert "<script" not in emitted[-1]["stream_body_html"]
    assert emitted[-1]["has_pending_script"] is True


def test_rich_events_emits_magic_card_preview_and_rollback_on_malformed_delta():
    raw = json.dumps(
        {
            "title": "进度卡片",
            "preview_html": "<style>.box{padding:8px}</style><div class='box'><h3>标题</h3><p>内容段落</p></div>",
        },
        ensure_ascii=False,
    )
    mid = raw.index("<p>")
    events = [
        ProviderStreamEvent(
            "tool_call_delta",
            tool_calls=[
                {
                    "id": "call_1",
                    "index": 0,
                    "function": {"name": "canvas_emit_magic_card", "arguments": raw[:mid]},
                }
            ],
        ),
        ProviderStreamEvent(
            "tool_call_delta",
            tool_calls=[
                {
                    "id": "call_1",
                    "index": 0,
                    "function": {"name": "canvas_emit_magic_card", "arguments": raw[mid:]},
                }
            ],
        ),
        ProviderStreamEvent("completed", finish_reason="tool_calls"),
    ]
    out = list(rich_events(events, tool_names={"canvas_emit_magic_card"}, allow_tool_calls=True))
    ui_cmds = [item.command for item in out if isinstance(item, UICommandEvent)]
    assert len(ui_cmds) >= 2
    assert all("_magic_card_preview" in cmd for cmd in ui_cmds)
    assert "<p>内容段落</p>" in ui_cmds[-1]["card"]["stream_body_html"]
