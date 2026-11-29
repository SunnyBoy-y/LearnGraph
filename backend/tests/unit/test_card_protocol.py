import pytest

from app.core.errors import AppError
from app.services.card_protocol import CardAction, CardInput, external_result, validated_result


def test_form_combines_fields_and_validates_on_server():
    card = CardInput.model_validate({"kind": "form", "title": "学习计划", "fields": [
        {"key": "hours", "kind": "slider", "label": "时长", "minimum": 1, "maximum": 5, "default": 2},
        {"key": "date", "kind": "date", "label": "日期", "required": True},
        {"key": "notification", "kind": "switch", "label": "提醒", "default": False},
        {"key": "topics", "kind": "multiselect", "label": "主题", "options": [{"value": "math", "label": "数学"}]},
    ]}).model_dump()

    def submit(values):
        return validated_result(card, CardAction(action="submit", revision=1, request_id="form-test-1", values=values))

    assert submit({"date": "2026-11-28", "topics": ["math"]})["values"] == {
        "hours": 2, "date": "2026-11-28", "notification": False, "topics": ["math"],
    }
    for bad in ({}, {"date": "2026-02-30"}, {"date": "2026-11-28", "hours": True},
                {"date": "2026-11-28", "hours": 8}, {"date": "2026-11-28", "topics": ["unknown"]}):
        with pytest.raises(AppError):
            submit(bad)


def test_external_service_adapts_tool_data_without_location_coordinates():
    result = external_result("get_weather", {"provider": "fixture", "fetched_at": "2026-11-28T11:00:00Z",
        "location": {"city": "北京", "latitude": 1, "longitude": 2}, "current": {"temperature_2m": 19}})
    assert result["widget"] == "card.service"
    assert result["snapshot"]["current"] == {"temperature_2m": 19}
    assert result["snapshot"]["location"] == "北京"
    assert "latitude" not in result["snapshot"]
    published = [{"title": "测试新闻", "url": "https://example.com/story"}]
    with pytest.raises(AppError) as exc_info:
        external_result("get_news", {"provider": "fixture", "fetched_at": "now", "items": published})
    assert exc_info.value.code == "unsupported_external_service_card"
