"""Unified WeatherData contract and non-widget channel fallback renderers."""
from __future__ import annotations

from datetime import datetime
from html import escape
from typing import Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field


def wmo_condition_label(code: int | float | None) -> str:
    if not isinstance(code, (int, float)) or isinstance(code, bool):
        return ""
    value = int(code)
    if value == 0:
        return "晴"
    if value == 1:
        return "大部晴"
    if value == 2:
        return "多云"
    if value == 3:
        return "阴"
    if value in {45, 48}:
        return "雾"
    if 51 <= value <= 57:
        return "毛毛雨"
    if 61 <= value <= 67:
        return "雨"
    if 71 <= value <= 77:
        return "雪"
    if 80 <= value <= 82:
        return "阵雨"
    if value in {85, 86}:
        return "阵雪"
    if 95 <= value <= 99:
        return "雷雨"
    return ""


def _finite_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value != value or value in (float("inf"), float("-inf")):
        return None
    return float(value)


def _finite_int(value: Any) -> int | None:
    num = _finite_float(value)
    return int(round(num)) if num is not None else None


def _clean_city_name(raw_location: Any) -> tuple[str, str | None, str | None]:
    if isinstance(raw_location, dict):
        city = str(raw_location.get("city") or raw_location.get("name") or "").strip()
        region = str(raw_location.get("region") or "").strip() or None
        country_code = str(raw_location.get("country_code") or "").strip() or None
        if not city:
            city = region or str(raw_location.get("country") or "").strip()
        return city, region, country_code
    text = str(raw_location or "").strip()
    if not text:
        return "", None, None
    parts = [segment.strip() for segment in text.split("·") if segment.strip()]
    if len(parts) >= 2 and len(parts[-1]) == 2 and parts[-1].isalpha():
        return parts[0], parts[1] if len(parts) > 2 else None, parts[-1].upper()
    return parts[0] if parts else text, None, None


class WeatherCurrent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    temperature_c: float | None = None
    apparent_temperature_c: float | None = None
    weather_code: int | None = None
    condition: str = ""
    humidity_pct: float | None = None
    wind_speed_kmh: float | None = None
    precipitation_mm: float | None = None
    temp_unit: str = "°C"
    wind_unit: str = "km/h"
    observed_at: str | None = None


class WeatherDay(BaseModel):
    model_config = ConfigDict(extra="forbid")

    date: str
    weather_code: int | None = None
    condition: str = ""
    low_c: float | None = None
    high_c: float | None = None
    precipitation_probability_pct: float | None = None


class WeatherData(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1] = 1
    kind: Literal["weather"] = "weather"
    city: str = ""
    region: str | None = None
    country_code: str | None = None
    location_source: str | None = None
    provider: str = ""
    fetched_at: str | None = None
    timezone: str | None = None
    current: WeatherCurrent = Field(default_factory=WeatherCurrent)
    today_high_c: float | None = None
    today_low_c: float | None = None
    precipitation_probability_pct: float | None = None
    daily: list[WeatherDay] = Field(default_factory=list)


def normalize_weather_result(result: dict[str, Any]) -> WeatherData:
    raw_location = result.get("location")
    city, region, country_code = _clean_city_name(raw_location)
    location_source = (
        raw_location.get("source")
        if isinstance(raw_location, dict)
        else result.get("location_source")
    )
    if not isinstance(location_source, str) or not location_source.strip():
        location_source = None

    raw_current = result.get("current") if isinstance(result.get("current"), dict) else {}
    current_units = (
        result.get("current_units") if isinstance(result.get("current_units"), dict) else {}
    )
    weather_code = _finite_int(raw_current.get("weather_code"))
    current = WeatherCurrent(
        temperature_c=_finite_float(raw_current.get("temperature_2m")),
        apparent_temperature_c=_finite_float(raw_current.get("apparent_temperature")),
        weather_code=weather_code,
        condition=wmo_condition_label(weather_code),
        humidity_pct=_finite_float(raw_current.get("relative_humidity_2m")),
        wind_speed_kmh=_finite_float(raw_current.get("wind_speed_10m")),
        precipitation_mm=_finite_float(raw_current.get("precipitation")),
        temp_unit=str(current_units.get("temperature_2m") or "°C"),
        wind_unit=str(current_units.get("wind_speed_10m") or "km/h"),
        observed_at=str(raw_current.get("time")) if raw_current.get("time") else None,
    )

    raw_daily = result.get("daily") if isinstance(result.get("daily"), dict) else {}
    times = raw_daily.get("time") if isinstance(raw_daily.get("time"), list) else []
    codes = raw_daily.get("weather_code") if isinstance(raw_daily.get("weather_code"), list) else []
    mins = (
        raw_daily.get("temperature_2m_min")
        if isinstance(raw_daily.get("temperature_2m_min"), list)
        else []
    )
    maxs = (
        raw_daily.get("temperature_2m_max")
        if isinstance(raw_daily.get("temperature_2m_max"), list)
        else []
    )
    precips = (
        raw_daily.get("precipitation_probability_max")
        if isinstance(raw_daily.get("precipitation_probability_max"), list)
        else []
    )

    daily_items: list[WeatherDay] = []
    for idx, day_str in enumerate(times[:7]):
        if not isinstance(day_str, str) or not day_str.strip():
            continue
        day_code = _finite_int(codes[idx]) if idx < len(codes) else None
        daily_items.append(
            WeatherDay(
                date=day_str.strip(),
                weather_code=day_code,
                condition=wmo_condition_label(day_code),
                low_c=_finite_float(mins[idx]) if idx < len(mins) else None,
                high_c=_finite_float(maxs[idx]) if idx < len(maxs) else None,
                precipitation_probability_pct=(
                    _finite_float(precips[idx]) if idx < len(precips) else None
                ),
            )
        )

    first_day = daily_items[0] if daily_items else None
    return WeatherData(
        city=city,
        region=region,
        country_code=country_code,
        location_source=location_source,
        provider=str(result.get("provider") or ""),
        fetched_at=str(result.get("fetched_at")) if result.get("fetched_at") else None,
        timezone=str(result.get("timezone")) if result.get("timezone") else None,
        current=current,
        today_high_c=first_day.high_c if first_day else None,
        today_low_c=first_day.low_c if first_day else None,
        precipitation_probability_pct=(
            first_day.precipitation_probability_pct if first_day else None
        ),
        daily=daily_items,
    )


def _format_temp(value: float | None, *, digits: int | None = None) -> str:
    if value is None:
        return "—"
    if digits == 0 or (digits is None and float(value).is_integer()):
        return f"{int(round(value))}°"
    return f"{value:.1f}°"


def _format_clock(fetched_at: str | None, tz_name: str | None) -> str:
    if not fetched_at:
        return ""
    try:
        dt = datetime.fromisoformat(fetched_at.replace("Z", "+00:00"))
        if tz_name:
            try:
                dt = dt.astimezone(ZoneInfo(tz_name))
            except ZoneInfoNotFoundError:
                pass
        return dt.strftime("%H:%M")
    except ValueError:
        return ""


def format_weather_text(weather: WeatherData) -> str:
    """Plain-text fallback for WeChat, Feishu, and other non-widget channels."""
    city = weather.city or "当地"
    lines: list[str] = []
    headline_parts = [city, _format_temp(weather.current.temperature_c)]
    if weather.current.condition:
        headline_parts.append(weather.current.condition)
    lines.append(" ".join(headline_parts))

    detail_parts: list[str] = []
    if weather.current.apparent_temperature_c is not None:
        detail_parts.append(f"体感 {_format_temp(weather.current.apparent_temperature_c)}")
    if weather.today_high_c is not None or weather.today_low_c is not None:
        detail_parts.append(
            f"最高 {_format_temp(weather.today_high_c, digits=0)} / 最低 {_format_temp(weather.today_low_c, digits=0)}"
        )
    if weather.current.humidity_pct is not None:
        detail_parts.append(f"湿度 {int(round(weather.current.humidity_pct))}%")
    if weather.current.wind_speed_kmh is not None:
        detail_parts.append(f"风速 {weather.current.wind_speed_kmh:.1f} {weather.current.wind_unit}")
    if weather.precipitation_probability_pct is not None:
        detail_parts.append(f"降雨概率 {int(round(weather.precipitation_probability_pct))}%")
    if detail_parts:
        lines.append(" · ".join(detail_parts))

    if weather.daily:
        lines.append("")
        for day in weather.daily[:5]:
            cond = f" {day.condition}" if day.condition else ""
            lines.append(
                f"{day.date}{cond}：{_format_temp(day.low_c, digits=0)} ~ {_format_temp(day.high_c, digits=0)}"
            )

    footer_parts: list[str] = []
    if weather.provider:
        footer_parts.append(weather.provider)
    clock = _format_clock(weather.fetched_at, weather.timezone)
    if clock:
        footer_parts.append(f"{clock} 更新")
    if footer_parts:
        lines.append(" · ".join(footer_parts))
    return "\n".join(lines)


def render_weather_fallback_svg(weather: WeatherData) -> str:
    """Minimalist static SVG fallback ready for image export on IM channels."""
    city = escape(weather.city or "当地")
    temp = escape(_format_temp(weather.current.temperature_c))
    condition = escape(weather.current.condition or "")
    apparent = (
        f"体感 {escape(_format_temp(weather.current.apparent_temperature_c))}"
        if weather.current.apparent_temperature_c is not None
        else ""
    )
    high_low_parts = []
    if weather.today_high_c is not None:
        high_low_parts.append(f"最高 {escape(_format_temp(weather.today_high_c, digits=0))}")
    if weather.today_low_c is not None:
        high_low_parts.append(f"最低 {escape(_format_temp(weather.today_low_c, digits=0))}")
    high_low = "   ".join(high_low_parts)

    metrics = []
    if weather.current.humidity_pct is not None:
        metrics.append(f"湿度 {int(round(weather.current.humidity_pct))}%")
    if weather.current.wind_speed_kmh is not None:
        metrics.append(f"风速 {weather.current.wind_speed_kmh:.1f} {escape(weather.current.wind_unit)}")
    metrics_line = "    ".join(metrics)

    rows_svg: list[str] = []
    days = weather.daily[:5]
    all_lows = [d.low_c for d in days if d.low_c is not None]
    all_highs = [d.high_c for d in days if d.high_c is not None]
    scale_min = min(all_lows) if all_lows else 0.0
    scale_max = max(all_highs) if all_highs else 1.0
    span = max(scale_max - scale_min, 1.0)
    base_y = 216
    for idx, day in enumerate(days):
        y = base_y + idx * 32
        bar_x = 160.0
        bar_w = 240.0
        low_v = day.low_c if day.low_c is not None else scale_min
        high_v = day.high_c if day.high_c is not None else scale_max
        left = bar_x + ((low_v - scale_min) / span) * bar_w
        seg_w = max(((high_v - low_v) / span) * bar_w, 12.0)
        rows_svg.append(
            f'<text x="24" y="{y}" font-size="13" fill="#18181b">{escape(day.date)}</text>'
            f'<text x="148" y="{y}" text-anchor="end" font-size="13" fill="#71717a">{escape(_format_temp(day.low_c, digits=0))}</text>'
            f'<rect x="{bar_x}" y="{y - 8}" width="{bar_w}" height="6" rx="3" fill="#f4f4f5"/>'
            f'<rect x="{left:.1f}" y="{y - 8}" width="{seg_w:.1f}" height="6" rx="3" fill="#f59e0b"/>'
            f'<text x="456" y="{y}" text-anchor="end" font-size="13" fill="#18181b">{escape(_format_temp(day.high_c, digits=0))}</text>'
        )

    height = max(220, base_y + len(days) * 32 + 44)
    footer_y = height - 18
    clock = _format_clock(weather.fetched_at, weather.timezone)
    footer_left = escape(" · ".join(p for p in (weather.provider, f"{clock} 更新" if clock else "") if p))
    footer_right = (
        escape(f"降雨概率 {int(round(weather.precipitation_probability_pct))}%")
        if weather.precipitation_probability_pct is not None
        else ""
    )

    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="480" height="{height}" viewBox="0 0 480 {height}">'
        f'<rect x="0.5" y="0.5" width="479" height="{height - 1}" rx="8" fill="#ffffff" stroke="#e4e4e7"/>'
        f'<text x="24" y="34" font-size="15" font-weight="600" fill="#18181b">{city}</text>'
        f'<text x="456" y="34" text-anchor="end" font-size="12" fill="#71717a">实时天气</text>'
        f'<text x="24" y="96" font-size="44" font-weight="600" fill="#09090b">{temp}</text>'
        f'<text x="150" y="76" font-size="15" font-weight="600" fill="#18181b">{condition}</text>'
        f'<text x="150" y="96" font-size="12" fill="#71717a">{apparent}</text>'
        f'<text x="24" y="122" font-size="13" fill="#71717a">{high_low}</text>'
        f'<text x="24" y="150" font-size="13" fill="#18181b">{metrics_line}</text>'
        f'<line x1="24" y1="170" x2="456" y2="170" stroke="#f4f4f5"/>'
        f'<text x="24" y="192" font-size="12" fill="#71717a">未来预报</text>'
        + "".join(rows_svg)
        + f'<line x1="24" y1="{footer_y - 22}" x2="456" y2="{footer_y - 22}" stroke="#f4f4f5"/>'
        + f'<text x="24" y="{footer_y}" font-size="12" fill="#71717a">{footer_left}</text>'
        + f'<text x="456" y="{footer_y}" text-anchor="end" font-size="12" fill="#71717a">{footer_right}</text>'
        + "</svg>"
    )
