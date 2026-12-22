"""WebRouter 免 Key 搜索 Provider：结果映射、错误归类与密钥隔离。

用假的 ``web_router`` 模块替身，测试离线运行，不发任何网络请求。
"""

from __future__ import annotations

import sys
from types import ModuleType, SimpleNamespace

import pytest

from app.providers.catalog import SEARCH_PROVIDER_TYPES, provider_type_spec
from app.providers.remote.search import (
    SearchProviderError,
    SearchProviderTimeout,
    WebRouterSearchProvider,
)


class FakeWebRouterError(Exception):
    pass


class FakeDeadlineExceededError(FakeWebRouterError):
    pass


class FakeProviderError(FakeWebRouterError):
    def __init__(self, kind: str) -> None:
        super().__init__(kind)
        self.kind = kind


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

    module = ModuleType("web_router")
    module.WebRouter = FakeRouter
    module.WebRouterError = FakeWebRouterError
    module.DeadlineExceededError = FakeDeadlineExceededError
    module.ProviderError = FakeProviderError
    monkeypatch.setitem(sys.modules, "web_router", module)
    return calls, outcome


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
        ("知识图谱", {"max_results": 5, "timeout": 4.0, "data_apis": False})
    ]


def test_allowed_domains_filter_results(web_router):
    _, outcome = web_router
    outcome["value"] = [
        _result("A", "https://docs.python.org/3/"),
        _result("B", "https://example.com/"),
    ]

    results = WebRouterSearchProvider(provider_id="wr").search(
        "python", 5, allowed_domains={"python.org"}
    )

    assert [item.url for item in results] == ["https://docs.python.org/3/"]


@pytest.mark.parametrize(
    ("failure", "expected"),
    [
        (FakeDeadlineExceededError("slow"), SearchProviderTimeout),
        (FakeProviderError("timeout"), SearchProviderTimeout),
        (FakeProviderError("auth"), SearchProviderError),
        (FakeWebRouterError("all providers failed"), SearchProviderError),
    ],
)
def test_failures_raise_search_provider_errors(web_router, failure, expected):
    _, outcome = web_router
    outcome["value"] = failure

    with pytest.raises(expected):
        WebRouterSearchProvider(provider_id="wr").search("query", 3)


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
