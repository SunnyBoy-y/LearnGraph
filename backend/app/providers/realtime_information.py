"""Bounded, explicit sources for short current-information queries.

These tools do not depend on a search provider and never substitute search
results or stale cache entries when their selected source fails.
"""
from __future__ import annotations

import html
import json
import os
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from functools import lru_cache
from time import monotonic
from urllib.parse import urlsplit
from xml.etree import ElementTree
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from app.core.errors import AppError
from app.services.location import LocationResolver


class ApproximateLocation(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    city: str = Field(min_length=1, max_length=120)
    region: str = Field(default="", max_length=120)
    country_code: str = Field(default="", max_length=2)
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)
    timezone: str = Field(max_length=80)
    source: str = "client_ip"

    @field_validator("source")
    @classmethod
    def ip_source(cls, value):
        if value != "client_ip":
            raise ValueError("location source must be client_ip")
        return value

    @field_validator("timezone")
    @classmethod
    def valid_timezone(cls, value):
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise ValueError("unknown timezone") from exc
        return value


class ClientEnvironment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    timezone: str = Field(default="UTC", max_length=80)
    location: ApproximateLocation | None = None
    location_status: str = "unavailable"
    _timezone = field_validator("timezone")(ApproximateLocation.valid_timezone.__func__)

    @field_validator("location_status")
    @classmethod
    def valid_status(cls, value):
        if value not in {"pending", "available", "unavailable"}:
            raise ValueError("invalid location status")
        return value


class WeatherQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    city: str | None = Field(default=None, min_length=1, max_length=120)
    country_code: str | None = Field(default=None, pattern=r"^[A-Z]{2}$")
    days: int = Field(default=3, ge=1, le=7)


class NewsQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    category: str = "general"
    limit: int = Field(default=3, ge=1, le=5)
    max_age_hours: int = Field(default=48, ge=1, le=168)


NEWS_FEEDS = {
    "general": ("中新网", "https://www.chinanews.com.cn/rss/scroll-news.xml"),
    "world": ("中新网", "https://www.chinanews.com.cn/rss/world.xml"),
    "business": ("中新网", "https://www.chinanews.com.cn/rss/finance.xml"),
    "technology": ("IT之家", "https://www.ithome.com/rss/"),
}


class CurrentLocationQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")


def location_tool_definition():
    return {"type": "function", "function": {
        "name": "get_user_location",
        "description": "读取当前客户端主动提供的手动城市、设备大致位置或 IP 估算。不调用设备权限，不返回坐标。没有位置时使用呈现的位置控件或请用户提供城市。IP 不等同于实际所在地。",
        "parameters": CurrentLocationQuery.model_json_schema(),
    }}


def information_tool_definitions():
    definitions = []
    for name, description, schema in (
        ("get_weather", "查询实时天气及未来 1 到 7 天天气，使用 Open-Meteo。用户指定城市时传 city；未指定时省略 city，自动使用客户端位置，无需先调用 get_user_location。成功调用后系统会自动展示原生天气卡片，请直接用简洁文字总结和给建议，不要再用 ui_stream 或 canvas_emit_trusted_component 重复生成天气卡片，也不要编造缺失的天气字段。标明位置来源；location_required 时引导用户选择位置，不猜城市。", WeatherQuery),
        ("get_news", "从官方 RSS 获取近期新闻标题、准确发布时间和原文链接，不使用搜索。category: general 综合、world 国际、business 财经、technology 科技。只描述返回条目，不声称覆盖全部新闻。", NewsQuery),
    ):
        parameters = schema.model_json_schema()
        if name == "get_news":
            parameters["properties"]["category"]["enum"] = list(NEWS_FEEDS)
        definitions.append({"type": "function", "function": {"name": name, "description": description, "parameters": parameters}})
    return definitions


def _read(url: str, params: dict | None = None) -> bytes:
    try:
        with httpx.Client(timeout=httpx.Timeout(12, connect=5), follow_redirects=False) as client:
            with client.stream("GET", url, params=params, headers={"User-Agent": "LearnGraph/1.0 information reader"}) as response:
                response.raise_for_status()
                chunks = bytearray()
                for chunk in response.iter_bytes():
                    chunks.extend(chunk)
                    if len(chunks) > 1_048_576:
                        raise ValueError("source response too large")
                return bytes(chunks)
    except (httpx.HTTPError, ValueError) as exc:
        # Do not expose request URLs: a commercial weather key can be in params.
        raise AppError(502, "information_source_unavailable", "专用信息源暂时不可用，请稍后重试。") from exc


def _json(url: str, params: dict) -> dict:
    try:
        data = json.loads(_read(url, params))
        if not isinstance(data, dict) or data.get("error"):
            raise ValueError("invalid source response")
        return data
    except (ValueError, TypeError) as exc:
        raise AppError(502, "information_source_invalid", "专用信息源返回了无效数据。") from exc


@lru_cache(maxsize=256)
def _geocode(city: str, country_code: str | None, region: str | None, hour: int) -> tuple:
    params = {"name": city, "count": 5, "language": "zh", "format": "json"}
    if country_code:
        params["countryCode"] = country_code
    key = os.environ.get("OPEN_METEO_API_KEY", "").strip()
    endpoint = "https://customer-geocoding-api.open-meteo.com/v1/search" if key else "https://geocoding-api.open-meteo.com/v1/search"
    if key:
        params["apikey"] = key
    candidates = _json(endpoint, params).get("results") or []
    if not candidates and city.endswith("市") and len(city) > 2:
        candidates = _json(endpoint, {**params, "name": city[:-1]}).get("results") or []
    candidates = [c for c in candidates if isinstance(c, dict) and c.get("name") and (not country_code or c.get("country_code") == country_code)]
    if not candidates:
        raise AppError(422, "location_not_found", "未找到该城市，请提供城市名称及所在国家。")
    exact = [c for c in candidates if str(c["name"]).casefold().removesuffix("市") == city.casefold().removesuffix("市")]
    choices = exact or candidates
    if region:
        def normalize(value):
            return str(value or "").casefold().removesuffix("省").removesuffix("市")
        matching = [c for c in choices if normalize(c.get("admin1")) == normalize(region)]
        choices = matching or choices
    if len({c.get("country_code") for c in choices}) > 1:
        raise AppError(422, "location_ambiguous", "城市名存在歧义，请说明国家。", {"candidates": [{"city": c["name"], "country_code": c.get("country_code")} for c in choices]})
    loc = choices[0]
    try:
        lat, lon = float(loc["latitude"]), float(loc["longitude"])
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            raise ValueError
    except (KeyError, TypeError, ValueError) as exc:
        raise AppError(502, "information_source_invalid", "城市解析服务返回了无效坐标。") from exc
    return loc["name"], loc.get("country_code", ""), lat, lon


@lru_cache(maxsize=256)
def _search_cities_cached(query: str, limit: int, hour: int) -> tuple[dict, ...]:
    params = {"name": query, "count": max(1, min(limit, 10)), "language": "zh", "format": "json"}
    key = os.environ.get("OPEN_METEO_API_KEY", "").strip()
    endpoint = "https://customer-geocoding-api.open-meteo.com/v1/search" if key else "https://geocoding-api.open-meteo.com/v1/search"
    if key:
        params["apikey"] = key
    raw = _json(endpoint, params).get("results") or []
    if not raw and query.endswith("市") and len(query) > 2:
        raw = _json(endpoint, {**params, "name": query[:-1]}).get("results") or []
    items: list[dict] = []
    seen: set[tuple[str, str, str]] = set()
    for candidate in raw:
        if not isinstance(candidate, dict):
            continue
        name = str(candidate.get("name") or "").strip()
        if len(name) < 2 or len(name) > 120:
            continue
        raw_code = str(candidate.get("country_code") or "").strip().upper()
        country_code = raw_code if len(raw_code) == 2 and raw_code.isascii() and raw_code.isalpha() else None
        country = str(candidate.get("country") or "").strip()[:120] or None
        admin1 = str(candidate.get("admin1") or "").strip()[:120] or None
        dedup_key = (name.casefold(), country_code or "", (admin1 or "").casefold())
        if dedup_key in seen:
            continue
        seen.add(dedup_key)
        items.append({"city": name, "country_code": country_code, "country": country, "admin1": admin1})
        if len(items) >= limit:
            break
    return tuple(items)


def search_cities(query: str, limit: int = 6) -> list[dict]:
    normalized = query.strip()
    if len(normalized) < 1 or len(normalized) > 120:
        return []
    return [dict(item) for item in _search_cities_cached(normalized, max(1, min(limit, 10)), int(monotonic() // 3600))]


def get_weather(query: WeatherQuery, environment: dict | None, resolver: LocationResolver | None = None) -> dict:
    if query.city:
        name, code, lat, lon = _geocode(query.city.strip(), query.country_code, None, int(monotonic() // 3600))
        location = {"city": name, "country_code": code, "latitude": lat, "longitude": lon, "source": "user_city", "precision": "city"}
    elif resolver is not None:
        resolved = resolver.resolve()
        if resolved is None or (resolved.latitude is None and not resolved.city):
            raise AppError(422, "location_required", "尚未取得可用于查询天气的位置，请授权设备定位或选择所在城市。")
        location = resolved.public()
        if resolved.latitude is not None:
            location.update(latitude=resolved.latitude, longitude=resolved.longitude)
        else:
            try:
                name, code, lat, lon = _geocode(resolved.city, resolved.country_code, resolved.region, int(monotonic() // 3600))
            except AppError as exc:
                if not (resolved.source == "ip" and exc.code in {"location_not_found", "location_ambiguous"}):
                    raise
                raise AppError(422, "location_required", "无法确定 IP 对应的城市，请授权设备定位或选择所在城市。") from exc
            location.update(city=name, country_code=code, latitude=lat, longitude=lon)
    else:
        env = ClientEnvironment.model_validate(environment or {})
        if env.location_status != "available" or env.location is None:
            raise AppError(422, "location_required", "尚未取得客户端近似位置，请询问用户所在城市。")
        location = env.location.model_dump()
    params = {
        "latitude": location["latitude"], "longitude": location["longitude"], "timezone": "auto", "forecast_days": query.days,
        "current": "temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m",
        "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    }
    # Free endpoint is for non-commercial use. Paid deployments set this key;
    # the customer endpoint is selected explicitly, never as a failure fallback.
    key = os.environ.get("OPEN_METEO_API_KEY", "").strip()
    endpoint = "https://customer-api.open-meteo.com/v1/forecast" if key else "https://api.open-meteo.com/v1/forecast"
    if key:
        params["apikey"] = key
    data = _json(endpoint, params)
    current = data.get("current") or {}
    try:
        observed = datetime.fromisoformat(current["time"]).replace(tzinfo=ZoneInfo(data["timezone"]))
        age = datetime.now(timezone.utc) - observed
        if age > timedelta(hours=2) or age < -timedelta(minutes=30) or current.get("temperature_2m") is None:
            raise ValueError("stale or missing weather")
        daily = data["daily"]
        if not daily.get("time") or any(len(daily.get(k, [])) != len(daily["time"]) for k in ("weather_code", "temperature_2m_max", "temperature_2m_min", "precipitation_probability_max")):
            raise ValueError("incomplete forecast")
    except (KeyError, TypeError, ValueError, ZoneInfoNotFoundError) as exc:
        raise AppError(502, "weather_data_invalid", "天气源返回的数据不完整或已过期。") from exc
    location = {key: value for key, value in location.items() if key not in {"latitude", "longitude", "accuracy_meters"}}
    return {"provider": "Open-Meteo", "fetched_at": datetime.now(timezone.utc).isoformat(), "location": location, "timezone": data["timezone"], "current": current, "current_units": data.get("current_units", {}), "daily": daily, "daily_units": data.get("daily_units", {}), "weather_code_standard": "WMO: 0晴,1大部晴,2多云,3阴,45/48雾,51-57毛毛雨,61-67雨,71-77雪,80-82阵雨,85/86阵雪,95-99雷雨", "sources": [{"title": "Open-Meteo 天气预报", "url": "https://open-meteo.com/en/docs"}]}


def get_news(query: NewsQuery) -> dict:
    if query.category not in NEWS_FEEDS:
        raise AppError(422, "invalid_tool_arguments", "不支持的新闻分类。")
    source, url = NEWS_FEEDS[query.category]
    raw = _read(url)
    now = datetime.now(timezone.utc)
    try:
        if b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper():
            raise ValueError("XML declarations are not permitted")
        root = ElementTree.fromstring(raw)
        if root.tag != "rss":
            raise ValueError("not RSS")
    except (ElementTree.ParseError, ValueError) as exc:
        raise AppError(502, "news_feed_invalid", "新闻源返回了无效订阅数据。") from exc
    items, seen = [], set()
    for item in root.findall("./channel/item"):
        title = html.unescape(item.findtext("title") or "").strip()[:400]
        link = (item.findtext("link") or "").strip()
        try:
            published = parsedate_to_datetime(item.findtext("pubDate") or "")
            if published.tzinfo is None:
                continue
            host = urlsplit(link).hostname or ""
            expected = "ithome.com" if query.category == "technology" else "chinanews.com.cn"
            if urlsplit(link).scheme not in {"https", "http"} or not (host == expected or host.endswith("." + expected)):
                continue
            if not title or link in seen or not timedelta(minutes=-10) <= now - published <= timedelta(hours=query.max_age_hours):
                continue
        except (ValueError, TypeError, OverflowError):
            continue
        seen.add(link)
        items.append({"title": title, "url": link, "source": source, "published_at": published.isoformat()})
    items.sort(key=lambda i: i["published_at"], reverse=True)
    items = items[:query.limit]
    if not items:
        raise AppError(502, "news_no_recent_items", "所选新闻源没有符合时间范围的条目，不能据此播报最新新闻。")
    return {"provider": source, "feed_url": url, "fetched_at": now.isoformat(), "coverage": "所选订阅源近期条目，不代表全部新闻", "items": items, "sources": items}


def execute_information_tool(name: str, arguments: dict, environment: dict | None = None, *, resolver: LocationResolver | None = None) -> dict:
    try:
        if name == "get_weather":
            return get_weather(WeatherQuery.model_validate(arguments), environment, resolver)
        if name == "get_user_location":
            CurrentLocationQuery.model_validate(arguments)
            location = resolver.resolve() if resolver is not None else None
            if location is None:
                raise AppError(422, "location_required", "尚未取得位置，请授权设备定位或选择所在城市。")
            return {"location": location.public()}
        return get_news(NewsQuery.model_validate(arguments))
    except ValidationError as exc:
        raise AppError(422, "invalid_tool_arguments", "天气、新闻或位置参数无效。") from exc
