from types import SimpleNamespace

import pytest

from app.prompts.language import response_language_instruction
from app.voice.embedded_context import VoiceContextAdapter


@pytest.mark.parametrize("locale,language", [("en-US", "English"), ("zh-CN", "Simplified Chinese")])
def test_voice_context_uses_interface_language_without_rewriting_history(locale, language):
    snapshot = {"context_build_id": "real-build-id", "response_locale": locale,
                "history": [{"role": "assistant", "content": "已有的中文回答"}]}
    adapter = VoiceContextAdapter("voice", "spoken delivery policy",
                                  session_loader=lambda _: SimpleNamespace(context_snapshot=snapshot),
                                  turn_loader=lambda *_, **__: [])
    state = adapter.load()
    assert any(f"Default response language: {language}" in item["content"] for item in state.messages)
    assert any(item["content"] == "已有的中文回答" for item in state.messages)
    assert state.context_build_id == "real-build-id"
    assert state.version.endswith(locale)


@pytest.mark.parametrize("locale", [None, "system", "unsupported", {}, []])
def test_no_arbitrary_locale_content_is_promoted_to_policy(locale):
    assert response_language_instruction(locale) == ""
