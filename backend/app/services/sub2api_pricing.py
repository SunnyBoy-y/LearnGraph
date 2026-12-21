"""Read Sub2API's model plaza without forwarding LearnGraph or inference credentials."""
from __future__ import annotations

import json
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx

from app.core.config import get_settings
from app.core.errors import AppError
from app.core.money import decimal_amount, input_amount_text
from app.domain.models import PriceVersion, ProviderConfig, utc_now
from app.providers.mcp_network import PinnedMCPTransport
from app.services.billing import BillingService, SUB2API_SOURCE


def fetch_groups(base_url: str, token: str = "") -> list[dict[str, Any]]:
    try:
        url = httpx.URL(base_url)
        if url.scheme not in ("http", "https") or not url.host or url.userinfo or url.query or url.fragment:
            raise ValueError
        path = url.path.rstrip("/").removesuffix("/v1")
        target = url.copy_with(path=path + "/api/v1/model-plaza")
        headers = {"Accept": "application/json"}
        if token:
            if url.scheme != "https" and url.host not in ("127.0.0.1", "localhost", "::1"):
                raise AppError(422, "plaza_https_required", "发送登录令牌需要 HTTPS 或本机地址。")
            headers["Authorization"] = "Bearer " + token.strip().removeprefix("Bearer ")
        transport = PinnedMCPTransport(url.host, allow_loopback=get_settings().deployment_profile == "personal_desktop")
        with httpx.Client(transport=transport, timeout=10, follow_redirects=False) as client:
            with client.stream("GET", target, headers=headers) as response:
                if response.status_code in (401, 403):
                    raise AppError(422, "plaza_login_required", "请提供有权查看模型广场的 Sub2API 登录令牌。")
                if response.status_code == 404:
                    raise AppError(422, "plaza_unavailable", "该连接未开放 Sub2API 模型广场，已保留原价。")
                response.raise_for_status()
                body = bytearray()
                for chunk in response.iter_bytes(65536):
                    body.extend(chunk)
                    if len(body) > 8_000_000:
                        raise ValueError
        result = json.loads(body, parse_float=str)
        groups = result["data"]["groups"]
        if result.get("code") != 0 or not isinstance(groups, list):
            raise ValueError
        valid = []
        for group in groups:
            if (not isinstance(group, dict) or type(group.get("id")) is not int
                    or not isinstance(group.get("models"), list) or not isinstance(group.get("name"), str)):
                continue
            if group.get("user_rate_multiplier") is not None:
                group["rate_multiplier"] = group["user_rate_multiplier"]
            valid.append(group)
        return valid
    except (httpx.HTTPError, httpx.InvalidURL, KeyError, TypeError, ValueError, RecursionError) as exc:
        raise AppError(502, "plaza_failed", "无法读取 Sub2API 上游价格，已保留原价。") from exc


def _window(start: str, end: str, multiplier: Any, zone: str, weekdays: bool = False) -> dict:
    ZoneInfo(zone)
    if not all(re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?", value) for value in (start, end)) or start == end:
        raise ValueError
    return {"peak_windows": [f"{start}-{end}"], "peak_multiplier": input_amount_text(multiplier),
            "time_zone": zone, "peak_weekdays": list(range(5)) if weekdays else None}


def imported_prices(billing: BillingService) -> list[dict]:
    rows = billing.prices.query().add_columns(ProviderConfig).join(ProviderConfig,
        ProviderConfig.id == PriceVersion.provider_id).where(
            ProviderConfig.workspace_id == billing.workspace_id, PriceVersion.source == SUB2API_SOURCE,
            PriceVersion.retired_at.is_(None))
    return [dict(catalog_id=f"sub2api:{price.id}", provider_key=provider.display_name,
        model_id=price.model_id, source=SUB2API_SOURCE, currency=price.currency,
        native_input_per_million=price.input_per_million, native_output_per_million=price.output_per_million,
        native_cached_input_per_million=price.cached_input_per_million,
        native_cache_write_per_million=price.cache_write_per_million,
        conditions={k: v for k, v in price.conditions.items() if k not in ("endpoint", "native_schema")},
        source_url="", as_of=price.effective_at.date().isoformat())
        for price, provider in billing.db.execute(rows) if price.conditions.get("endpoint") == provider.base_url]


def _tariffs(group: dict, model: dict, timezone: str) -> list[dict]:
    pricing = model.get("pricing")
    if not pricing or pricing.get("billing_mode") != "token" or model.get("long_context_basis") == "marginal":
        return []
    name = model["name"]
    if not isinstance(name, str) or not name.strip() or name.strip() == "*" or len(name) > 160:
        return []
    time_rules = []
    if group.get("peak_rate_enabled"):
        time_rules.append(_window(group["peak_start"], group["peak_end"], group["peak_rate_multiplier"], timezone))
    schedule = model.get("time_pricing") or {}
    for period in schedule.get("periods") or []:
        time_rules.append(_window(period["start_time"], period["end_time"], period["multiplier"],
                                  schedule["timezone"], schedule.get("weekdays_only", False)))
    result = []
    previous = 0
    for tier in pricing.get("intervals") or [pricing]:
        minimum, maximum = tier.get("min_tokens", 0), tier.get("max_tokens")
        if type(minimum) is not int or minimum != previous or (maximum is not None and
                (type(maximum) is not int or maximum <= minimum)):
            raise ValueError
        previous = maximum

        def rate(key: str) -> str | None:
            return None if tier.get(key) is None else input_amount_text(decimal_amount(tier[key]) * 1_000_000)

        inp, out, write = rate("input_price"), rate("output_price"), rate("cache_write_price")
        if inp is None or out is None:
            raise ValueError
        ttl = {"5m": write, "30m": write, "1h": rate("cache_write_1h_price"), "12h": rate("cache_write_12h_price")}
        result.append(dict(model_id=name.strip(), input_per_million=inp, output_per_million=out,
            cached_input_per_million=rate("cache_read_price"), cache_write_per_million=write,
            conditions={"min_input_tokens": minimum + 1 if minimum else 0, "max_input_tokens": maximum,
                "cache_write_per_million_by_ttl": {k: v for k, v in ttl.items() if v is not None}
                    if ttl["1h"] or ttl["12h"] else {},
                "token_multiplier": input_amount_text(group["rate_multiplier"]),
                "time_rules": time_rules, "group_id": group["id"], "group_name": group["name"][:120]}))
    return result


def sync_prices(billing: BillingService, provider_id: str, group_id: int | None,
                timezone: str, remove: bool, *, token: str = "", expected_endpoint: str = "") -> dict:
    provider = billing._require_provider(provider_id)
    endpoint = provider.base_url
    rows = []
    if not remove:
        if not endpoint or not provider.remote_capability:
            raise AppError(422, "plaza_endpoint_required", "请先配置远程服务地址。")
        if (token or expected_endpoint) and endpoint != expected_endpoint:
            raise AppError(409, "plaza_changed", "服务地址已变化，请重新确认。")
        groups = fetch_groups(endpoint, token)
        if group_id is None:
            return {"groups": [{"id": g["id"], "name": g["name"][:120],
                "multiplier": str(g.get("rate_multiplier", ""))[:30], "models": len(g["models"])} for g in groups]}
        group = next((g for g in groups if g["id"] == group_id), None)
        if group:
            for model in group["models"]:
                try:
                    rows.extend(_tariffs(group, model, timezone))
                except (ValueError, TypeError, KeyError, AttributeError, ZoneInfoNotFoundError):
                    continue
        if not rows or len(rows) > 3000 or len({(r["model_id"], r["conditions"]["min_input_tokens"])
                                                  for r in rows}) != len(rows):
            raise AppError(422, "plaza_no_prices", "没有可用的唯一 Token 报价，已保留原价。")
    billing._lock_budget()
    billing.db.refresh(provider)
    if provider.base_url != endpoint:
        raise AppError(409, "plaza_changed", "服务地址已变化，请重新读取。")
    now = utc_now()
    for old in billing.db.scalars(billing.prices.query().where(PriceVersion.provider_id == provider_id,
            PriceVersion.source == SUB2API_SOURCE, PriceVersion.retired_at.is_(None))):
        old.retired_at = now
    for row in rows:
        row["conditions"]["endpoint"] = endpoint
        billing.create_price(provider_id=provider_id, currency="USD", source=SUB2API_SOURCE,
                             effective_at=now, commit=False, **row)
    count = len({r["model_id"] for r in rows})
    billing.audit.record(actor_id=billing.actor_id, action="usage.sub2api.sync",
        resource_type="provider", resource_id=provider_id, details={"models": count, "group_id": group_id})
    billing.db.commit()
    return {"imported": count}
