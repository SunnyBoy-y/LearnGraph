import json
from datetime import datetime, timezone

from app.services.card_protocol import external_result
from app.services.weather_contract import (
    format_weather_text,
    normalize_weather_result,
    render_weather_fallback_svg,
)


def _sample_result():
    return {
        "provider": "Open-Meteo",
        "fetched_at": "2026-11-28T15:43:00Z",
        "timezone": "Asia/Shanghai",
        "location": {
            "city": "杭州",
            "country_code": "CN",
            "source": "ip",
            "latitude": 30.27,
            "longitude": 120.15,
        },
        "current": {
            "time": "2026-11-28T23:43",
            "temperature_2m": 7.7,
            "apparent_temperature": 5.7,
            "relative_humidity_2m": 67,
            "wind_speed_10m": 0.9,
            "weather_code": 0,
        },
        "current_units": {"temperature_2m": "°C", "wind_speed_10m": "km/h"},
        "daily": {
            "time": ["2026-11-28", "2026-11-29", "2026-11-30"],
            "weather_code": [0, 0, 0],
            "temperature_2m_min": [7, 4, 6],
            "temperature_2m_max": [18, 16, 23],
            "precipitation_probability_max": [0, 10, 0],
        },
        "daily_units": {"precipitation_probability_max": "%"},
    }


def test_normalize_weather_result_strips_country_suffix_and_preserves_data():
    weather = normalize_weather_result(_sample_result())
    assert weather.city == "杭州"
    assert weather.country_code == "CN"
    assert weather.current.temperature_c == 7.7
    assert weather.current.apparent_temperature_c == 5.7
    assert weather.current.condition == "晴"
    assert weather.current.humidity_pct == 67.0
    assert weather.current.wind_speed_kmh == 0.9
    assert weather.today_high_c == 18.0
    assert weather.today_low_c == 7.0
    assert weather.precipitation_probability_pct == 0.0
    assert len(weather.daily) == 3

    legacy = normalize_weather_result({"location": "杭州 · CN", "current": {"temperature_2m": 12}})
    assert legacy.city == "杭州"
    assert legacy.country_code == "CN"
    assert legacy.current.apparent_temperature_c is None
    assert legacy.current.humidity_pct is None


def test_external_result_exposes_clean_city_and_weather_data_without_coordinates():
    widget = external_result("get_weather", _sample_result(), session_id="sess-1")
    snap = widget["snapshot"]
    assert widget["widget"] == "card.service"
    assert snap["kind"] == "weather"
    assert snap["location"] == "杭州"
    assert snap["country_code"] == "CN"
    assert "latitude" not in snap
    assert "longitude" not in snap
    assert snap["weather_data"]["city"] == "杭州"
    assert snap["weather_data"]["current"]["temperature_c"] == 7.7
    assert len(snap["weather_data"]["daily"]) == 3


def test_channel_fallbacks_render_plain_text_and_safe_svg():
    weather = normalize_weather_result(_sample_result())
    text = format_weather_text(weather)
    assert "杭州 7.7° 晴" in text
    assert "体感 5.7°" in text
    assert "湿度 67%" in text
    assert "Open-Meteo · 23:43 更新" in text

    svg = render_weather_fallback_svg(weather)
    assert svg.startswith("<svg ")
    assert "杭州" in svg
    assert "7.7°" in svg
    assert "23:43 更新" in svg
    assert "降雨概率 0%" in svg


def test_get_weather_marks_native_card_rendered_for_model(monkeypatch):
    from app.providers import realtime_information as info
    from app.services import location
    from app.services.agent_runtime import AgentToolRuntime

    runtime = AgentToolRuntime.__new__(AgentToolRuntime)
    runtime.extensions = None
    runtime.settings = None
    runtime.can_manage_providers = False

    resolver = location.LocationResolver(
        location.LocationRequest(client_id="web"),
        location.LocationPreferences(manual=location.CitySelection(city="杭州", country_code="CN")),
        None,
    )

    def fake_json(url, params):
        if "geocoding" in url:
            return {"results": [{"name": "杭州", "latitude": 30.27, "longitude": 120.15, "country_code": "CN"}]}
        return {
            "timezone": "UTC",
            "current": {
                "time": datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
                "temperature_2m": 7.7,
                "weather_code": 0,
            },
            "daily": {
                "time": ["2026-11-28"],
                "weather_code": [0],
                "temperature_2m_max": [18],
                "temperature_2m_min": [7],
                "precipitation_probability_max": [0],
            },
        }

    monkeypatch.setattr(info, "_json", fake_json)
    info._geocode.cache_clear()
    try:
        content, meta, _ = runtime.execute(
            {"id": "call-w1", "function": {"name": "get_weather", "arguments": "{}"}},
            allowed_domains=[],
            chat_session_id="sess-1",
            assistant_message_id="msg-1",
            assistant_version_id="ver-1",
            location_resolver=resolver,
        )
        parsed = json.loads(content)
        data = parsed.get("data", parsed)
        assert data["native_card_rendered"] is True
        assert "ui_hint" in data
        assert meta["native_widget"]["snapshot"]["location"] == "杭州"
    finally:
        info._geocode.cache_clear()
