from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.providers.ports.model import ProviderUsage
from app.providers.remote.openai import (
    OpenAICompatibleChatProvider,
    merge_provider_request_headers,
)


class DeepSeekBalanceError(RuntimeError):
    """A safe, provider-neutral balance retrieval failure."""


@dataclass(frozen=True, slots=True)
class DeepSeekBalanceInfo:
    currency: str
    total_balance: str
    granted_balance: str
    topped_up_balance: str


def is_official_deepseek_api_base_url(base_url: str | None) -> bool:
    """Return whether ``base_url`` is the documented DeepSeek API origin.

    ``deepseek_chat`` is LearnGraph's native, credential-bearing DeepSeek
    integration.  Treating an arbitrary OpenAI-compatible URL as native would
    make the balance endpoint send the saved bearer token to that host.  Keep
    the trust boundary deliberately narrow: custom gateways belong to the
    generic ``openai_compatible_chat`` provider type.
    """

    if not base_url:
        return False
    try:
        parsed = urlsplit(base_url.strip())
        return (
            parsed.scheme.casefold() == "https"
            and (parsed.hostname or "").casefold() == "api.deepseek.com"
            and parsed.port is None
            and parsed.username is None
            and parsed.password is None
            and parsed.path in {"", "/"}
            and not parsed.query
            and not parsed.fragment
        )
    except ValueError:
        return False


def is_deepseek_chat_configuration(
    provider_type: str,
    base_url: str | None,
) -> bool:
    """Recognize the official endpoint, including pre-DeepSeek catalog rows.

    Early LearnGraph workspaces could only save DeepSeek as an
    ``openai_compatible_chat`` Provider.  Its protocol is compatible, but its
    native thinking/tool stream is not generic OpenAI text streaming.  Detect
    only the documented official host so an arbitrary compatible endpoint can
    never be upgraded implicitly.
    """

    return provider_type in {"deepseek_chat", "openai_compatible_chat"} and (
        is_official_deepseek_api_base_url(base_url)
    )


def fetch_deepseek_balance(
    *,
    base_url: str,
    api_key: str,
    timeout_seconds: float = 15.0,
    transport: httpx.BaseTransport | None = None,
    extra_headers: dict[str, str] | None = None,
) -> tuple[bool, list[DeepSeekBalanceInfo]]:
    """Read the official DeepSeek account balance without persisting it.

    The upstream response is intentionally not included in raised errors or
    audit payloads: account status is useful to the workspace manager, while
    raw provider diagnostics must not become a side channel for credentials or
    account data.
    """

    if not is_official_deepseek_api_base_url(base_url):
        raise DeepSeekBalanceError(
            "DeepSeek balance is only available for the official API origin"
        )

    try:
        with httpx.Client(
            headers=merge_provider_request_headers(
                api_key=api_key,
                extra_headers=extra_headers,
            ),
            timeout=timeout_seconds,
            transport=transport,
        ) as client:
            response = client.get(f"{base_url.rstrip('/')}/user/balance")
    except httpx.TimeoutException as exc:
        raise DeepSeekBalanceError("DeepSeek balance request timed out") from exc
    except httpx.HTTPError as exc:
        raise DeepSeekBalanceError("DeepSeek balance request could not be sent") from exc

    if not response.is_success:
        raise DeepSeekBalanceError(
            f"DeepSeek balance request failed with HTTP {response.status_code}"
        )
    try:
        payload = response.json()
    except json.JSONDecodeError as exc:
        raise DeepSeekBalanceError("DeepSeek balance response was not valid JSON") from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("is_available"), bool):
        raise DeepSeekBalanceError("DeepSeek balance response had an invalid schema")
    raw_infos = payload.get("balance_infos")
    if not isinstance(raw_infos, list):
        raise DeepSeekBalanceError("DeepSeek balance response had no balance_infos array")

    infos: list[DeepSeekBalanceInfo] = []
    for raw in raw_infos:
        if not isinstance(raw, dict):
            raise DeepSeekBalanceError("DeepSeek balance response contained an invalid item")
        currency = raw.get("currency")
        values = {
            key: raw.get(key)
            for key in ("total_balance", "granted_balance", "topped_up_balance")
        }
        if currency not in {"CNY", "USD"} or any(
            not isinstance(value, str) for value in values.values()
        ):
            raise DeepSeekBalanceError("DeepSeek balance response contained invalid values")
        try:
            for value in values.values():
                Decimal(value)
        except (InvalidOperation, ValueError) as exc:
            raise DeepSeekBalanceError(
                "DeepSeek balance response contained a non-decimal amount"
            ) from exc
        infos.append(
            DeepSeekBalanceInfo(
                currency=currency,
                total_balance=str(values["total_balance"]),
                granted_balance=str(values["granted_balance"]),
                topped_up_balance=str(values["topped_up_balance"]),
            )
        )
    return payload["is_available"], infos


class DeepSeekChatProvider(OpenAICompatibleChatProvider):
    """DeepSeek's Chat Completions adapter with native thinking/tool streams."""

    supports_structured_chat = True
    supports_agent_tools = True

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(
            structured_output_mode="json_object",
            supports_structured_chat=True,
            **kwargs,
        )
        # Use the explicit OpenAI-compatible route on the official origin.
        # In the deployed path the unversioned route disconnected large tool
        # requests; the same authenticated payload succeeds through /v1.
        # Custom gateway paths retain their configured routing.
        if is_official_deepseek_api_base_url(self.base_url):
            self.base_url = self.base_url.rstrip('/') + '/v1'

    def _apply_call_options(self, payload: dict[str, Any], *, responses: bool) -> dict[str, Any]:
        payload = super()._apply_call_options(payload, responses=responses)
        if responses:
            return payload
        if "thinking" in payload:
            # 已经有人显式决定过这一轮的 thinking（能力快照的 ``thinking_off`` 声明，
            # 或 `thinking_mapping` 解析出的档位）。方言知识只有一处
            # （``providers.dialects``），适配器不再重复判断——重复判断正是
            # "文字关得掉、语音关不掉"那类分叉的来源。
            return payload
        thinking_mode = self.call_options.thinking_mode if self.call_options else "off"
        payload["thinking"] = {
            "type": "disabled" if thinking_mode == "off" else "enabled"
        }
        return payload

    @staticmethod
    def _usage_from_chunk(usage: object) -> ProviderUsage | None:
        return OpenAICompatibleChatProvider._usage_from_chat_chunk(usage)

    def _stream_request(self, client, url, payload):
        # Keep the proxy-compatible chunked upload, share the Chat stream decoder.
        return client.stream(
            "POST", url, content=_request_body_chunks(payload),
            headers={"Content-Type": "application/json"},
        )


def _request_body_chunks(payload: dict[str, Any]) -> Iterable[bytes]:
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    for offset in range(0, len(body), 512):
        yield body[offset:offset + 512]
