"""云端搜索 Provider 的请求路径与响应解析。

Firecrawl 于 2025 年下线 ``/v1/search``（返回 ``410 ENDPOINT_REMOVED``），
现网入口是 ``/v2/search``，响应结构为 ``{"success": true, "data": {"web": [...]}}``。
这里的断言锁住两点：Firecrawl 走 v2 路径，v2 结构能被解析成搜索结果；
同时确认其它云端 Provider 的请求路径没有被这次迁移带偏。
"""

from __future__ import annotations

import httpx

from app.providers.remote.search import CloudSearchProvider, SearchProviderError


def _provider(provider_type: str, handler) -> CloudSearchProvider:
    # 字面量公网 IP：避免校验阶段做 DNS 解析，测试可离线运行。
    return CloudSearchProvider(
        provider_id="test-provider",
        provider_type=provider_type,
        base_url="https://1.1.1.1",
        api_key="test-key",
        transport=httpx.MockTransport(handler),
    )


def test_firecrawl_search_uses_v2_endpoint_and_parses_web_results():
    requested: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requested.append(f"{request.method} {request.url.path}")
        return httpx.Response(
            200,
            json={
                "success": True,
                "data": {
                    "web": [
                        {
                            "url": "https://example.com/article",
                            "title": "示例文章",
                            "description": "摘要内容",
                            "position": 1,
                        }
                    ]
                },
            },
        )

    provider = _provider("firecrawl_search", respond)
    results = provider.search("learngraph", 1)

    assert requested == ["POST /v2/search"]
    assert [result.url for result in results] == ["https://example.com/article"]
    assert results[0].title == "示例文章"
    assert results[0].snippet == "摘要内容"


def test_tavily_search_keeps_its_own_endpoint():
    requested: list[str] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requested.append(f"{request.method} {request.url.path}")
        return httpx.Response(
            200,
            json={
                "results": [
                    {
                        "url": "https://example.org/post",
                        "title": "Tavily 结果",
                        "content": "正文",
                    }
                ]
            },
        )

    provider = _provider("tavily", respond)
    results = provider.search("learngraph", 1)

    assert requested == ["POST /search"]
    assert [result.url for result in results] == ["https://example.org/post"]


def test_firecrawl_empty_web_results_are_a_successful_search_and_probe():
    def respond(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"success": True, "data": {"web": []}})

    provider = _provider("firecrawl_search", respond)

    assert provider.search("no matches", 1) == []
    assert provider.probe()["result_count"] == 0


def test_firecrawl_falls_back_to_results_when_web_is_missing():
    def respond(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "success": True,
                "data": {"results": [{"url": "https://example.com/article", "title": "Article"}]},
            },
        )

    provider = _provider("firecrawl_search", respond)

    assert [result.url for result in provider.search("article", 1)] == [
        "https://example.com/article"
    ]


def test_tinyfish_search_sends_query_and_key_as_documented():
    seen: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200,
            json={
                "query": "learngraph",
                "results": [
                    {
                        "position": 1,
                        "site_name": "example.com",
                        "title": "TinySearch 结果",
                        "snippet": "摘要",
                        "url": "https://example.com/a",
                    },
                    {"position": 2, "title": "Second", "snippet": "", "url": "https://example.com/b"},
                ],
                "total_results": 2,
            },
        )

    provider = _provider("tinyfish_search", respond)
    results = provider.search("learngraph", 1)

    assert len(seen) == 1
    request = seen[0]
    assert request.method == "GET"
    assert request.url.path == "/"
    assert dict(request.url.params) == {"query": "learngraph"}
    assert request.headers["X-API-Key"] == "test-key"
    assert request.headers["X-TF-Client-Name"] == "learngraph"
    assert [result.url for result in results] == ["https://example.com/a"]
    assert results[0].snippet == "摘要"
    assert results[0].source_type == "tinyfish_search_web_search"


def test_tinyfish_search_filters_allowed_domains_client_side():
    seen: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200,
            json={
                "results": [
                    {"title": "Off", "snippet": "", "url": "https://other.org/x"},
                    {"title": "Docs", "snippet": "", "url": "https://docs.python.org/3/"},
                ]
            },
        )

    provider = _provider("tinyfish_search", respond)
    results = provider.search("asyncio", 5, allowed_domains={"https://Python.org", "docs.rs"})

    assert dict(seen[0].url.params) == {"query": "asyncio", "include_domains": "docs.rs,python.org"}
    assert [result.url for result in results] == ["https://docs.python.org/3/"]


def test_tinyfish_search_errors_never_carry_the_key():
    def respond(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": {"code": "INVALID_API_KEY"}})

    provider = _provider("tinyfish_search", respond)
    try:
        provider.search("q", 1)
    except SearchProviderError as exc:
        assert str(exc) == "Search provider returned HTTP 401"
    else:
        raise AssertionError("expected SearchProviderError")


def test_tinyfish_search_rejects_a_malformed_key_without_echoing_it():
    for bad in ("sk-tf-secret\r\nX-Evil: 1", "sk-tf-sécret", "sk-tf secret", "   "):
        try:
            CloudSearchProvider(
                provider_id="test-provider",
                provider_type="tinyfish_search",
                base_url="https://1.1.1.1",
                api_key=bad,
            )
        except ValueError as exc:
            assert "secret" not in str(exc) and "sécret" not in str(exc)
        else:
            raise AssertionError("expected ValueError")


def test_tinyfish_search_strips_surrounding_whitespace_from_the_key():
    seen: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"results": []})

    provider = CloudSearchProvider(
        provider_id="test-provider",
        provider_type="tinyfish_search",
        base_url="https://1.1.1.1",
        api_key="  test-key\n",
        transport=httpx.MockTransport(respond),
    )
    assert provider.search("q", 1) == []
    assert seen[0].headers["X-API-Key"] == "test-key"
