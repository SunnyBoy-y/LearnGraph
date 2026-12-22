from types import SimpleNamespace

import pytest

from app.services.chat_goal_origin import is_goal_continuation, message_role_label, message_turn_origin


@pytest.mark.parametrize("trace", [None, {}, [], {"turn_origin": "goal_continuation"}, {"turn_origin": {"kind": "goal_start"}}])
def test_ordinary_and_legacy_user_messages_keep_user_authorship(trace):
    message = SimpleNamespace(role="user", provider_trace=trace, content="[Runtime goal continuation]")
    assert not is_goal_continuation(message_turn_origin(message))
    assert message_role_label(message) == "user"


def test_text_only_prompt_keeps_runtime_provenance_in_history_and_current_turn():
    from app.services.chat import ChatService

    origin = {"kind": "goal_continuation", "goal_id": "goal", "round": 2}
    previous = SimpleNamespace(id="older", role="user", status="completed", content="Earlier automatic continuation", parts=[],
                               provider_trace={"turn_origin": origin})
    service = ChatService.__new__(ChatService)
    service.turn_origin = origin
    service.model_provider = SimpleNamespace(search_route="disabled")
    service.sessions = SimpleNamespace(require=lambda *args: SimpleNamespace())
    service.document_source_results = []
    service._session_timeline = lambda *args: [previous]
    service._latest_prefix_summary = lambda *args: None
    service._style_instructions = lambda **kwargs: "Static policy"
    service._activated_skill_policy = lambda *args, **kwargs: ""
    service._frontend_ui_guide_context = lambda *args: ""
    service._sticker_history_stub = lambda *args: ""
    service._input_token_budget = lambda: 100000
    service._estimate_tokens = len
    service._context_compaction_ratio = lambda *args: 0.8
    prompt, _ = service._build_model_prompt("session", "Continue the saved objective", prepared_context="", include_memory=False)
    assert "[runtime goal_continuation message_id=older]" in prompt
    assert "[Runtime goal continuation, not a new user message]" in prompt
