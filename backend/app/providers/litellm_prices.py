"""USD text tariffs from the public LiteLLM price map, keyed by API channel and model."""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx

from app.core.config import get_settings
from app.core.money import amount_text, decimal_amount, exact_money

URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
CHANNELS = {
    "openai": "openai", "anthropic": "anthropic", "gemini": "google",
    "deepseek": "deepseek", "openrouter": "openrouter",
}
TIER = re.compile(r"(?:input|output)_cost_per_token_above_(\d+)k_tokens$")


@exact_money
def _rates(row: dict, suffix: str, provider: str) -> dict:
    def rate(name: str) -> str | None:
        value = row.get(name + suffix)
        return None if value is None else amount_text(decimal_amount(value) * 1_000_000)

    inp, out = rate("input_cost_per_token"), rate("output_cost_per_token")
    if inp is None or out is None:
        raise ValueError("Incomplete input/output tariff")
    read = rate("cache_read_input_token_cost")
    if read is None:
        read = rate("input_cost_per_token_cache_hit")
    write = rate("cache_creation_input_token_cost")
    conditions = {}
    for hours, short in ((1, "5m"), (12, "30m")):
        key = f"cache_creation_input_token_cost_above_{hours}hr"
        if key in row or key + suffix in row:
            rates = {short: write, f"{hours}h": rate(key)}
            conditions["cache_write_per_million_by_ttl"] = {k: v for k, v in rates.items() if v is not None}
            write = None  # The write duration is mandatory for split prices.
            break
    if provider == "deepseek" and read is not None:
        conditions["require_cache_read_usage"] = True
    return dict(native_input_per_million=inp, native_output_per_million=out,
                native_cached_input_per_million=read, native_cache_write_per_million=write,
                conditions=conditions)


def build_entries(raw: dict, as_of: str) -> list[dict[str, Any]]:
    entries = []
    for name, row in raw.items():
        if not isinstance(row, dict) or row.get("mode") not in {"chat", "responses"}:
            continue
        provider = row.get("litellm_provider")
        if provider not in CHANNELS or row.get("currency", "USD") != "USD":
            continue
        model = name.removeprefix(provider + "/")
        qualified = raw.get(f"{provider}/{model}")
        if model == name and isinstance(qualified, dict) and qualified.get("litellm_provider") == provider:
            continue
        channel = CHANNELS[provider]
        thresholds = sorted({int(m[1]) for key in row if (m := TIER.fullmatch(key))})
        tiers = []
        for index, limit in enumerate([0, *thresholds]):
            try:
                suffix = f"_above_{limit}k_tokens" if limit else ""
                rates = _rates(row, suffix, provider)
                if limit:
                    rates["conditions"]["min_input_tokens"] = limit * 1000 + 1
                if index < len(thresholds):
                    rates["conditions"]["max_input_tokens"] = thresholds[index] * 1000
                tiers.append(dict(catalog_id=f"litellm:{name}:{limit}", provider_key=channel,
                                  model_id=model, source="litellm", source_url=URL, as_of=as_of,
                                  currency="USD", **rates))
            except ValueError:
                # Keep the bounds on valid tiers. Missing tiers remain unpriced.
                continue
        entries.extend(tiers)
    return entries


def _path() -> Path:
    return get_settings().storage_root.parent / "litellm_prices.json"


@lru_cache(maxsize=2)
def _read(path: Path, mtime_ns: int) -> dict:
    snapshot = json.loads(path.read_text(encoding="utf-8"))
    index = {}
    for item in snapshot["entries"]:
        index.setdefault((item["provider_key"], item["model_id"]), []).append(item)
    return {**snapshot, "index": index}


def snapshot() -> dict:
    path = _path()
    try:
        return _read(path, path.stat().st_mtime_ns)
    except (OSError, ValueError, TypeError, KeyError):
        return {"entries": [], "index": {}, "fetched_at": None}


def stale() -> bool:
    fetched = snapshot()["fetched_at"]
    return not fetched or (datetime.now(timezone.utc) - datetime.fromisoformat(fetched)).total_seconds() >= 86400


def refresh() -> None:
    response = httpx.get(URL, timeout=30)
    response.raise_for_status()
    raw = response.json(parse_float=str)
    now = datetime.now(timezone.utc).isoformat()
    entries = build_entries(raw, now[:10])
    if not entries:
        raise ValueError("Empty LiteLLM price map")
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        temp.write_text(json.dumps({"fetched_at": now, "entries": entries}), encoding="utf-8")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)
