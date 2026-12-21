from __future__ import annotations

from datetime import date, datetime
from typing import Any
from urllib.parse import urlparse
from zoneinfo import ZoneInfo


CATALOG_AS_OF = "2026-07-25"


def _entry(provider: str, model: str, currency: str, input_price: float,
           output_price: float, *, cached: float | None = None,
           cache_write: float | None = None, conditions: dict[str, Any] | None = None,
           source_url: str = "") -> dict[str, Any]:
    return {
        "catalog_id": f"{provider}:{model}:{len(PRICING_CATALOG) if 'PRICING_CATALOG' in globals() else 0}",
        "provider_key": provider,
        "model_id": model,
        "currency": currency,
        "native_input_per_million": input_price,
        "native_cached_input_per_million": cached,
        "native_cache_write_per_million": cache_write,
        "native_output_per_million": output_price,
        "conditions": conditions or {},
        "source_url": source_url,
        "as_of": CATALOG_AS_OF,
    }


PRICING_CATALOG: list[dict[str, Any]] = []


def _add(*args: Any, **kwargs: Any) -> None:
    item = _entry(*args, **kwargs)
    item["catalog_id"] = f"price-{len(PRICING_CATALOG) + 1:03d}"
    PRICING_CATALOG.append(item)


DS = "https://api-docs.deepseek.com/quick_start/pricing"
OPENAI = "https://developers.openai.com/api/docs/pricing"
GEMINI = "https://ai.google.dev/gemini-api/docs/pricing"
KIMI = "https://platform.kimi.com/docs/pricing/chat"
GLM = "https://docs.z.ai/guides/overview/pricing"
MIMO = "https://mimo.mi.com/docs/zh-CN/price/pay-as-you-go"
MINIMAX = "https://platform.minimax.io/docs/guides/pricing-paygo"
QWEN = "https://help.aliyun.com/zh/model-studio/model-pricing"

_add("deepseek", "deepseek-v4-flash", "USD", .14, .28, cached=.0028,
     conditions={"context_window_tokens": 1_000_000, "max_output_tokens": 384_000}, source_url=DS)
_add("deepseek", "deepseek-v4-pro", "USD", .435, .87, cached=.003625,
     conditions={"context_window_tokens": 1_000_000, "max_output_tokens": 384_000}, source_url=DS)

for model, short, long, cache, out, long_out, write in [
    ("gpt-5.6-sol", 5, 10, .5, 30, 45, None),
    ("gpt-5.6-terra", 2.5, 5, .25, 15, 22.5, None),
    ("gpt-5.6-luna", 1, 2, .1, 6, 9, None),
    ("gpt-5.5", 5, 10, .5, 30, 45, None),
    ("gpt-5.4", 2.5, 5, .25, 15, 22.5, None),
]:
    _add("openai", model, "USD", short, out, cached=cache, cache_write=write,
         conditions={"context_tier": "short", "max_input_tokens": 272000}, source_url=OPENAI)
    _add("openai", model, "USD", long, long_out, cached=cache * 2,
         cache_write=write * 2 if write else None,
         conditions={"context_tier": "long", "min_input_tokens": 272001}, source_url=OPENAI)
_add("openai", "gpt-5.5-pro", "USD", 30, 180, conditions={"context_tier": "short", "max_input_tokens": 272000}, source_url=OPENAI)
_add("openai", "gpt-5.5-pro", "USD", 60, 270, conditions={"context_tier": "long", "min_input_tokens": 272001}, source_url=OPENAI)
_add("openai", "gpt-5.4-mini", "USD", .75, 4.5, cached=.075, source_url=OPENAI)
_add("openai", "gpt-5.4-nano", "USD", .2, 1.25, cached=.02, source_url=OPENAI)
_add("openai", "gpt-5.4-pro", "USD", 30, 180, conditions={"context_tier": "short", "max_input_tokens": 272000}, source_url=OPENAI)
_add("openai", "gpt-5.4-pro", "USD", 60, 270, conditions={"context_tier": "long", "min_input_tokens": 272001}, source_url=OPENAI)

for model, inp, cached, out, conditions in [
    ("gemini-3.1-pro-preview", 2, .2, 12, {"max_input_tokens": 200_000}),
    ("gemini-3.1-pro-preview", 4, .4, 18, {"min_input_tokens": 200_001}),
    ("gemini-3.1-flash-lite", .25, .025, 1.5, {}),
    ("gemini-3-flash-preview", .5, .05, 3, {}),
]:
    _add("google", model, "USD", inp, out, cached=cached,
         conditions={"context_window_tokens": 1_000_000, **conditions},
         source_url=GEMINI)

for model, cached, inp, out in [("kimi-k2.7-code", .19, .95, 4), ("kimi-k2.6", .16, .95, 4), ("kimi-k2.5", .10, .60, 3)]:
    _add("kimi", model, "USD", inp, out, cached=cached, source_url=KIMI)
for model, cached, inp, out in [("GLM-5.2", .26, 1.4, 4.4), ("GLM-5.1", .26, 1.4, 4.4), ("GLM-5", .2, 1, 3.2), ("GLM-5-Turbo", .24, 1.2, 4), ("GLM-4.7", .11, .6, 2.2), ("GLM-4.6", .11, .6, 2.2), ("GLM-4.5", .11, .6, 2.2), ("GLM-4.7-FlashX", .01, .07, .4), ("GLM-4.5-Air", .03, .2, 1.1), ("GLM-5V-Turbo", .24, 1.2, 4), ("GLM-4.6V", .05, .3, .9)]:
    _add("zai", model, "USD", inp, out, cached=cached, source_url=GLM)
_add("xiaomi_mimo", "mimo-v2.5", "CNY", 1, 2, cached=.02, source_url=MIMO)
_add("xiaomi_mimo", "mimo-v2.5-pro", "CNY", 3, 6, cached=.025, source_url=MIMO)
for model, inp, out, cached, cond in [
    ("MiniMax-M3", .3, 1.2, .06, {"max_input_tokens": 512000}),
    ("MiniMax-M3", .6, 2.4, .12, {"min_input_tokens": 512001}),
    ("MiniMax-M2.7", .3, 1.2, .06, {}),
    ("MiniMax-M2.7-highspeed", .6, 2.4, .06, {}),
]:
    _add("minimax", model, "USD", inp, out, cached=cached, cache_write=.375 if "M2.7" in model else None, conditions=cond, source_url=MINIMAX)

for model, inp, out, conditions in [
    ("qwen3.7-max", 12, 36, {"max_input_tokens": 1000000}),
    ("qwen3-max", 2.5, 10, {"max_input_tokens": 32000}), ("qwen3-max", 4, 16, {"min_input_tokens": 32001, "max_input_tokens": 128000}), ("qwen3-max", 7, 28, {"min_input_tokens": 128001, "max_input_tokens": 256000}),
    ("qwen3.7-plus", 2, 8, {"max_input_tokens": 256000}), ("qwen3.7-plus", 6, 24, {"min_input_tokens": 256001, "max_input_tokens": 1000000}),
    ("qwen3.7-flash", .2, .8, {"max_input_tokens": 32000}), ("qwen3.7-flash", .6, 2.4, {"min_input_tokens": 32001, "max_input_tokens": 256000}), ("qwen3.7-flash", 1.2, 4.8, {"min_input_tokens": 256001, "max_input_tokens": 1000000}),
    ("qwen3.6-plus", 2, 12, {"max_input_tokens": 256000}), ("qwen3.6-plus", 8, 48, {"min_input_tokens": 256001}),
    ("qwen3.5-plus", .8, 4.8, {"max_input_tokens": 128000}), ("qwen3.5-plus", 2, 12, {"min_input_tokens": 128001, "max_input_tokens": 256000}), ("qwen3.5-plus", 4, 24, {"min_input_tokens": 256001}),
    ("qwen3.6-flash", 1.2, 7.2, {"max_input_tokens": 256000}), ("qwen3.6-flash", 4.8, 28.8, {"min_input_tokens": 256001}),
    ("qwen3.5-flash", .2, 2, {"max_input_tokens": 128000}), ("qwen3.5-flash", .8, 8, {"min_input_tokens": 128001, "max_input_tokens": 256000}), ("qwen3.5-flash", 1.2, 12, {"min_input_tokens": 256001}),
    ("qwen-flash", .15, 1.5, {"max_input_tokens": 128000}), ("qwen-flash", .6, 6, {"min_input_tokens": 128001, "max_input_tokens": 256000}), ("qwen-flash", 1.2, 12, {"min_input_tokens": 256001}),
    ("qwen-turbo", .3, .6, {"mode": "non_thinking"}), ("qwen-turbo", .3, 3, {"mode": "thinking"}),
    ("qwen-long", .5, 2, {}), ("qwen-vl-max", 1.6, 4, {}), ("qwen-vl-plus", .8, 2, {}), ("qwen-vl-ocr", .3, .5, {}),
    ("qwen3-vl-plus", 1, 10, {"max_input_tokens": 32000}), ("qwen3-vl-plus", 1.5, 15, {"min_input_tokens": 32001, "max_input_tokens": 128000}), ("qwen3-vl-plus", 3, 30, {"min_input_tokens": 128001}),
    ("qwen3-vl-flash", .15, 1.5, {"max_input_tokens": 32000}), ("qwen3-vl-flash", .3, 3, {"min_input_tokens": 32001, "max_input_tokens": 128000}), ("qwen3-vl-flash", .6, 6, {"min_input_tokens": 128001}),
    ("qwen3-coder-plus", 4, 16, {"max_input_tokens": 32000}), ("qwen3-coder-plus", 6, 24, {"min_input_tokens": 32001, "max_input_tokens": 128000}), ("qwen3-coder-plus", 10, 40, {"min_input_tokens": 128001, "max_input_tokens": 256000}), ("qwen3-coder-plus", 20, 200, {"min_input_tokens": 256001}),
    ("qwen3-coder-flash", 1, 4, {"max_input_tokens": 32000}), ("qwen3-coder-flash", 1.5, 6, {"min_input_tokens": 32001, "max_input_tokens": 128000}), ("qwen3-coder-flash", 2.5, 10, {"min_input_tokens": 128001, "max_input_tokens": 256000}), ("qwen3-coder-flash", 5, 25, {"min_input_tokens": 256001}),
    ("qwen-math-plus", 4, 12, {}), ("qwen-math-turbo", 2, 6, {}), ("qwen-mt-plus", 1.8, 5.4, {}), ("qwen-mt-flash", .7, 1.95, {}), ("qwen-mt-turbo", .7, 1.95, {}), ("qwen-mt-lite", .6, 1.6, {}),
]:
    supports_explicit_cache = model.startswith(
        (
            "qwen3.7-",
            "qwen3.6-",
            "qwen3.5-",
            "qwen3-max",
            "qwen-plus",
            "qwen-flash",
            "qwen3-coder",
            "qwen3-vl",
        )
    )
    _add(
        "qwen",
        model,
        "CNY",
        inp,
        out,
        cached=round(inp * 0.2, 8),
        cache_write=round(inp * 1.25, 8) if supports_explicit_cache else None,
        conditions={
            **conditions,
            "implicit_cache_read_multiplier": 0.2,
            **(
                {
                    "explicit_cache_read_multiplier": 0.1,
                    "explicit_cache_write_multiplier": 1.25,
                }
                if supports_explicit_cache
                else {}
            ),
        },
        source_url=QWEN,
    )

# Versioned snapshots inherit the reviewed family tariff unless Qwen publishes
# a snapshot-specific price. Keeping explicit aliases matters because billing
# intentionally matches exact model IDs.
for alias, family in {
    "qwen3.7-max-2026-06-08": "qwen3.7-max",
    "qwen3.7-max-2026-05-20": "qwen3.7-max",
    "qwen3.7-max-preview": "qwen3.7-max",
    "qwen3.7-max-2026-05-17": "qwen3.7-max",
    "qwen3.7-plus-2026-05-26": "qwen3.7-plus",
    "qwen3.7-flash-2026-07-15": "qwen3.7-flash",
    "qwen3.6-plus-2026-04-02": "qwen3.6-plus",
    "qwen3.6-flash-2026-04-16": "qwen3.6-flash",
    "qwen3.5-plus-2026-02-15": "qwen3.5-plus",
    "qwen3.5-flash-2026-02-23": "qwen3.5-flash",
}.items():
    for source in [
        item
        for item in tuple(PRICING_CATALOG)
        if item["provider_key"] == "qwen" and item["model_id"] == family
    ]:
        _add(
            "qwen",
            alias,
            source["currency"],
            source["native_input_per_million"],
            source["native_output_per_million"],
            cached=source["native_cached_input_per_million"],
            cache_write=source["native_cache_write_per_million"],
            conditions=dict(source["conditions"]),
            source_url=source["source_url"],
        )

for model, text_input, audio_input, text_output, audio_output in [
    ("qwen3.5-omni-plus", 7, 53, 40, 213),
    ("qwen3.5-omni-flash", 2.2, 18, 13.3, 72),
]:
    _add("qwen", model, "CNY", text_input, text_output, conditions={"modality": "text_image_video"}, source_url=QWEN)
    _add("qwen", model, "CNY", audio_input, audio_output, conditions={"modality": "audio"}, source_url=QWEN)

# DashScope 通用文本向量：embedding 调用只按输入 Token 计费，输出恒为 0。
# models.dev 不收录这些型号，缺了这几行 memory_embedding 用量会一直停在 unpriced。
for model, embed_input in [
    ("text-embedding-v4", .5),
    ("text-embedding-v3", .5),
    ("text-embedding-v2", .7),
    ("text-embedding-v1", .7),
]:
    _add("qwen", model, "CNY", embed_input, 0, source_url=QWEN)


# Only explicit manufacturer families are eligible. In particular, an arbitrary
# reseller listing the same ID is not evidence of a manufacturer's price.
_FAMILIES = {
    "openai": ("gpt-", "o1", "o3", "o4-", "text-embedding-3-"),
    "deepseek": ("deepseek-",),
    "anthropic": ("claude-",),
    "google": ("gemini-",),
    "alibaba-cn": ("qwen",),
    "moonshotai": ("kimi-", "moonshot-"),
    "zai": ("glm-",),
    "minimax": ("minimax-",),
    "xiaomi": ("mimo-",),
    "xai": ("grok-",),
    "mistral": ("mistral-", "codestral-", "devstral-"),
}
_DEEPSEEK_FLASH = {
    "deepseek-flash", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017",
    "deepseek-v4.1-flash-1214", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp",
}


def model_origin(model_id: str) -> tuple[str | None, str]:
    model = model_id.strip().casefold().removeprefix("models/")
    for vendor, prefixes in _FAMILIES.items():
        name = model.removeprefix(f"{vendor}/")
        if name.startswith(prefixes):
            return vendor, name
    return None, model


# Flash rules start in November 2026, after the last holiday that year.
# https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
_HOLIDAYS_2027 = [
    f"2027-{month:02}-{day:02}"
    for month, first, last in ((1, 1, 3), (2, 5, 13), (4, 3, 5), (5, 1, 5),
                               (6, 9, 9), (9, 15, 15), (10, 1, 7))
    for day in range(first, last + 1)
]


def official_price_entries(vendor: str | None, model_id: str, base_url: str | None,
                           capabilities: dict[str, Any], now: datetime, *,
                           model_default: bool = False) -> list[dict[str, Any]]:
    """Use endpoint-specific rules only on that endpoint, never on a relay."""

    try:
        host = urlparse(base_url or "").hostname
    except ValueError:
        return []
    model = model_id.strip().casefold()
    if any(capabilities.get(key) not in (None, "", "standard") for key in ("billing_tier", "deployment", "plan", "mode")):
        return []
    items: list[dict[str, Any]] = []

    def add(inp, out, cached, *, currency="USD", source, conditions=None, ttl=None, effective=None):
        rules = dict(conditions or {})
        if ttl:
            rules["cache_write_per_million_by_ttl"] = ttl
        if effective:
            rules["rule_effective_date"] = effective
        item = _entry(vendor, model, currency, inp, out, cached=cached, conditions=rules, source_url=source)
        item.update(catalog_id=f"official:{vendor}:{model}:{rules.get('min_input_tokens', 0)}",
                    source="official_rule", as_of="2026-11-11", original_unit="per_million_tokens")
        items.append(item)

    if vendor == "openai" and model == "gpt-6.3-astra" and (model_default or host == "api.openai.com"):
        src = "https://developers.openai.com/api/docs/models/gpt-6.3-astra"
        for inp, out, read, write, long_write, tier in [
            ("8", "40", "0.4", "10", "20", {"max_input_tokens": 272000, "context_tier": "short"}),
            ("16", "60", "0.8", "20", "40", {"min_input_tokens": 272001, "context_tier": "long"}),
        ]:
            add(inp, out, read, source=src, conditions=tier, ttl={"30m": write, "12h": long_write})
            items[-1].update(native_cache_write_per_million=write, as_of="2026-12-20")
    elif vendor == "openai" and model == "gpt-5.6-sol" and (model_default or host == "api.openai.com"):
        add("4", "20", "0.4", source=OPENAI, conditions={"max_input_tokens": 272000, "context_tier": "short"}, ttl={"30m": "5", "12h": "10"})
        add("8", "30", "0.8", source=OPENAI, conditions={"min_input_tokens": 272001, "context_tier": "long"}, ttl={"30m": "10", "12h": "20"})
    elif vendor == "anthropic" and (model_default or host == "api.anthropic.com"):
        src = "https://platform.claude.com/docs/en/about-claude/pricing"
        if model == "claude-sonnet-4-6":
            add("3", "15", "0.3", source=src, ttl={"5m": "3.75", "1h": "6"})
        elif model == "claude-opus-5-5":
            add("4", "20", "0.2", source=src, ttl={"5m": "5", "1h": "8"})
        elif model == "claude-haiku-5-5":
            add("0.1", "0.5", "0.01", source=src, conditions={"max_input_tokens": 100000, "context_tier": "short"}, ttl={"5m": "0.125", "1h": "0.2"})
            add("0.5", "2.5", "0.05", source=src, conditions={"min_input_tokens": 100001, "context_tier": "long"}, ttl={"5m": "0.625", "1h": "1"})
    elif vendor == "google" and model == "gemini-3.1-pro-preview" and (model_default or host == "generativelanguage.googleapis.com"):
        for item in PRICING_CATALOG:
            if item["provider_key"] == vendor and item["model_id"] == model:
                add(item["native_input_per_million"], item["native_output_per_million"],
                    item["native_cached_input_per_million"], source=GEMINI, conditions=item["conditions"])
    elif (vendor, host) == ("alibaba-cn", "dashscope.aliyuncs.com") and model in {
        "text-embedding-v1", "text-embedding-v2", "text-embedding-v3", "text-embedding-v4",
    } and capabilities.get("region") in (None, "", "cn-beijing"):
        item = next(item for item in PRICING_CATALOG if item["provider_key"] == "qwen" and item["model_id"] == model)
        add(item["native_input_per_million"], item["native_output_per_million"], None, currency="CNY", source=QWEN)
    elif ((vendor == "deepseek" and (model_default or host == "api.deepseek.com")
           and model in _DEEPSEEK_FLASH | {"deepseek-v4-pro"})
          or ((vendor, host) == ("alibaba-cn", "dashscope.aliyuncs.com")
              and model in {"deepseek-v4.1-flash", "deepseek-v4.1-flash-1017"}
              and capabilities.get("region") in (None, "", "cn-beijing"))):
        local_day = now.astimezone(ZoneInfo("Asia/Shanghai")).date()
        updated = local_day >= date(2026, 11, 11)
        if vendor == "deepseek" and not updated:
            return []
        conditions = {"time_zone": "Asia/Shanghai", "peak_multiplier": "2", "require_cache_read_usage": True}
        if vendor == "deepseek":
            conditions.update(peak_windows=["09:00-12:00", "14:00-18:00"], peak_weekdays=list(range(5)),
                peak_excluded_dates=sorted(set(_HOLIDAYS_2027 + list(capabilities.get("billing_holidays") or []))),
                holiday_calendar_years=sorted({2026, 2027, *(capabilities.get("billing_holiday_calendar_years") or [])}),
                require_holiday_calendar=True)
        else:
            conditions.update(peak_windows=["08:00-22:00"])
        pro = model == "deepseek-v4-pro"
        if vendor == "deepseek" and capabilities.get("billing_currency") == "USD":
            rates = ("0.66", "1.98", "0.022") if pro else ("0.15", "0.6", "0.003")
            add(*rates, source=DS, conditions=conditions, effective="2026-11-11")
        else:
            rates = ("4.5", "13.5", "0.15") if pro else ("1", "4", "0.02" if updated else None)
            add(*rates, currency="CNY", source="https://api-docs.deepseek.com/zh-cn/quick_start/pricing"
                if vendor == "deepseek" else QWEN, conditions=conditions, effective="2026-11-11" if updated else None)
        if vendor == "deepseek":
            items[-1].update(as_of="2026-12-20")
    return items


def reviewed_catalog(now: datetime) -> list[dict[str, Any]]:
    models = ["gpt-6.3-astra", "gpt-5.6-sol", "claude-sonnet-4-6", "claude-opus-5-5",
              "claude-haiku-5-5", "gemini-3.1-pro-preview", "deepseek-v4-pro", *sorted(_DEEPSEEK_FLASH)]
    return [item for name in models for caps in ([{}, {"billing_currency": "USD"}] if name.startswith("deepseek-") else [{}])
            for item in official_price_entries(model_origin(name)[0], name, None, caps, now, model_default=True)]
