from __future__ import annotations

import httpx
import pytest

from app.providers.remote.balance import (
    ProviderBalanceError,
    detect_balance_vendor,
    fetch_aiapi_network_balance,
)

BASE_URL = "https://api.aiapi.network/v1"


def test_balance_reads_credits_from_the_official_origin() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(
            200,
            json={
                "balance_usd": 12.5,
                "spent_this_month_usd": 3.25,
                "auto_topup": False,
            },
        )

    report = fetch_aiapi_network_balance(
        base_url=BASE_URL,
        api_key="test-key",
        transport=httpx.MockTransport(handler),
    )

    assert detect_balance_vendor(BASE_URL) == "aiapi_network"
    assert [str(request.url) for request in requests] == [f"{BASE_URL}/credits"]
    assert requests[0].headers["Authorization"] == "Bearer test-key"
    assert report.is_available is True
    assert report.infos[0].currency == "USD"
    assert report.infos[0].total_balance == "12.50"
    assert report.notice == "本月已消耗 $3.25。"


def test_balance_refused_for_a_sub_key_raises_a_safe_error() -> None:
    transport = httpx.MockTransport(lambda request: httpx.Response(403, json={}))

    with pytest.raises(ProviderBalanceError, match="HTTP 403"):
        fetch_aiapi_network_balance(
            base_url=BASE_URL, api_key="test-key", transport=transport
        )
