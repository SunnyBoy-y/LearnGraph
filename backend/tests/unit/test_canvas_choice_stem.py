import pytest

from app.services.canvas_cards import build_trusted_component_part


@pytest.mark.parametrize("component_type", ["single_choice", "multiple_choice", "option_group"])
def test_choice_stem_survives_a_separate_title(component_type):
    stem = "订单列表很少更新。程序需要频繁按唯一 ID 取出完整订单。哪种方案能减少查询开销？"
    context = "请按查询开销作答。"
    part = build_trusted_component_part(
        component_type=component_type,
        props={
            "title": "诊断 1 / 3：数据组织",
            "prompt": stem,
            "description": context,
            "options": [
                {"id": "list", "label": "逐次遍历列表"},
                {"id": "map", "label": "预建 ID 到订单的映射"},
            ],
            "correct_option_ids": ["map"],
        },
    )

    props = part["data"]["props"]
    assert props["title"] == "诊断 1 / 3：数据组织"
    assert props["description"] == f"{stem}\n{context}"
    assert props["correct_option_ids"] == ["map"]


@pytest.mark.parametrize("field", ["title", "prompt"])
def test_short_choice_question_is_shown_only_once(field):
    question = "你想通过哪种方式复习？"
    part = build_trusted_component_part(
        component_type="single_choice",
        props={
            field: question,
            "options": [{"id": "practice", "label": "做练习"}, {"id": "read", "label": "看例题"}],
        },
    )

    assert part["data"]["props"]["title"] == question
    assert "description" not in part["data"]["props"]
