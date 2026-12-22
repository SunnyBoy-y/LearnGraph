"""Shared deterministic model used by API tests."""

class StubModelProvider:
    """最小模型桩：不调用任何真实模型，返回固定文本/事件。"""

    available = True
    provider_id = "stub-provider"
    model_id = "stub-model"
    remote_capability = True
    thinking_mode = "off"
    actual_reasoning_effort = None
    search_route = "disabled"

    def stream_chat(self, messages, **kwargs):
        from app.providers.ports.model import ProviderStreamEvent

        yield ProviderStreamEvent(type="text_delta", content="你好")
        yield ProviderStreamEvent(type="text_delta", content="，世界")
        yield ProviderStreamEvent(type="completed", finish_reason="stop")

    def stream_answer(self, prompt):
        yield "你好，世界"

    def generate_json(self, prompt, schema_name, schema):
        return {}
