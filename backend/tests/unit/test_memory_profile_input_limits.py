"""The report composer accepts the same message lengths as the main chat."""
import pytest
from pydantic import ValidationError

from app.domain.schemas.chat import MessageCreateRequest
from app.domain.schemas.management import MemoryProfileIntentRequest


def test_memory_profile_input_limit_matches_main_chat():
    chat_limit = MessageCreateRequest.model_json_schema()["properties"]["content"]["maxLength"]
    report_limit = MemoryProfileIntentRequest.model_json_schema()["properties"]["text"]["maxLength"]
    assert report_limit == chat_limit == 50_000


@pytest.mark.parametrize("length", [2001, 4001, 50_000])
def test_memory_profile_accepts_long_input_without_truncation(length):
    text = "学" * length
    assert MessageCreateRequest(content=text).content == text
    assert MemoryProfileIntentRequest(text=text).text == text


@pytest.mark.parametrize("text", ["", "学" * 50_001], ids=["empty", "over-limit"])
def test_memory_profile_rejects_same_out_of_range_lengths_as_main_chat(text):
    with pytest.raises(ValidationError):
        MessageCreateRequest(content=text)
    with pytest.raises(ValidationError):
        MemoryProfileIntentRequest(text=text)
