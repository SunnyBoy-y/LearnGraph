"""云端搜索 Provider 的请求路径与响应解析。

Firecrawl 于 2025 年下线 ``/v1/search``（返回 ``410 ENDPOINT_REMOVED``），
现网入口是 ``/v2/search``，响应结构为 ``{"success": true, "data": {"web": [...]}}``。
这里的断言锁住两点：Firecrawl 走 v2 路径，v2 结构能被解析成搜索结果；
同时确认其它云端 Provider 的请求路径没有被这次迁移带偏。
"""

from __future__ import annotations

import httpx

from app.providers.remote.search import CloudSearchProvider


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
