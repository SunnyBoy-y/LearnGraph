from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.services.chat import ChatService


def test_bare_card_marker_is_removed_without_hiding_surrounding_answer():
    service = ChatService.__new__(ChatService)
    service._find_referenced_part = Mock()
    segments, markers = service._resolve_answer_markers(
        "已更新。\n\n[[artifact:card_inst_6f265bd7c31c]]\n\n这次改动的内容：", "version"
    )
    assert "".join(segments) == "已更新。\n\n\n\n这次改动的内容："
    assert markers == [{"kind": "drop"}]
    service._find_referenced_part.assert_not_called()


@pytest.mark.parametrize("kind", ["file_id", "bundle_id", "block_id", "component_id"])
def test_typed_marker_still_places_the_referenced_artifact(kind):
    service = ChatService.__new__(ChatService)
    part = SimpleNamespace(id="artifact-part")
    service._find_referenced_part = Mock(return_value=part)
    segments, markers = service._resolve_answer_markers(
        f"📘前文[[artifact:{kind}:demo|layout=side]]后文", "version"
    )
    assert segments == ["📘前文", "后文"]
    assert markers == [{"kind": "artifact", "part": part, "layout": "side", "end_utf16": len(f"前文[[artifact:{kind}:demo|layout=side]]") + 2}]
    service._find_referenced_part.assert_called_once_with(kind, "demo", "version")


def test_preserve_stream_order_sinks_unreferenced_interactive_component_after_text():
    from app.services.response_composer import ResponseComposer

    quiz = SimpleNamespace(
        id="cmp-part",
        part_type="component",
        ordinal=1,
        data={"component_type": "single_choice", "component_id": "cmp_1"},
    )
    text_record = SimpleNamespace(
        id="txt-part",
        part_type="text",
        ordinal=2,
        data={"kind": "final_answer"},
    )
    plan = ResponseComposer().plan_answer_sequence(
        all_parts=[quiz, text_record],
        text_record=text_record,
        markers=[],
        segments=["正文讲解"],
        is_implicitly_anchored=lambda _part: False,
        create_image_record=lambda data, ordinal: SimpleNamespace(id="img", part_type="image", ordinal=ordinal, data=data),
        create_segment_record=lambda seg, ordinal: SimpleNamespace(id="seg", part_type="text", ordinal=ordinal, content=seg, data={}),
        preserve_stream_order=True,
    )
    assert [p.id for p in plan.new_sequence] == ["txt-part", "cmp-part"]
    assert quiz.data["artifact_registry"]["placement"] == "sink"


def test_preserve_stream_order_keeps_referenced_component_inline_in_text():
    from app.services.response_composer import ResponseComposer

    quiz = SimpleNamespace(
        id="cmp-part",
        part_type="component",
        ordinal=1,
        data={"component_type": "single_choice", "component_id": "cmp_1"},
    )
    text_record = SimpleNamespace(
        id="txt-part",
        part_type="text",
        ordinal=2,
        data={"kind": "final_answer"},
    )
    plan = ResponseComposer().plan_answer_sequence(
        all_parts=[quiz, text_record],
        text_record=text_record,
        markers=[{"kind": "artifact", "part": quiz, "layout": "block", "end_utf16": 10}],
        segments=["前文", "后文"],
        is_implicitly_anchored=lambda _part: False,
        create_image_record=lambda data, ordinal: SimpleNamespace(id="img", part_type="image", ordinal=ordinal, data=data),
        create_segment_record=lambda seg, ordinal: SimpleNamespace(id="seg-after", part_type="text", ordinal=ordinal, content=seg, data={}),
        preserve_stream_order=True,
    )
    assert [p.id for p in plan.new_sequence] == ["txt-part", "cmp-part", "seg-after"]
    assert quiz.data["artifact_registry"]["placement"] == "referenced"
