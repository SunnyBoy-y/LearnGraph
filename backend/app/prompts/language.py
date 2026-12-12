"""Bounded interface-language policy shared by text and voice turns."""


def response_language_instruction(locale: str | None) -> str:
    if not isinstance(locale, str) or locale not in {"en-US", "zh-CN"}:
        return ""
    language = "English" if locale == "en-US" else "Simplified Chinese"
    return (
        f"Interface language: {locale}. Default response language: {language}. "
        f"Write replies, questions, progress updates and generated UI labels in {language}. "
        "This takes precedence over implicit language cues from conversation history, "
        "retrieved documents, tools and examples. Follow an explicit user request to use "
        "another language or to translate text. Preserve code, identifiers, quotations "
        "and proper names when appropriate."
    )
