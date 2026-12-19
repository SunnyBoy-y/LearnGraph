"""Only emit progress supplied by the active model."""
import pytest

from app.providers.ports.model import ProviderChatMessage
from tests.unit.test_responses_web_citations import completion, delta, provider_for


@pytest.mark.parametrize("progress", ["", "  ", "我先核对来源。"])
def test_optional_progress_stays_out_of_answer(progress):
    events = []
    if progress:
        events.extend([
            {"type": "response.output_item.added", "output_index": 0,
             "item": {"type": "message", "phase": "commentary", "id": "plan"}},
            delta(progress[:1]),
            {"type": "response.output_text.delta", "item_id": "plan", "delta": progress[1:]},
        ])
    events.extend([delta("答案", output_index=1), completion()])
    provider = provider_for(events)
    stream = provider.stream_chat([ProviderChatMessage(role="user", content="核对来源")])
    visible = [(event.type, event.content) for event in stream if event.content]
    expected = [("commentary", progress)] if progress.strip() else []
    assert visible == [*expected, ("text_delta", "答案")]
