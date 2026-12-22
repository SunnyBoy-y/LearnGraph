"""WebRouter 免 Key 搜索 Provider：结果映射、错误归类与密钥隔离。

使用真实 SDK 类型，并以路由替身和 MockTransport 验证离线调用。
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from urllib.parse import urlparse

import httpx
import pytest
import web_router as sdk
from web_router import WebRouter as SDKWebRouter

from app.providers.catalog import SEARCH_PROVIDER_TYPES, provider_type_spec
from app.providers.remote.search import (
    SearchProviderError,
    SearchProviderTimeout,
    WebRouterSearchProvider,
)


@pytest.fixture
def web_router(monkeypatch):
    calls: dict[str, list] = {"init": [], "search": []}
    outcome: dict[str, object] = {"value": []}

    class FakeRouter:
        def __init__(self, *args, **kwargs):
            calls["init"].append((args, kwargs))

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def search(self, query, **kwargs):
            calls["search"].append((query, kwargs))
            if isinstance(outcome["value"], Exception):
                raise outcome["value"]
            return SimpleNamespace(results=outcome["value"])

    monkeypatch.setattr(sdk, "WebRouter", FakeRouter)
    return calls, outcome


@pytest.fixture
def sdk_http(monkeypatch):
    requests: list[httpx.Request] = []

    def install(handler):
        def send(request):
            requests.append(request)
            return handler(request)

        def router(**kwargs):
            return SDKWebRouter(
                provider_config={
                    "auto": {"chain": [("tavily", {"allow_keyless": True})]},
                    "tavily": {"transport": httpx.MockTransport(send)},
                },
                **kwargs,
            )

        monkeypatch.setattr(sdk, "WebRouter", router)
        return requests

    return install


def _result(title, url, description=""):
    return SimpleNamespace(title=title, url=url, description=description)


def test_search_is_keyless_and_maps_results(monkeypatch, web_router):
    calls, outcome = web_router
    for name in ("TAVILY_API_KEY", "EXA_API_KEY", "BRAVE_API_KEY", "NIMBLE_API_KEY"):
        monkeypatch.setenv(name, "ambient-key")
    outcome["value"] = [
        _result("  知识图谱入门  ", "https://example.com/a?utm_source=x", "摘要"),
        _result("重复", "https://example.com/a"),
        _result("脚本链接", "javascript:void(0)"),
        _result("", "https://example.com/untitled"),
        _result("第二条", "https://example.org/b", None),
    ]

    results = WebRouterSearchProvider(provider_id="wr", timeout_seconds=4.0).search(
        "知识图谱", 5
    )

    assert [(item.title, item.url, item.snippet) for item in results] == [
        ("知识图谱入门", "https://example.com/a?utm_source=x", "摘要"),
        ("第二条", "https://example.org/b", ""),
    ]
    assert {item.source_type for item in results} == {"webrouter_web_search"}
    assert calls["init"] == [((), {"use_environment": False})]
    assert calls["search"] == [
        (
            "知识图谱",
            {"max_results": 5, "include_domains": None, "timeout": 4.0, "data_apis": False},
        )
    ]


def test_allowed_domains_filter_results(web_router):
    calls, outcome = web_router
    outcome["value"] = [
        _result("A", "https://docs.python.org/3/"),
        _result("B", "https://example.com/"),
    ]

    results = WebRouterSearchProvider(provider_id="wr").search(
        "python", 5, allowed_domains={"python.org"}
    )

    assert [item.url for item in results] == ["https://docs.python.org/3/"]
    assert calls["search"][0][1]["include_domains"] == ["python.org"]


@pytest.mark.parametrize(
    ("failure", "expected"),
    [
        (sdk.DeadlineExceededError("auto", 0.1), SearchProviderTimeout),
        (sdk.ProviderError("tavily", "slow", kind="timeout"), SearchProviderTimeout),
        (sdk.ProviderError("tavily", "refused", kind="auth"), SearchProviderError),
        (sdk.WebRouterError("all providers failed"), SearchProviderError),
        (
            sdk.AllProvidersFailedError(
                "auto",
                "all timed out",
                {"tavily": sdk.ProviderError("tavily", "slow", kind="timeout")},
            ),
            SearchProviderTimeout,
        ),
        (
            sdk.AllProvidersFailedError(
                "auto",
                "mixed failures",
                {
                    "tavily": sdk.ProviderError("tavily", "slow", kind="timeout"),
                    "nimble": sdk.ProviderError("nimble", "limited", kind="rate_limit"),
                },
            ),
            SearchProviderError,
        ),
        (sdk.InvalidParameterError("query", "blank"), SearchProviderError),
    ],
)
def test_failures_raise_search_provider_errors(web_router, failure, expected):
    _, outcome = web_router
    outcome["value"] = failure

    with pytest.raises(expected) as caught:
        WebRouterSearchProvider(provider_id="wr").search("query", 3)
    assert type(caught.value) is expected
    assert caught.value.__cause__ is failure


def test_empty_results_and_probe(web_router):
    provider = WebRouterSearchProvider(provider_id="wr")

    assert provider.search("query", 3) == []
    assert provider.probe() == {
        "capability": "search",
        "provider_type": "webrouter",
        "result_count": 0,
    }


def test_catalog_lists_webrouter_as_keyless_search():
    spec = provider_type_spec("webrouter")

    assert "webrouter" in SEARCH_PROVIDER_TYPES
    assert spec.role == "search"
    assert not spec.requires_secret and not spec.requires_base_url


def test_sdk_filters_domains_before_result_limit(monkeypatch, sdk_http):
    candidates = [
        {"title": "General", "url": "https://example.com/", "content": "other"},
        {"title": "Python", "url": "https://docs.python.org/3/", "content": "docs"},
        {"title": "PyPI", "url": "https://pypi.org/", "content": "packages"},
    ]

    def handler(request):
        payload = json.loads(request.content)
        domains = payload.get("include_domains") or []
        results = [
            item for item in candidates
            if not domains or any(
                urlparse(item["url"]).hostname == domain
                or urlparse(item["url"]).hostname.endswith(f".{domain}")
                for domain in domains
            )
        ]
        return httpx.Response(200, json={"results": results[:payload["max_results"]]})

    for name in ("TAVILY_API_KEY", "NIMBLE_API_KEY", "WEB_ROUTER_PROVIDER"):
        monkeypatch.setenv(name, "ambient-value")
    requests = sdk_http(handler)

    results = WebRouterSearchProvider(provider_id="wr", timeout_seconds=15).search(
        "python documentation", 1,
        allowed_domains={"https://PYTHON.ORG/docs/", ".pypi.org."},
    )

    assert [(item.title, item.url, item.snippet) for item in results] == [
        ("Python", "https://docs.python.org/3/", "docs")
    ]
    assert results[0].source_type == "webrouter_web_search"
    assert results[0].fetched_at.tzinfo is not None
    assert len(requests) == 1
    payload = json.loads(requests[0].content)
    assert payload["include_domains"] == ["pypi.org", "python.org"]
    assert payload["max_results"] == 1
    assert payload["query"] == "python documentation"
    assert "authorization" not in requests[0].headers
    assert 0 < requests[0].extensions["timeout"]["read"] <= 15


def test_sdk_result_models_and_final_domain_check(sdk_http):
    def handler(request):
        return httpx.Response(200, json={"results": [
            {"title": "Off site", "url": "https://example.com/"},
            {"title": "Docs", "url": "https://docs.python.org/3/", "content": "A" * 600},
            {"title": "Duplicate", "url": "https://docs.python.org/3/?utm_source=test"},
        ]})

    sdk_http(handler)
    results = WebRouterSearchProvider(provider_id="wr").search(
        "python", 3, allowed_domains={"python.org"},
    )

    assert len(results) == 1
    assert results[0].title == "Docs"
    assert results[0].url == "https://docs.python.org/3/"
    assert 0 < len(results[0].snippet) <= 500


@pytest.mark.parametrize(
    ("status", "kind"),
    [(401, "auth"), (429, "rate_limit"), (500, "upstream")],
)
def test_sdk_http_errors_are_wrapped(sdk_http, status, kind):
    sdk_http(lambda request: httpx.Response(status, json={"error": "synthetic failure"}))

    with pytest.raises(SearchProviderError) as caught:
        WebRouterSearchProvider(provider_id="wr").search("public documentation", 1)

    assert type(caught.value) is SearchProviderError
    assert isinstance(caught.value.__cause__, sdk.AllProvidersFailedError)
    assert caught.value.__cause__.kind == kind


def test_sdk_http_timeout_is_wrapped(sdk_http):
    def handler(request):
        raise httpx.ReadTimeout("synthetic timeout", request=request)

    sdk_http(handler)

    with pytest.raises(SearchProviderTimeout) as caught:
        WebRouterSearchProvider(provider_id="wr").search("public documentation", 1)

    assert isinstance(caught.value.__cause__, sdk.AllProvidersFailedError)
    assert caught.value.__cause__.kind == "timeout"


@pytest.mark.parametrize("timeout", [0, 0.01])
def test_sdk_time_budget_is_wrapped(sdk_http, timeout):
    requests = sdk_http(lambda request: pytest.fail("expired deadline reached HTTP"))

    with pytest.raises(SearchProviderTimeout) as caught:
        WebRouterSearchProvider(provider_id="wr", timeout_seconds=timeout).search(
            "public documentation", 1,
        )

    assert isinstance(caught.value.__cause__, sdk.BudgetExceededError)
    assert requests == []


def test_sdk_empty_results_and_probe(sdk_http):
    requests = sdk_http(lambda request: httpx.Response(200, json={"results": []}))
    provider = WebRouterSearchProvider(provider_id="wr")

    assert provider.search("public documentation", 1) == []
    assert provider.probe()["result_count"] == 0
    assert len(requests) == 2
