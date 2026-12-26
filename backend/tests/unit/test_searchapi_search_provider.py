"""SearchApi 搜索 Provider：请求形状、域名过滤、空结果与错误归类（离线运行）。"""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import httpx
import pytest

from app.domain.schemas.sandbox import SandboxAgentSearchRequest
from app.providers.catalog import SEARCH_PROVIDER_TYPES, provider_type_spec
from app.providers.remote.search import (
    CloudSearchProvider,
    SearchProviderError,
    SearchProviderResponseError,
    SearchProviderTimeout,
)
from app.services.agent_runtime import AgentToolRuntime
from app.services.sandbox_toolkit import SandboxToolkitMixin
from app.services.web_evidence import normalize_web_evidence, provider_label

GOTO = "https://www.google.com/goto?url="
SUCCESS = {"status": "Success"}


def _provider(handler, *, base_url: str = "https://1.1.1.1", api_key: str = "test-key") -> CloudSearchProvider:
    # 字面量公网 IP：避免校验阶段做 DNS 解析，测试可离线运行。
    return CloudSearchProvider(
        provider_id="sa",
        provider_type="searchapi",
        base_url=base_url,
        api_key=api_key,
        transport=httpx.MockTransport(handler),
    )


def _replying(payload, status: int = 200) -> CloudSearchProvider:
    return _provider(lambda request: httpx.Response(status, json=payload))


def _row(title, link, **extra):
    return {"title": title, "link": link, "snippet": f"about {title}", **extra}


def _resolving(rows, destinations):
    def respond(request):
        if request.method == "GET":
            return httpx.Response(200, json={"search_metadata": SUCCESS, "organic_results": rows})
        return httpx.Response(200, json={"results": [
            {"id": item["id"], "link": destinations[item["link_token"]]}
            for item in json.loads(request.content)["results"]]})
    return _provider(respond)


def test_request_shape_and_result_mapping():
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={
            "search_metadata": SUCCESS,
            "organic_results": [
                _row(" 示例 ", "https://example.com/a", domain="example.com",
                     thumbnail="https://example.com/a.png"),
                _row("Duplicate", "https://example.com/a?utm_source=x", domain="example.com"),
                _row("Third", "https://example.org/", domain="example.org"),
            ],
        })

    results = _provider(respond).search("知识图谱", 3)

    assert len(requests) == 1
    request = requests[0]
    assert (request.method, request.url.path) == ("GET", "/api/v1/search")
    assert dict(request.url.params) == {"engine": "google", "q": "知识图谱"}
    assert request.headers["authorization"] == "Bearer test-key"
    assert "test-key" not in str(request.url)
    assert [(item.title, item.url, item.snippet) for item in results] == [
        ("示例", "https://example.com/a", "about  示例"),
        ("Third", "https://example.org/", "about Third"),
    ]
    assert results[0].image_url == "https://example.com/a.png"
    assert {item.source_type for item in results} == {"searchapi_web_search"}


def test_results_are_trimmed_locally():
    rows = [_row(str(i), f"https://example.com/{i}") for i in range(10)]
    provider = _replying({"search_metadata": SUCCESS, "organic_results": rows})

    assert [item.title for item in provider.search("query", 2)] == ["0", "1"]


def test_base_url_path_and_query_are_kept():
    seen: list[httpx.URL] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append(request.url)
        return httpx.Response(200, json={"search_metadata": SUCCESS})

    _provider(respond, base_url="https://1.1.1.1/proxy/?tenant=a").search("a&b", 1)

    assert seen[0].path == "/proxy/api/v1/search"
    assert dict(seen[0].params) == {"tenant": "a", "engine": "google", "q": "a&b"}


def test_redirect_links_show_the_resolved_site_and_use_the_destination():
    results = _resolving([
        _row("With site", f"{GOTO}A", domain="docs.python.org", link_token="token-A"),
        _row("Without site", f"{GOTO}B", link_token="token-B"),
        _row("Direct", "https://pypi.org/", domain="pypi.org"),
    ], {"token-A": "https://docs.python.org/3/", "token-B": "https://python.org/"}).search("python", 5)

    assert [(item.title, item.url, item.site) for item in results] == [
        ("With site (docs.python.org)", "https://docs.python.org/3/", None),
        ("Without site (python.org)", "https://python.org/", None),
        ("Direct", "https://pypi.org/", None),
    ]
    # 内部字段：不进入 API 响应，也不进入持久化的来源。
    assert "site" not in results[0].model_dump(mode="json")


def test_allowed_domains_are_sent_and_checked_against_the_resolved_site():
    queries: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            destinations = {"token-A": "https://example.com/", "token-B": "https://notpython.org/",
                "token-D": "https://docs.python.org/3/"}
            return httpx.Response(200, json={"results": [
                {"id": item["id"], "link": destinations[item["link_token"]]}
                for item in json.loads(request.content)["results"]]})
        queries.append(request.url.params["q"])
        return httpx.Response(200, json={"search_metadata": SUCCESS, "organic_results": [
            _row("Off site", f"{GOTO}A", domain="example.com", link_token="token-A"),
            _row("Lookalike", f"{GOTO}B", domain="notpython.org", link_token="token-B"),
            _row("Unknown", f"{GOTO}C"),
            _row("Direct off site", "https://example.com/", domain="python.org"),
            _row("Docs", f"{GOTO}D", domain="docs.python.org", link_token="token-D"),
            _row("Direct", "https://pypi.org/", domain="pypi.org"),
        ]})

    results = _provider(respond).search(
        "python", 5, allowed_domains={"https://PYTHON.ORG/docs/", ".pypi.org.", "google.com"},
    )

    # google.com 在白名单里也不能放行指向其它网站的跳转链接。
    assert queries == ["python (site:google.com OR site:pypi.org OR site:python.org)"]
    assert [item.url for item in results] == ["https://docs.python.org/3/", "https://pypi.org/"]


def test_long_allow_lists_only_use_the_local_filter():
    queries: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        queries.append(request.url.params["q"])
        return httpx.Response(200, json={"search_metadata": SUCCESS, "organic_results": [
            _row("In", "https://d3.example/"), _row("Out", "https://other.example/"),
        ]})

    results = _provider(respond).search(
        "query", 5, allowed_domains={f"d{index}.example" for index in range(21)},
    )

    assert queries == ["query"]
    assert [item.title for item in results] == ["In"]


@pytest.mark.parametrize("payload", [
    {"search_metadata": SUCCESS, "error": "Google didn't return any results."},
    {"search_metadata": SUCCESS},
    {"search_metadata": SUCCESS, "organic_results": []},
])
def test_zero_results_are_a_successful_search_and_probe(payload):
    provider = _replying(payload)

    assert provider.search("no matches", 1) == []
    assert provider.probe() == {
        "capability": "search", "provider_type": "searchapi", "result_count": 0,
    }


@pytest.mark.parametrize(("payload", "expected"), [
    ({"search_metadata": SUCCESS, "error": "upstream-detail"}, SearchProviderError),
    ({"search_metadata": {"status": "Error"}, "organic_results": [
        _row("A", "https://example.com/")]}, SearchProviderError),
    ({"unexpected": "upstream-detail"}, SearchProviderResponseError),
    ({"search_metadata": SUCCESS, "organic_results": "upstream-detail"}, SearchProviderResponseError),
    ({"search_metadata": SUCCESS, "organic_results": [
        _row("Script", "javascript:alert(1)"), _row("Broken", "https://[bad"),
        _row("", "https://example.com/"), {"title": "upstream-detail"}, "row",
    ]}, SearchProviderResponseError),
    (["upstream-detail"], SearchProviderResponseError),
])
def test_failures_on_http_200_are_errors_without_the_payload(payload, expected):
    with pytest.raises(SearchProviderError) as caught:
        _replying(payload).search("query", 1)

    assert type(caught.value) is expected
    assert "upstream-detail" not in str(caught.value)
    assert "test-key" not in str(caught.value)


@pytest.mark.parametrize("status", [302, 400, 401, 429, 500])
def test_http_errors_are_not_followed_and_hide_the_payload(status):
    calls: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(status, json={"error": "upstream-detail test-key"},
                              headers={"location": "https://1.0.0.1/"})

    with pytest.raises(SearchProviderError) as caught:
        _provider(respond).search("query", 1)

    assert str(caught.value) == f"Search provider returned HTTP {status}"
    assert len(calls) == 1


def test_timeout_is_classified():
    def respond(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(SearchProviderTimeout):
        _provider(respond).search("query", 1)


@pytest.mark.parametrize("api_key", ["", "  ", "two words", "line\nbreak", "tab\tkey", "nul\x00key", "密钥"])
def test_unusable_keys_are_rejected_without_echoing_them(api_key):
    with pytest.raises(ValueError) as caught:
        _provider(lambda request: pytest.fail("invalid key reached HTTP"), api_key=api_key)

    assert str(caught.value) == "SearchApi API key must be printable ASCII without spaces"


def test_pasted_key_is_trimmed():
    seen: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers["authorization"])
        return httpx.Response(200, json={"search_metadata": SUCCESS})

    _provider(respond, api_key=" test-key\n").search("query", 1)

    assert seen == ["Bearer test-key"]


def test_sandbox_search_checks_resolved_links_by_destination(monkeypatch):
    """沙箱搜索再次校验真实发布页地址，不需要信任供应商自报站点。"""
    provider = _resolving([
        _row("Docs", f"{GOTO}A", domain="docs.python.org", link_token="token-A"),
        _row("PyPI", f"{GOTO}B", domain="pypi.org", link_token="token-B"),
        _row("Direct", "https://python.org/", domain="python.org"),
    ], {"token-A": "https://docs.python.org/3/", "token-B": "https://pypi.org/"})
    monkeypatch.setattr(
        "app.providers.factory.search_provider_for_workspace", lambda *args, **kwargs: provider,
    )
    toolkit = SimpleNamespace(
        web_search_route="auto", db=None, workspace_id="ws",
        settings=SimpleNamespace(sandbox_network_tools_enabled=True),
        _effective_fetch_policy=lambda: {"allowed_domains": ["python.org", "pypi.org"]},
    )
    sandbox = SimpleNamespace(execute_agent_tool=lambda name, arguments, **_: (
        SandboxToolkitMixin.toolkit_search_web(toolkit, SandboxAgentSearchRequest(**arguments))
    ))
    runtime = AgentToolRuntime(
        workspace_id="ws", actor_id="user", search_provider=provider,
        extensions=SimpleNamespace(db=MagicMock()), sandbox=sandbox, sandbox_authorized=True,
    )

    _, meta, sources = runtime.execute(
        {"function": {"name": "sandbox_search_web", "arguments": json.dumps(
            {"chat_session_id": "chat", "query": "python"})}},
        allowed_domains=["python.org", "google.com"], chat_session_id="chat",
        disclosed_tool_names={"sandbox_search_web"},
    )

    assert [row["url"] for row in sources] == ["https://docs.python.org/3/", "https://python.org/"]
    assert meta["provider_label"] == "SearchApi"


def test_self_reported_site_does_not_bypass_the_allow_list():
    """未声明 site_field 的调用方（如 MCP 结果）不能靠自报网站绕过白名单。"""
    rows = [{"url": f"{GOTO}A", "title": "Docs", "site": "python.org"}]

    assert normalize_web_evidence(
        rows, provider_id="mcp", provider_label="MCP", allowed_domains=["python.org"],
    ) == []


def test_catalog_and_label():
    spec = provider_type_spec("searchapi")

    assert "searchapi" in SEARCH_PROVIDER_TYPES
    assert spec.role == "search"
    assert spec.requires_secret and spec.requires_base_url and not spec.is_free
    assert spec.default_base_url == "https://www.searchapi.io"
    assert provider_label(_replying({})) == "SearchApi"
