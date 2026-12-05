from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from app.core.errors import AppError
from app.services.agent_runtime import AgentToolRuntime
from app.services.browser_page_read import BROWSER_SCRIPT, PROFILE_BROWSER_SCRIPT, read_browser_page
from app.services.web_monitor import (
    WebMonitorService,
    detect_adapter_type,
    discourse_json_url,
    parse_discourse_payload,
    parse_rss_payload,
)
from app.services.web_tool_policy import classify_web_failure


def _fake_sandbox(stdout_payload: dict | None = None, *, exit_code: int = 0, stderr: str = ""):
    written: dict[str, str] = {}

    def exec_tool(name, args, **_kwargs):
        if name == "sandbox_write_file":
            written[args["path"]] = args["content"]
            return {"status": "completed"}
        if name == "sandbox_exec":
            stdout = f"LG_BROWSER_RESULT:{json.dumps(stdout_payload)}\n" if stdout_payload else ""
            return {"status": "completed", "exit_code": exit_code, "stdout": stdout, "stderr": stderr}
        return {"status": "completed"}

    return SimpleNamespace(
        execute_agent_tool=exec_tool,
        agent_tool_definitions=lambda: [],
        written=written,
    )


def test_browser_script_supports_markdown_and_storage_state():
    assert "browser_markdown" in BROWSER_SCRIPT
    assert "storageState" not in BROWSER_SCRIPT
    assert "contextOptions.storageState = config.storage_state" in PROFILE_BROWSER_SCRIPT
    assert "LG_BROWSER_ERROR:" in BROWSER_SCRIPT


def test_browser_read_page_passes_authorized_profile_and_interactions(monkeypatch):
    monkeypatch.setattr("app.services.browser_page_read._authorized_url", lambda *_: None)
    monkeypatch.setattr("app.providers.remote.fetch.require_public_http_url", lambda *_: "linux.do")
    sandbox = _fake_sandbox({
        "url": "https://linux.do/t/3302865",
        "title": "Test Topic",
        "description": "Topic desc",
        "links": [{"title": "Home", "url": "https://linux.do"}],
        "extracted_by": "browser_markdown",
        "content": "# Test Topic\n\nBody text",
        "content_truncated": False,
    })
    result, sources = read_browser_page(
        sandbox,
        {"url": "https://linux.do/t/3302865", "profile_id": "prof-1", "scroll_pages": 2, "wait_for_selector": ".topic-body"},
        chat_session_id="chat-1",
        allowed_domains=["linux.do"],
        agent_authorized=True,
        profile_resolver=lambda pid, url: {"cookies": [{"name": "sid", "value": "secret", "domain": "linux.do"}], "origins": []},
    )
    assert result["session_mode"] == "authorized_profile"
    assert result["extracted_by"] == "browser_markdown"
    assert len(sources) == 1
    config_files = [v for k, v in sandbox.written.items() if "input-" in k]
    assert len(config_files) == 1
    cfg = json.loads(config_files[0])
    assert cfg["scroll_pages"] == 2
    assert cfg["wait_for_selector"] == ".topic-body"
    assert cfg["storage_state"]["cookies"][0]["name"] == "sid"


def test_browser_read_page_rejects_user_session_without_profile(monkeypatch):
    monkeypatch.setattr("app.services.browser_page_read._authorized_url", lambda *_: None)
    sandbox = _fake_sandbox()
    with pytest.raises(AppError) as exc:
        read_browser_page(
            sandbox,
            {"url": "https://linux.do/t/3302865", "use_user_session": True},
            chat_session_id="chat-1",
            allowed_domains=["linux.do"],
            agent_authorized=True,
        )
    assert exc.value.code == "browser_user_session_not_authorized"


def test_browser_read_page_extracts_diagnostic_from_stderr(monkeypatch):
    monkeypatch.setattr("app.services.browser_page_read._authorized_url", lambda *_: None)
    sandbox = _fake_sandbox(
        exit_code=1,
        stderr='LG_BROWSER_ERROR:{"stage":"http_status_error","http_status":403}\n',
    )
    with pytest.raises(AppError) as exc:
        read_browser_page(
            sandbox,
            {"url": "https://linux.do/t/3302865"},
            chat_session_id="chat-1",
            allowed_domains=["linux.do"],
            agent_authorized=True,
        )
    assert exc.value.details["diagnostic"]["http_status"] == 403
    assert exc.value.details["diagnostic"]["stage"] == "http_status_error"


def test_fetch_web_page_falls_back_to_sandbox_browser_when_fetch_provider_missing(monkeypatch):
    monkeypatch.setattr("app.services.browser_page_read._authorized_url", lambda *_: None)
    monkeypatch.setattr("app.providers.remote.fetch.require_public_http_url", lambda *_: "example.com")
    sandbox = _fake_sandbox({
        "url": "https://example.com/post",
        "title": "Example",
        "extracted_by": "browser_markdown",
        "content": "# Example\n\nRendered content",
        "content_truncated": False,
    })
    extensions = SimpleNamespace(db=MagicMock(), list_servers=lambda: [])
    runtime = AgentToolRuntime(
        workspace_id="ws-1",
        actor_id="user-1",
        search_provider=None,
        fetch_provider=None,
        extensions=extensions,
        sandbox=sandbox,
        sandbox_authorized=True,
    )
    runtime._web_fetch_policy = lambda: {"allowed_domains": ["example.com"], "allow_without_confirmation": False}
    content, meta, sources = runtime.execute(
        {"function": {"name": "fetch_web_page", "arguments": json.dumps({"url": "https://example.com/post"})}},
        allowed_domains=["example.com"],
        chat_session_id="chat-1",
        disclosed_tool_names={"fetch_web_page"},
    )
    assert meta["provider_id"] == "isolated_browser"
    assert meta["page_read"] is True
    assert len(sources) == 1
    assert "Rendered content" in content


def test_classify_web_failure():
    assert classify_web_failure("fetch_domain_not_authorized")["stage"] == "domain_not_authorized"
    assert classify_web_failure("fetch_provider_timeout")["stage"] == "timeout"
    assert classify_web_failure("fetch_provider_unavailable", "No fetcher configured")["stage"] == "provider_unconfigured"


def test_discourse_adapter_and_incremental_cursor():
    assert detect_adapter_type("https://linux.do/t/3302865") == "discourse"
    assert discourse_json_url("https://linux.do/t/topic/3302865") == "https://linux.do/t/3302865.json"
    sample = {
        "title": "LearnGraph Discussion",
        "posts_count": 3,
        "last_posted_at": "2026-12-05T10:00:00Z",
        "post_stream": {
            "posts": [
                {"id": 1, "post_number": 1, "username": "alice", "created_at": "2026-12-05T08:00:00Z", "cooked": "<p>First</p>"},
                {"id": 2, "post_number": 2, "username": "bob", "created_at": "2026-12-05T09:00:00Z", "cooked": "<p>Second</p>"},
                {"id": 3, "post_number": 3, "username": "carol", "created_at": "2026-12-05T10:00:00Z", "cooked": "<p>Third</p>"},
            ]
        },
    }
    first = parse_discourse_payload(sample, last_post_number=0)
    assert first["changed"] is True
    assert len(first["new_items"]) == 3
    assert first["cursor"]["last_post_number"] == 3

    unchanged = parse_discourse_payload(sample, last_post_number=3)
    assert unchanged["changed"] is False
    assert unchanged["new_items"] == []


def test_rss_adapter_incremental_seen_ids():
    xml = """<?xml version="1.0"?>
    <rss version="2.0"><channel><title>Feed</title>
      <item><guid>g1</guid><title>One</title><link>https://example.com/1</link></item>
      <item><guid>g2</guid><title>Two</title><link>https://example.com/2</link></item>
    </channel></rss>"""
    first = parse_rss_payload(xml, seen_ids=[])
    assert first["changed"] is True
    assert [i["id"] for i in first["new_items"]] == ["g1", "g2"]
    second = parse_rss_payload(xml, seen_ids=first["cursor"]["seen_ids"])
    assert second["changed"] is False
    assert second["new_items"] == []
