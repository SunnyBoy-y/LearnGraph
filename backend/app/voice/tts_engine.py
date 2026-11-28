"""Connection-scoped choice of the full-duplex speech engine."""

from typing import Literal

from app.core.errors import AppError

VoiceTTSEngine = Literal["volcengine", "browser-native", "browser-kokoro"]


def parse_voice_tts_engine(value: object) -> VoiceTTSEngine:
    if value is None or value == "volcengine":
        return "volcengine"
    if value == "browser-native":
        return "browser-native"
    if value == "browser-kokoro":
        return "browser-kokoro"
    raise AppError(422, "invalid_voice_tts_engine", "Unsupported voice TTS engine")
