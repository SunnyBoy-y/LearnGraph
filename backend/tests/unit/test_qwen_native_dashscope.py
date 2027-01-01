"""Native generation and compatible Chat must never swap transports mid-session."""
from __future__ import annotations

from dataclasses import replace
import json
from typing import Any, Iterable
from uuid import uuid4

import httpx
import pytest

from app.providers.model_options import ModelCallOptions
from app.providers.qwen_catalog import qwen_model_defaults
from app.providers.ports.model import ProviderChatMessage
from app.providers.remote.dashscope import DashScopeNativeProvider
from app.providers.remote.openai import QwenChatProvider, ProviderHTTPError

DASHSCOPE_COMPAT_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1"
DASHSCOPE_MAAS_URL = "https://ws-123.cn-beijing.maas.aliyuncs.com/api/v1"
RELAY_URL = "https://relay.example.com/v1"


class FakeResponse:
    is_success = True
    headers = {"x-request-id": "req-native-1"}

    def __init__(self, lines: list[str]) -> None:
        self._lines = lines

    def iter_lines(self) -> Iterable[str]:
        return iter(self._lines)

    def read(self) -> bytes:
        return b""


class _StreamContext:
    def __init__(self, response: FakeResponse) -> None:
        self._response = response

    def __enter__(self) -> FakeResponse:
        return self._response

    def __exit__(self, *args: Any) -> bool:
        return False


class FakeClient:
    def __init__(self, lines: list[str]) -> None:
        self._lines = lines
        self.posted: list[tuple[str, dict[str, Any], dict[str, Any]]] = []

    def stream(
        self,
        method: str,
        url: str,
        json: dict[str, Any],
        headers: dict[str, Any] | None = None,
    ) -> _StreamContext:
        self.posted.append((url, json, headers or {}))
        return _StreamContext(FakeResponse(self._lines))

    def __enter__(self) -> "FakeClient":
        return self

    def __exit__(self, *args: Any) -> bool:
        return False


def _provider(
    base_url: str, *, native_web_search: bool = True, strategy: str = "turbo", adapter=DashScopeNativeProvider,
    model_id: str = "qwen-plus",
) -> QwenChatProvider:
    return adapter(
        provider_id="p1",
        model_id=model_id,
        base_url=base_url,
        api_key="k",
        call_options=ModelCallOptions(
            thinking_mode="off",
            actual_reasoning_effort=None,
            reasoning_parameter="enable_thinking",
            search_route="model_native" if native_web_search else "disabled",
            native_web_search=native_web_search,
            provider_options={"enable_thinking": False},
        ),
        capabilities={"chat_search_strategy": strategy},
    )


def _sse(chunks: list[dict[str, Any]]) -> list[str]:
    return [f"data: {json.dumps(chunk, ensure_ascii=False)}" for chunk in chunks]


def _user(text: str = "杭州明天天气") -> list[ProviderChatMessage]:
    return [ProviderChatMessage(role="user", content=text)]


def _native_chunks() -> list[dict[str, Any]]:
    return [
        {
            "output": {
                "choices": [
                    {
                        "finish_reason": None,
                        "message": {"role": "assistant", "content": "根据"},
                    }
                ],
                "search_info": {
                    "search_results": [
                        {
                            "index": 1,
                            "title": "来源A",
                            "url": "https://a.example.com/news",
                            "site_name": "站点A",
                        },
                        {
                            "index": 2,
                            "title": "来源B",
                            "url": "https://b.example.com/wx",
                            "site_name": "站点B",
                        },
                    ]
                },
            }
        },
        {
            "output": {
                "choices": [
                    {
                        "finish_reason": None,
                        "message": {
                            "role": "assistant",
                            "content": "最新天气见[ref_1]和[ref_2]。",
                        },
                    }
                ]
            }
        },
        {
            "output": {
                "choices": [
                    {"finish_reason": "stop", "message": {"role": "assistant", "content": ""}}
                ]
            },
        },
        {"usage": {"input_tokens": 120, "output_tokens": 60,
                   "prompt_tokens_details": {"cached_tokens": 30}}},
        {"usage": {}},
    ]


def test_native_channel_used_on_dashscope_compat_url(monkeypatch):
    provider = _provider(DASHSCOPE_COMPAT_URL)
    client = FakeClient(_sse(_native_chunks()))
    monkeypatch.setattr(provider, "_client", lambda: client)

    events = list(provider.stream_chat(_user()))
    url, body, headers = client.posted[0]

    assert url.endswith("/api/v1/services/aigc/text-generation/generation")
    assert headers.get("X-DashScope-SSE") == "enable"
    parameters = body["parameters"]
    assert parameters["enable_search"] is True
    assert parameters["search_options"] == {
        "search_strategy": "turbo",
        "enable_source": True,
        "enable_citation": True,
        "citation_format": "[ref_<number>]",
    }
    assert parameters["result_format"] == "message"
    assert parameters["incremental_output"] is True

    # 文本增量拼接完整
    text = "".join(e.content for e in events if e.type == "text_delta")
    assert text == "根据最新天气见[ref_1]和[ref_2]。"
    # search_info 进入 last_sources（含 url / title / index）
    assert [s["url"] for s in provider.last_sources] == [
        "https://a.example.com/news",
        "https://b.example.com/wx",
    ]
    assert [s["index"] for s in provider.last_sources] == [1, 2]
    # usage 解析
    assert provider.last_usage == {
        "input_tokens": 120,
        "output_tokens": 60,
        "cached_input_tokens": 30,
    }
    # 结束事件
    assert events[-1].type == "completed"
    assert events[-1].finish_reason == "stop"


def test_native_cache_diagnostics_compare_nested_messages_and_tools(monkeypatch):
    provider = _provider(DASHSCOPE_COMPAT_URL, native_web_search=False)
    provider.bind_prompt_cache_scope('workspace', 'user', str(uuid4()))
    client = FakeClient(_sse(_native_chunks()))
    monkeypatch.setattr(provider, '_client', lambda: client)
    history = [ProviderChatMessage('system', 'private policy'), *_user('private question')]
    list(provider.stream_chat(history))
    assert provider.last_prompt_cache_diagnostics == {'input_items': 2, 'compared': False}
    history.append(ProviderChatMessage('assistant', 'private answer'))
    tools = [{'type': 'function', 'function': {'name': 'read', 'parameters': {'type': 'object', 'properties': {}}}}]
    list(provider.stream_chat(history + _user(), tools=tools))
    report = provider.last_prompt_cache_diagnostics
    assert report['input_items'] == 4 and report['shared_input_items'] == 2
    assert report['changes'] == ['tools'] and 'private' not in json.dumps(report)
    assert provider.last_usage['cached_input_tokens'] == 30


def test_native_channel_used_on_maas_workspace_url(monkeypatch):
    provider = _provider(DASHSCOPE_MAAS_URL)
    client = FakeClient(_sse(_native_chunks()))
    monkeypatch.setattr(provider, "_client", lambda: client)
    list(provider.stream_chat(_user()))
    url, _, _ = client.posted[0]
    assert url == (
        "https://ws-123.cn-beijing.maas.aliyuncs.com"
        "/api/v1/services/aigc/text-generation/generation"
    )


def test_native_channel_skipped_for_relay(monkeypatch):
    with pytest.raises(ValueError, match='Model Studio'):
        _provider(RELAY_URL)
    provider = _provider(RELAY_URL, adapter=QwenChatProvider)
    # relay 走父类兼容路径：请求打到 /chat/completions
    client = FakeClient(_sse([]))
    monkeypatch.setattr(provider, "_client", lambda: client)
    with pytest.raises(ProviderHTTPError):
        list(provider.stream_chat(_user()))
    assert client.posted and client.posted[0][0].endswith("/chat/completions")


@pytest.mark.parametrize('search', [True,False])
@pytest.mark.parametrize('tools', [None, [], [{'type':'function','function':{'name':'read','parameters':{'type':'object','properties':{}}}}]])
def test_chat_is_pinned_for_every_search_and_tool_combination(monkeypatch, search, tools):
    provider = _provider(DASHSCOPE_COMPAT_URL, native_web_search=search, adapter=QwenChatProvider)
    client = FakeClient(_sse([{'choices':[{'delta':{'content':'ok'},'finish_reason':'stop'}]}]))
    monkeypatch.setattr(provider, "_client", lambda: client)
    assert list(provider.stream_chat(_user(), tools=tools))[-1].type == 'completed'
    url, body, headers = client.posted[0]
    assert url == DASHSCOPE_COMPAT_URL + '/chat/completions'
    assert 'X-DashScope-SSE' not in headers and 'parameters' not in body
    assert ('enable_search' in body) == (search and not tools)
    assert 'enable_source' not in body.get('search_options', {})


@pytest.mark.parametrize('model,strategy', [
    ('qwen3.8-max', 'turbo'), ('qwen3.8-flash', 'turbo'), ('qwen3.8-omni-flash', 'agent'),
    ('qwen4-max', 'turbo'), ('qwen4-35b-a3b', 'turbo'), ('qwen3.7-flash', 'turbo'),
])
def test_native_text_only_turn_uses_model_generation_endpoint(monkeypatch, model, strategy):
    defaults = qwen_model_defaults(model)
    assert defaults['supports_image_input'] and defaults['supports_video_input'] and defaults['hosted_web_search']
    assert defaults['chat_search_strategy'] == strategy
    provider = _provider(DASHSCOPE_MAAS_URL, model_id=model, strategy=defaults['chat_search_strategy'])
    client = FakeClient(_sse(_native_chunks()))
    monkeypatch.setattr(provider, '_client', lambda: client)
    list(provider.stream_chat(_user('plain text')))
    url, body, _ = client.posted[0]
    assert url.endswith('/multimodal-generation/generation')
    assert body['input']['messages'] == [{'role': 'user', 'content': [{'text': 'plain text'}]}]
    assert body['parameters']['search_options']['search_strategy'] == strategy
    assert ('enable_citation' in body['parameters']['search_options']) == (strategy == 'turbo')


def test_native_channel_multimodal_parts(monkeypatch):
    provider = _provider(DASHSCOPE_COMPAT_URL, model_id='qwen3.5-plus', strategy='agent')
    client = FakeClient(_sse(_native_chunks()))
    monkeypatch.setattr(provider, '_client', lambda: client)
    messages = [
        ProviderChatMessage(
            role="user",
            content="看图",
            content_parts=[{"type": "input_image", "image_url": "data:image/png;base64,AA=="}],
        )
    ]
    list(provider.stream_chat(messages))
    url, body, _ = client.posted[0]
    assert url.endswith('/multimodal-generation/generation')
    assert body['parameters']['search_options'] == {'search_strategy':'agent', 'enable_source':True}
    assert body['input']['messages'][0]['content'][1] == {'image':messages[0].content_parts[0]['image_url']}


@pytest.mark.parametrize('adapter', [QwenChatProvider, DashScopeNativeProvider])
def test_hybrid_search_preserves_reasoning_and_protocol_without_changing_the_default(adapter, monkeypatch):
    provider = _provider(DASHSCOPE_COMPAT_URL, model_id='qwen3.5-plus', strategy='agent', adapter=adapter)
    native = adapter is DashScopeNativeProvider
    client = FakeClient(_sse(_native_chunks() if native else [{'choices': [{'delta': {'content': 'ok'}, 'finish_reason': 'stop'}]}]))
    monkeypatch.setattr(provider, '_client', lambda: client)
    for thinking in (True, False):
        provider.call_options = replace(provider.call_options, thinking_mode='medium' if thinking else 'off',
                                        provider_options={'enable_thinking': thinking})
        list(provider.stream_chat(_user()))
        url, body, _ = client.posted[-1]
        assert url.endswith('/multimodal-generation/generation' if native else '/chat/completions')
        parameters = body['parameters'] if native else body
        assert parameters['enable_thinking'] is thinking
        assert parameters['search_options']['search_strategy'] == ('turbo' if thinking else 'agent')
        assert provider.capabilities['chat_search_strategy'] == 'agent'


def test_native_channel_stream_error(monkeypatch):
    provider = _provider(DASHSCOPE_COMPAT_URL)
    client = FakeClient(
        _sse([{"code": "InvalidParameter", "message": "search_options 参数非法"}])
    )
    monkeypatch.setattr(provider, "_client", lambda: client)
    with pytest.raises(Exception) as excinfo:
        list(provider.stream_chat(_user()))
    assert "search_options 参数非法" in str(excinfo.value)


def test_native_multimodal_tool_round_trip_and_json():
    requests = []

    def serve(request):
        requests.append(request)
        assert request.url.path == '/api/v1/services/aigc/multimodal-generation/generation'
        if not request.headers.get('x-dashscope-sse'):
            return httpx.Response(200, json={'output': {'choices': [{'message': {'content': [{'text': '{"ok":true}'}]}}]}})

        def chunk(msg, reason='null'):
            return {'output': {'choices': [{'message': msg, 'finish_reason': reason}]}}

        events = [chunk({'tool_calls': [{'index': 0, 'id': 'fn-1', 'type': 'function', 'function': {'name': 'read', 'arguments': '{"n":'}}]}),
                  chunk({'tool_calls': [{'index': 0, 'function': {'arguments': '1}'}}]}, 'tool_calls')] if len(requests) == 1 else [
                      chunk({'reasoning_content': 'thinking'}), chunk({'content': [{'text': 'answer'}]}, 'stop')]
        return httpx.Response(200, text='\n\n'.join(_sse(events)) + '\n\n')

    p = DashScopeNativeProvider(provider_id='test', model_id='qwen3.5-plus', base_url=DASHSCOPE_MAAS_URL,
        api_key='fixture', transport=httpx.MockTransport(serve), supports_image_input=True,
        capabilities={'supports_video_input': True})
    image = 'data:' + 'image/png;base64,QUJD'
    video = 'data:video/mp4;base64,QUJD'
    messages = [ProviderChatMessage('user', 'look', content_parts=[{'type': 'input_image', 'image_url': image},
                {'type': 'input_video', 'video_url': video, 'fps': 2}])]
    tools = [{'type': 'function', 'function': {'name': 'read', 'parameters': {'type': 'object', 'properties': {}}}}]
    events = list(p.stream_chat(messages, tools=tools))
    calls = next(e.tool_calls for e in events if e.type == 'tool_calls')
    assert calls[0]['function']['arguments'] == '{"n":1}'
    messages += [ProviderChatMessage('assistant', tool_calls=calls, reasoning_content='trace'),
                 ProviderChatMessage('tool', 'done', tool_call_id='fn-1')]
    events = list(p.stream_chat(messages))
    assert [e.content for e in events if e.content] == ['thinking', 'answer']
    assert json.loads(requests[0].content)['parameters']['tools'][0]['function']['name'] == 'read'
    wire = json.loads(requests[1].content)['input']['messages']
    assert wire[0]['content'] == [{'text': 'look'}, {'image': image}, {'video': video, 'fps': 2}]
    assert wire[1]['tool_calls'] == calls and wire[1]['reasoning_content'] == 'trace' and 'content' not in wire[1]
    assert wire[2] == {'role': 'tool', 'content': 'done', 'tool_call_id': 'fn-1'}
    assert p.generate_json('answer', 'test', {'type': 'object', 'properties': {'ok': {'type': 'boolean'}}}) == {'ok': True}
    assert json.loads(requests[2].content)['parameters']['response_format'] == {'type': 'json_object'}
    assert len(requests) == 3


def test_stream_answer_native_returns_text(monkeypatch):
    provider = _provider(DASHSCOPE_COMPAT_URL)
    client = FakeClient(_sse(_native_chunks()))
    monkeypatch.setattr(provider, "_client", lambda: client)
    text = "".join(provider.stream_answer("杭州明天天气"))
    assert "根据" in text and "[ref_1]" in text
    assert len(provider.last_sources) == 2
