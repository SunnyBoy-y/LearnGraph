import json
from types import SimpleNamespace

import httpx
import pytest

from app.providers.ports.model import ProviderChatMessage
from app.providers.model_catalog import unified_model_defaults
from app.providers.remote.codex import (
    CODEX_CLIENT_VERSION,
    CodexAuthExpired,
    CodexCredentials,
    CodexDiscoveryTimeout,
    discover_codex_models,
)
from app.providers.remote.media_input import video_transport, video_turn
from app.providers.remote.openai import OpenAIResponsesProvider, ProviderHTTPError
from app.services.context_compaction import estimate_provider_messages_tokens
from app.services.context_budget import ContextBudgetManager
from app.services.chat import ChatService
from app.core.errors import AppError


def test_account_directory_only_lists_visible_models():
    def send(request):
        assert request.url.path == "/backend-api/codex/models"
        assert request.url.params["client_version"] == CODEX_CLIENT_VERSION
        assert request.headers["Version"] == CODEX_CLIENT_VERSION
        assert request.headers["originator"] == "codex_cli_rs"
        assert request.headers["User-Agent"].startswith(f"codex_cli_rs/{CODEX_CLIENT_VERSION} ")
        assert request.headers["ChatGPT-Account-ID"] == "fixture"
        return httpx.Response(200, json={"models": [
            {"slug": "new", "visibility": "list"}, {"slug": "hidden", "visibility": "hide"},
            {"slug": "new"}, {"slug": "disabled", "enabled": False},
        ]})
    credentials = CodexCredentials("test", "test", account_id="fixture")
    assert discover_codex_models(credentials, transport=httpx.MockTransport(send)) == ["new"]


def test_codex_models_discovery_supports_sub2api_fields_and_filters():
    def send(request):
        assert request.url.params["client_version"] == "0.180.0"
        assert request.headers["Version"] == "0.180.0"
        return httpx.Response(200, json={"data": [
            {"id": "models/gpt-6.3-astra"},
            {"model": "gpt-6.2-sol"},
            {"slug": "codex-auto-review"},
            {"slug": "gpt-6-*"},
            {"name": "gpt-5.6-sol"},
        ]})
    credentials = CodexCredentials("test", "test", account_id="fixture")
    assert discover_codex_models(
        credentials, client_version="0.180.0", transport=httpx.MockTransport(send)
    ) == ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-5.6-sol"]


def test_codex_models_discovery_raises_expired_on_401():
    credentials = CodexCredentials("test", "test", account_id="fixture")
    with pytest.raises(CodexAuthExpired):
        discover_codex_models(
            credentials,
            transport=httpx.MockTransport(lambda _req: httpx.Response(401, json={"error": "unauthorized"})),
        )


@pytest.mark.parametrize("timeout_type", [httpx.ConnectTimeout, httpx.ReadTimeout])
def test_codex_directory_preserves_timeout_classification(timeout_type):
    def send(request):
        raise timeout_type("timed out", request=request)
    with pytest.raises(CodexDiscoveryTimeout, match="超时"):
        discover_codex_models(
            CodexCredentials("test", "test", account_id="fixture"),
            transport=httpx.MockTransport(send),
        )


def test_codex_model_catalog_includes_gpt62_defaults():
    sol = unified_model_defaults("gpt-6.2-sol", provider_type="codex_chatgpt")
    astra = unified_model_defaults("gpt-6.2-astra", provider_type="codex_chatgpt")
    assert sol["context_window_tokens"] == 500_000
    assert sol["supports_audio_input"] is True
    assert sol["hosted_web_search"] is True
    assert astra["context_window_tokens"] == 272_000
    assert astra["supports_image_input"] is True


@pytest.mark.parametrize("fail", [True, False])
def test_hosted_media_upload_is_scoped_to_the_stream(fail):
    calls = []
    def send(request):
        calls.append((request.method, request.url.path))
        if request.url.path == "/v1/files":
            assert b"ABC" in request.content and b"user_data" in request.content
            return httpx.Response(200, json={"id": "file-sample"})
        if request.method == "DELETE":
            return httpx.Response(200, json={})
        body = json.loads(request.content)
        assert {"type": "video_read", "execution": "server"} in body["tools"]
        assert body["input"][-1]["content"][-2:] == [
            {"type": "input_video_reference", "execution": "server", "file_id": "file-sample"},
            {"type": "input_audio", "audio_url": "data:audio/mpeg;base64,QUJD"},
        ]
        if fail:
            return httpx.Response(400, text="invalid request")
        return httpx.Response(200, text='data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n')

    provider = OpenAIResponsesProvider(
        provider_id="local-test", provider_type="openai_responses", model_id="gpt-6.3-astra",
        base_url="https://api.openai.com/v1", api_key="fixture", transport=httpx.MockTransport(send),
        capabilities={"supports_video_input": True, "supports_audio_input": True},
    )
    message = ProviderChatMessage(role="user", content="analyse", content_parts=[
        {"type": "input_video", "video_url": "data:video/mp4;base64,QUJD"},
        {"type": "input_audio", "input_audio": {"format": "mp3", "data": "QUJD"}},
    ])
    if fail:
        with pytest.raises(ProviderHTTPError):
            list(provider.stream_chat([message]))
    else:
        assert list(provider.stream_chat([message]))[-1].type == "completed"
    assert calls == [("POST", "/v1/files"), ("POST", "/v1/responses"), ("DELETE", "/v1/files/file-sample")]
    assert message.content_parts[0]["type"] == "input_video"
    assert 3072 < estimate_provider_messages_tokens([message]) < 3500


def test_unavailable_video_route_fails_before_text_only_request():
    service = ChatService.__new__(ChatService)
    service.model_provider = SimpleNamespace(provider_type="openai_responses", provider_id="x",
                                             base_url="https://relay.invalid/v1", supports_video_input=True)
    service.vision_provider = None
    with pytest.raises(AppError) as exc:
        service._require_video_input_path([object()])
    assert exc.value.code == "model_video_input_unsupported"
    service.vision_provider = SimpleNamespace(provider_type="qwen", supports_video_input=True, available=True,
                                              remote_capability=True, base_url="https://dashscope.aliyuncs.com")
    assert service._require_video_input_path([object()]) == "external_vision"
    service.model_provider.base_url = "https://dashscope.aliyuncs.com/api/v2/apps/protocols/compatible-mode/v1"
    assert video_transport(service.model_provider) is None
    assert service._require_video_input_path([object()]) == 'external_vision'
    service.vision_provider = None
    service.model_provider.supports_structured_chat = service.model_provider.supports_image_input = True
    assert service._require_video_input_path([object()]) == 'frames'
    service.model_provider.provider_type = 'dashscope_native'
    assert video_transport(service.model_provider) == 'direct'
    assert service._require_video_input_path([object()]) == 'native'


def test_tool_rounds_share_one_upload_and_cleanup_on_cancel():
    calls = []
    def send(request):
        calls.append((request.method, request.url.path))
        if request.url.path == "/v1/files":
            return httpx.Response(200, json={"id": "file-shared"})
        if request.method == "DELETE":
            return httpx.Response(204)
        assert "file-shared" in request.content.decode()
        return httpx.Response(200, text='data: {"type":"response.completed","response":{"output":[]}}\n\n')

    provider = OpenAIResponsesProvider(
        provider_id="fixture", model_id="video", base_url="https://api.openai.com",
        api_key="test", transport=httpx.MockTransport(send), capabilities={"supports_video_input": True},
    )
    messages = [ProviderChatMessage("user", "video", content_parts=[
        {"type": "input_video", "video_url": "data:video/mp4;base64,QUJD"},
    ])]
    with pytest.raises(GeneratorExit), video_turn(provider):
        for _ in range(2):
            list(provider.stream_chat(messages))
        raise GeneratorExit
    assert calls == [("POST", "/v1/files"), ("POST", "/v1/responses"),
                     ("POST", "/v1/responses"), ("DELETE", "/v1/files/file-shared")]
    assert provider._turn_video_files is None


def test_effective_output_fits_remaining_window_without_starving_input():
    manager = ContextBudgetManager()
    snapshot = manager.evaluate([], context_window_tokens=128000, max_output_tokens=96000, task_state_tokens=45000)
    assert snapshot.allow_send
    assert snapshot.output_reserve_tokens == 83000
    assert manager.clamp_tool_budget(3000, default_cap=3000, snapshot=snapshot) == 3000


@pytest.mark.parametrize("agent_mode", [False, True])
def test_chat_attaches_native_audio_without_transcription(monkeypatch, agent_mode):
    service = ChatService.__new__(ChatService)
    service.db = None
    service.workspace_id = "local"
    service._active_agent_mode_enabled = agent_mode
    service.model_provider = SimpleNamespace(
        provider_type="openai_compatible_chat", supports_structured_chat=True,
        capabilities={"supports_audio_input": True},
    )
    attachment = SimpleNamespace(
        original_name="test.wav", mime_type="audio/wav", size_bytes=3,
        object_key="test", storage_status="stored",
    )
    storage = SimpleNamespace(read_bytes=lambda key, limit_bytes: b"ABC")
    monkeypatch.setattr("app.services.chat.object_storage_provider", lambda *args: storage)
    monkeypatch.setattr(service, "_asr_available", lambda: False)
    assert service._ensure_non_agent_attachments_ready([attachment]) == []
    messages = [ProviderChatMessage("user", "identify the sound")]
    prepared, trace = service._with_media_inputs(messages, [attachment])
    assert prepared[0].content_parts == [
        {"type": "input_audio", "input_audio": {"format": "wav", "data": "QUJD"}}
    ]
    assert trace["audio_input_mode"] == "native"
    assert not messages[0].content_parts
    service.model_provider.capabilities["supports_audio_input"] = False
    assert service._with_media_inputs(messages, [attachment]) == (messages, {})


def test_mixed_inline_media_respects_shared_request_limit(monkeypatch):
    service = ChatService.__new__(ChatService)
    service._active_agent_mode_enabled = False
    service.vision_provider = None
    service.model_provider = SimpleNamespace(
        provider_type="openai_responses", provider_id="fixture", base_url="https://api.openai.com/v1",
        supports_structured_chat=True, supports_image_input=True, supports_video_input=False,
        capabilities={"supports_audio_input": True, "supports_image_input": True}, image_input_mode="native",
    )
    image_file = SimpleNamespace(mime_type="image/jpeg", original_name="large.jpg")
    audio_file = SimpleNamespace(original_name="audio.wav", mime_type="audio/wav", size_bytes=1)
    message = ProviderChatMessage("user", "inspect")
    monkeypatch.setattr(service, "_image_input_parts", lambda _, *, max_encoded_bytes: [{
        "image_url": "data:image/jpeg;base64," + "A" * 25_000_000,
    }])
    monkeypatch.setattr(service, "_audio_input_parts", lambda _, *, max_encoded_bytes: [{
        "type": "input_audio", "input_audio": {"format": "wav", "data": "B" * 12_000_000},
    }])
    monkeypatch.setattr("app.services.chat.MULTIMODAL_TOTAL_INLINE_ENCODED_MAX_BYTES", 30_000_000)
    with pytest.raises(AppError) as error:
        service._with_media_inputs([message], [image_file, audio_file])
    assert error.value.code == "multimodal_payload_too_large"


def test_same_model_uses_supplier_record_without_requiring_prices(monkeypatch):
    from app.providers import models_dev
    from app.providers.model_catalog import unified_model_defaults
    from app.providers.qwen_catalog import qwen_model_defaults

    channels = {
        "openai": {"models": {"shared": {"limit": {"context": 50000}, "modalities": {"input": ["text", "audio"]}}}},
        "github-copilot": {"models": {"shared": {"limit": {"context": 16000}, "modalities": {"input": ["text"]}}}},
    }
    for source in (channels, dict(reversed(channels.items()))):
        data = models_dev.build_snapshot(source, origin="test", fetched_at="fixture")
        monkeypatch.setattr(models_dev, "get_snapshot", lambda: data)
        caps = unified_model_defaults("shared", provider_type="github_copilot")
        assert caps["context_window_tokens"] == 16000 and not caps["supports_audio_input"]
        assert models_dev.lookup_model("other/shared") is None
    assert not qwen_model_defaults("kimi-k2.5")["supports_video_input"]


def test_deepseek_100k_sends_all_tools_bills_wire_cap_and_isolates_summary():
    from unittest.mock import MagicMock
    from app.providers.model_options import ModelCallOptions
    from app.providers.remote.deepseek import DeepSeekChatProvider

    requests = []

    def send(request):
        requests.append(json.loads(request.read()))
        return httpx.Response(200, text=(
            'data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\n'
            'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":7}}\n\n'
            'data: [DONE]\n\n'
        ), headers={"content-type": "text/event-stream"})

    provider = DeepSeekChatProvider(
        provider_id="ds", model_id="deepseek-flash", base_url="https://api.deepseek.com", api_key="fixture",
        context_window_tokens=100000, max_output_tokens=75000, transport=httpx.MockTransport(send),
        capabilities={"chat_max_output_tokens": 100000, "agent_compaction_ratio": 0.90},
        call_options=ModelCallOptions("off", None, "reasoning_effort", "model_native", True, {}),
    )
    service = object.__new__(ChatService)
    service.model_provider, service.billing, service.db = provider, MagicMock(), MagicMock()
    service.agent_tool_runtime = None
    service._buffer_provider = lambda stream, cancelled: stream
    service._release_write_lock_before_wait = lambda: None
    tools = [{"type": "function", "function": {"name": f"tool_{i}", "description": "T" * 1360,
              "parameters": {"type": "object", "properties": {}}}} for i in range(93)]
    trace = {"agent_mode": True}
    messages = [ProviderChatMessage("system", "约" * 3600), ProviderChatMessage("user", "解释晚霞")]
    for feature in ("chat", "chat_retry"):
        service._final_model_quote(messages, tools, feature, provider_trace=trace)
        quote = service.billing.preflight_model_call.call_args.kwargs
        events = list(service._stream_agent_chat(messages, tools=tools, session_id="s", provider_trace=trace))
        wire = requests[-1]
        assert any(event.type == "completed" for event in events)
        assert len(wire["tools"]) == 93 and quote["estimated_input_tokens"] > 37000
        assert wire["max_tokens"] == quote["estimated_output_tokens"] == 100000 - quote["estimated_input_tokens"]
        assert provider.max_output_tokens == 75000
        messages.append(ProviderChatMessage("user", "附" * 6000))
    # The second input also includes the message's role and envelope.
    assert requests[1]["max_tokens"] < requests[0]["max_tokens"] - 6000
    main_usage = provider.last_usage
    assert service._summarize_prompt_with_model("standalone") == "answer"
    assert len(requests[-1]["messages"]) == 1 and "tools" not in requests[-1]
    assert requests[-1]["max_tokens"] == 4096
    assert provider.last_usage is main_usage and provider.call_options.native_web_search
    assert service.billing.preflight_model_call.call_args.kwargs["estimated_output_tokens"] == 4096
    provider.reset_transport()
