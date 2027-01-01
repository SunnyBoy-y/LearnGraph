import json

import httpx
import pytest

from app.providers.model_options import ModelCallOptions
from app.providers.ports.model import ProviderChatMessage as Message
from app.providers.remote.anthropic import AnthropicMessagesProvider, discover_anthropic_models
from app.providers.remote.copilot import GitHubCopilotResponsesProvider, discover_copilot_catalog
from app.providers.remote.deepseek import DeepSeekChatProvider
from app.providers.remote.ollama import OllamaChatProvider, normalize_ollama_tool_definitions
from app.providers.remote.ollama_cloud import OllamaCloudChatProvider
from app.providers.remote.openai import (
    OpenAICompatibleChatProvider as Chat,
    OpenAIResponsesProvider as Responses,
    ProviderHTTPError,
    ProviderResponseError,
    ProviderTransportError,
    discover_remote_models,
)


def sse(*events):
    return "".join(f"data: {json.dumps(event)}\n\n" for event in events)


def provider(cls, body, *, seen=None, **kwargs):
    def send(request):
        if seen is not None:
            seen.append(json.loads(request.content))
        if body == "disconnect":
            raise httpx.ReadError("fixture", request=request)
        if isinstance(body, dict):
            return httpx.Response(200, json=body)
        return httpx.Response(200, text=body)

    return cls(provider_id="probe", model_id="fixture", api_key="mock",
               base_url=kwargs.pop("base_url", "https://relay.invalid/v1"),
               transport=httpx.MockTransport(send), **kwargs)


def call(identifier, name, args, **extra):
    return {"id": identifier, "type": "function", "function": {"name": name, "arguments": args}, **extra}


def chunk(item, finish=None):
    return {"choices": [{"delta": {"tool_calls": [item]}, "finish_reason": finish}]}


def final(*output, **fields):
    return {"type": "response.completed", "response": {"status": "completed", "output": list(output), **fields}}


def user():
    return [Message("user", "question")]


@pytest.mark.parametrize("cls", [Chat, DeepSeekChatProvider, OllamaChatProvider])
def test_chat_call_identity_and_incremental_delivery(cls):
    for index in ({}, {"index": 0}):
        stream = sse(chunk(call("a", "read", "{}", **index)),
                     chunk(call("b", "write", "{}", **index), "tool_calls"))
        with pytest.raises(ProviderResponseError):
            list(provider(cls, stream).stream_chat(user()))
    repeated = sse(chunk(call("a", "read", "{", index=0)),
                   chunk(call("a", "read", "}", index=0), "tool_calls"))
    assert list(provider(cls, repeated).stream_chat(user()))[-2].tool_calls == [call("a", "read", "{}")]
    multiline = 'data: {"choices":\r\ndata: [{"finish_reason":"stop","delta":{"content":"ok"}}]}\r\n\r\n'
    assert "".join(provider(cls, multiline).stream_answer("question")) == "ok"
    for finish in (None, "null"):
        truncated = sse({"choices": [{"finish_reason": finish, "delta": {"content": "partial"}}]})
        with pytest.raises(ProviderTransportError):
            list(provider(cls, truncated).stream_answer("question"))


@pytest.mark.parametrize("cls", [Chat, Responses, AnthropicMessagesProvider, OllamaCloudChatProvider])
def test_disconnected_transport_is_classified(cls):
    with pytest.raises(ProviderTransportError):
        list(provider(cls, "disconnect").stream_chat(user()))


def test_chat_extensions_private_replay_is_scoped_to_origin():
    proof = {"google": {"thought_signature": "opaque"}}
    stream = sse(chunk(call("a", "read", "{", index=0)),
                 chunk(call("a", "", "}", index=0, extra_content=proof), "tool_calls"))
    events = list(provider(Chat, stream).stream_chat(user()))
    assert all("opaque" not in str(e.tool_calls) for e in events)
    history = user() + [
        Message("assistant", tool_calls=events[-2].tool_calls, response_items=events[-1].response_items),
        Message("tool", "done", tool_call_id="a"),
    ]
    for url, expected in [("https://relay.invalid/v1", proof), ("https://other.invalid", None)]:
        bodies = []
        list(provider(Chat, "data: [DONE]\n\n", seen=bodies, base_url=url).stream_chat(history))
        assert bodies[0]["messages"][1]["tool_calls"][0].get("extra_content") == expected


def test_claude_private_blocks_usage_and_stop_reason():
    stream = sse(
        {"type": "content_block_start", "index": 0, "content_block": {"type": "redacted_thinking", "data": "opaque"}},
        {"type": "content_block_start", "index": 1, "content_block": {"type": "thinking", "thinking": ""}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "thinking_delta", "thinking": "note"}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "signature_delta", "signature": "sig"}},
        {"type": "content_block_start", "index": 2, "content_block": {"type": "tool_use", "id": "a", "name": "f", "input": {}}},
        {"type": "content_block_delta", "index": 2, "delta": {"type": "input_json_delta", "partial_json": '{"x":2}'}},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use"}},
        {"type": "message_stop"},
    )
    events = list(provider(AnthropicMessagesProvider, stream).stream_chat(user()))
    assert events[-1].finish_reason == "tool_use"
    history = user() + [
        Message("assistant", tool_calls=events[-2].tool_calls, response_items=events[-1].response_items),
        Message("tool", "done", tool_call_id="a"),
    ]
    for revision in [None, "rotated"]:
        bodies = []
        p = provider(AnthropicMessagesProvider, sse({"type": "message_stop"}), seen=bodies,
                     capabilities={"connection_revision": revision})
        list(p.stream_chat(history))
        blocks = bodies[0]["messages"][1]["content"]
        if revision:
            assert len(blocks) == 1
        else:
            assert blocks[0] == {"type": "redacted_thinking", "data": "opaque"}
            assert blocks[1] == {"type": "thinking", "thinking": "note", "signature": "sig"}
        assert blocks[-1]["input"] == {"x": 2}
    p = provider(AnthropicMessagesProvider, {"content": [{"type": "text", "text": "{}"}],
                                              "usage": {"input_tokens": 5, "output_tokens": 3}})
    p.last_usage = {"cached_input_tokens": 8}
    with pytest.raises(ProviderResponseError):
        p.generate_json("x", "fixture", {"type": "object", "required": ["x"]})
    assert p.last_usage["input_tokens"] == 5 and "cached_input_tokens" not in p.last_usage


def test_discovery_pages_and_model_id_normalization():
    paths = []

    def serve(request):
        paths.append(request.url.path)
        more = "after_id" not in request.url.params
        return httpx.Response(200, json={"data": [{"id": " x "}, {"id": "x" if more else "y"}],
                                         "has_more": more, "last_id": "x"})

    args = dict(api_key="fake", transport=httpx.MockTransport(serve))
    assert discover_remote_models(base_url="https://api.openai.com", **args) == ["x"]
    assert provider(Chat, "", base_url="https://api.openai.com").base_url == "https://api.openai.com/v1"
    assert discover_anthropic_models(base_url="https://api.anthropic.com", **args) == ["x", "y"]
    assert paths == ["/v1/models"] * 3


def test_copilot_uses_account_endpoints_and_short_lived_token():
    def send(request):
        if request.url.host == "api.github.com":
            assert request.headers["Authorization"] == "token fixture"
            return httpx.Response(200, json={"token": "short"})
        assert request.url.host == "api.githubcopilot.com"
        assert request.headers["Authorization"] == "Bearer short"
        if request.url.path == "/models":
            return httpx.Response(200, json={"data": [
                {"id": " legacy ", "model_picker_enabled": True},
                {"id": "both", "model_picker_enabled": True, "supported_endpoints": ["/responses", "/chat/completions"]},
                {"id": "only", "model_picker_enabled": True, "supported_endpoints": ["/responses"]},
                {"id": "versioned", "model_picker_enabled": True, "supported_endpoints": ["https://api.githubcopilot.com/v1/responses"]},
                {"id": "none", "model_picker_enabled": True, "supported_endpoints": ["/messages"]},
                {"id": "denied", "model_picker_enabled": False, "supported_endpoints": ["/responses"]},
                {"id": "unknown"},
            ]})
        assert request.url.path == "/responses"
        assert json.loads(request.content)["model"] == "only"
        return httpx.Response(200, text=sse(final()))

    transport = httpx.MockTransport(send)
    assert discover_copilot_catalog(github_token="fixture", transport=transport) == {
        "legacy": "chat", "both": "chat", "only": "responses", "versioned": "responses",
    }
    adapter = GitHubCopilotResponsesProvider(provider_id="p", api_key="fixture", model_id="only",
                                              transport=transport, base_url="https://wrong.invalid")
    assert list(adapter.stream_chat(user()))[-1].type == "completed"


def test_copilot_rate_limit_is_terminal():
    requests = []
    def send(request):
        requests.append(request.url)
        return httpx.Response(429)
    adapter = GitHubCopilotResponsesProvider(provider_id="p", api_key="fixture", model_id="only",
                                              transport=httpx.MockTransport(send))
    with pytest.raises(ProviderHTTPError) as error:
        list(adapter.stream_chat(user()))
    assert error.value.status_code == 429 and len(requests) == 1


def test_responses_projection_and_final_citation():
    message = {"type": "message", "role": "assistant",
               "content": [{"type": "output_text", "text": "answer", "annotations": [
                   {"type": "url_citation", "url": "https://example.org/", "start_index": 0, "end_index": 6}]}]}
    p = provider(Responses, sse({"type": "response.output_text.delta", "phase": "commentary", "delta": "progress"},
                                final(message)))
    assert "".join(p.stream_answer("x")) == "answer"
    assert p.last_sources[0]["end_indexes"] == [6]
    item = {"type": "function_call", "call_id": "a", "id": "f", "arguments": "{}", "name": "f"}
    other = dict(item, call_id="b", id="g", name="g")
    p = provider(Responses, sse({"type": "response.output_item.done", "item": other}, final(item)))
    with pytest.raises(ProviderResponseError):
        list(p.stream_chat(user()))


def test_ollama_native_media_tool_history_and_terminal_usage():
    bodies = []
    p = provider(OllamaCloudChatProvider, json.dumps({"done": True, "message": {"content": "tail"},
                    "prompt_eval_count": 11, "eval_count": 7}), seen=bodies, supports_image_input=True)
    image = {"type": "input_image", "image_url": "data:" + "image/png;base64,QUJD"}
    messages = [Message("user", "hi", content_parts=[image]),
                Message("assistant", tool_calls=[call("a", "read", '{"x":1}')]), Message("tool", "result", tool_call_id="a")]
    assert p.supports_structured_chat
    assert list(p.stream_chat(messages))[0].content == "tail"
    assert p.last_usage == {"input_tokens": 11, "output_tokens": 7}
    first, second, third = bodies[0]["messages"]
    assert first["content"] == "hi" and first["images"] == ["QUJD"]
    assert second["tool_calls"][0]["function"]["arguments"] == {"x": 1}
    assert third["tool_name"] == "read"


def test_schema_compatibility_is_selected_by_endpoint():
    schema = {"type": "object", "properties": {"maxLength": {"type": "string", "maxLength": 5},
              "x": {"anyOf": [{"type": "integer"}, {"type": "string"}]}}}
    tools = [{"type": "function", "function": {"name": "f", "parameters": schema}}]
    props = normalize_ollama_tool_definitions(tools)[0]["function"]["parameters"]["properties"]
    assert props["maxLength"] == {"type": "string"}
    for root, expected in [("https://api.openai.com", True), ("https://relay.invalid", False)]:
        bodies = []
        list(provider(Responses, sse(final()), seen=bodies, base_url=root).stream_chat(user(), tools=tools))
        assert ("anyOf" in bodies[0]["tools"][0]["parameters"]["properties"]["x"]) is expected


def test_x_search_is_explicit_and_never_a_local_call():
    opts = ModelCallOptions(thinking_mode="off", actual_reasoning_effort=None,
                            reasoning_parameter="reasoning.effort", search_route="model_native",
                            native_web_search=True, provider_options={})
    bodies = []
    output = {"type": "custom_tool_call", "name": "x_keyword_search", "id": "search"}
    usage = {"server_side_tool_usage_details": {"x_posts_fetched": 5, "x_users_fetched": 2}}
    p = provider(Responses, sse(final(output, usage=usage)), base_url="https://api.x.ai/v1",
                 call_options=opts, seen=bodies)
    events = list(p.stream_chat(user()))
    assert {"type": "x_search"} in bodies[0]["tools"]
    assert [e.type for e in events] == ["web_activity", "completed"]
    assert p.last_usage["x_posts_fetched"] == 5
    partial = provider(Responses, sse({"type": "response.incomplete", "response": {"usage": usage}}),
                       base_url="https://api.grok.com/v1", call_options=opts, seen=bodies,
                       supports_image_input=True, capabilities={"supports_video_input": True})
    with pytest.raises(ProviderHTTPError):
        list(partial.stream_chat(user()))
    assert partial.last_usage["x_users_fetched"] == 2
    assert {"type": "x_search", "enable_image_understanding": True,
            "enable_video_understanding": True} in bodies[-1]["tools"]
    offline = provider(Responses, sse(final()), base_url="https://api.x.ai/v1", seen=bodies)
    list(offline.stream_chat(user()))
    assert "tools" not in bodies[-1]
    with pytest.raises(ProviderResponseError):
        list(provider(Responses, "", call_options=opts).stream_chat(user(), tools=[{"type": "x_search"}]))
    assert Chat._usage_from_chat_chunk({"cost": "0.31", "currency": "USD"}) == {
        "cost_amount": "0.31", "cost_currency": "USD",
    }


def test_native_audio_and_hosted_video_lifecycle():
    paths = []
    bodies = []

    def serve(request):
        paths.append((request.method, request.url.path))
        if request.url.path.endswith("/files"):
            return httpx.Response(200, json={"id": "file-42"})
        if request.method == "DELETE":
            return httpx.Response(204)
        bodies.append(json.loads(request.content))
        return httpx.Response(200, text=sse(final()))

    audio = {"type": "input_audio", "input_audio": {"format": "mp3", "data": "QUJD"}}
    video = {"type": "input_video", "video_url": "data:video/mp4;base64,QUJD", "fps": 2}
    p = Responses(provider_id="p", api_key="fixture", base_url="https://api.openai.com",
                  model_id="gpt-6.3-astra", transport=httpx.MockTransport(serve),
                  capabilities={"supports_audio_input": True, "supports_video_input": True})
    list(p.stream_chat([Message("user", content_parts=[audio, video])]))
    assert paths == [("POST", "/v1/files"), ("POST", "/v1/responses"), ("DELETE", "/v1/files/file-42")]
    assert bodies[0]["input"][0]["content"] == [
        {"type": "input_audio", "audio_url": "data:audio/mpeg;base64,QUJD"},
        {"type": "input_video_reference", "execution": "server", "file_id": "file-42"},
    ]
    assert bodies[0]["tools"] == [{"type": "video_read", "execution": "server"}]
    list(provider(Chat, "data: [DONE]\n\n", seen=bodies, capabilities={"supports_audio_input": True})
         .stream_chat([Message("user", content_parts=[audio])]))
    assert bodies[-1]["messages"][0]["content"] == [audio]
    with pytest.raises(ProviderResponseError):
        list(provider(Responses, sse(final()), capabilities={"supports_video_input": True})
             .stream_chat([Message("user", content_parts=[video])]))
    before = len(bodies)
    with pytest.raises(ProviderResponseError, match='native video'):
        list(provider(Responses, sse(final()), base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
                      capabilities={"supports_video_input": True}, seen=bodies)
             .stream_chat([Message("user", content_parts=[video])]))
    assert len(bodies) == before


def test_chat_legacy_image_url_is_replayed_without_mutation():
    part = {"type": "image_url", "image_url": {"url": "https://example.org/fixture.png", "detail": "low"}}
    message = Message("user", content_parts=[part])
    assert message.as_payload()["content"] == [part]
    assert Responses._response_input_from_messages([message])[0]["content"] == [
        {"type": "input_image", "image_url": "https://example.org/fixture.png", "detail": "low"}
    ]
    assert part["image_url"]["url"] == "https://example.org/fixture.png"


def test_responses_cache_negotiation_shared_across_instances_and_bounded(monkeypatch):
    from app.providers.remote import openai

    monkeypatch.setattr(Responses, "_cache_rejections", {})
    now = [20.0]
    monkeypatch.setattr(openai, "monotonic", lambda: now[0])
    requests = []

    def serve(request):
        has_key = "prompt_cache_key" in json.loads(request.content)
        requests.append(has_key)
        if has_key:
            return httpx.Response(422, text="unknown field prompt_cache_key")
        return httpx.Response(200, text=sse(final()))

    def send(**capabilities):
        p = Responses(provider_id="fixture", model_id="private-alias", base_url="https://relay.invalid/v1",
                      api_key="fixture", capabilities=capabilities, transport=httpx.MockTransport(serve))
        p.bind_prompt_cache_scope("w", "a", "s")
        list(p.stream_chat(user()))

    send()
    send()
    assert requests == [True, False, False]
    send(connection_revision="next")
    assert requests[-2:] == [True, False]
    now[0] += 901
    send()
    assert requests[-2:] == [True, False]
    send(prompt_cache_key=False, connection_revision="third")
    assert requests == [True, False, False, True, False, True, False, False]
