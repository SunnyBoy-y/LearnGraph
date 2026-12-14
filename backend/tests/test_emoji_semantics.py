from app.services.emoji_semantics import append_emoji_semantics, extract_emoji_semantics


def test_plain_text_has_no_injection():
    assert extract_emoji_semantics("请帮我总结一下导数的几何意义") == ""
    assert append_emoji_semantics("hello world") == "hello world"


def test_emoji_semantics_injected_only_for_present_emojis():
    hint = extract_emoji_semantics("我有点🫠，不过还是👍")
    assert "🫠=融化" in hint
    assert "👍=拇指向上" in hint
    assert "😀" not in hint
    assert len(hint) < 120


def test_emoji_semantics_bounded_to_prevent_prompt_bloat():
    # Repeat and stack many distinct emojis to verify truncation bounds.
    many = "😀😃😄😁😆😅🤣😂🙂🙃🫠😉😊😇🥰😍🤩😘😗☺️😚😙🥲😋😛😜🤪😝🤑🤗🤭🫢🫣🤫🤔🫡"
    hint = extract_emoji_semantics(many)
    assert hint.startswith("\n[本条消息小表情含义] ")
    assert len(hint) <= 320
    assert hint.count("=") <= 20
