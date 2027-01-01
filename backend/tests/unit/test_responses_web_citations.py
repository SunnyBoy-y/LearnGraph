import json
from types import SimpleNamespace

import httpx
import pytest

from app.providers.ports.model import ProviderChatMessage
from app.providers.model_options import ModelCallOptions
from app.providers.remote.openai import OpenAIResponsesProvider, ProviderResponseError
from app.services.chat import _normalize_web_sources, _render_native_web_citations


URL = "https://example.org/source"
RAW = "\ue200cite\ue202turn923153search3\ue201"


def provider_for(events):
    def handle(_request):
        return httpx.Response(200, text="".join(f"data: {json.dumps(event)}\n\n" for event in events))

    return OpenAIResponsesProvider(
        provider_id="test-responses", provider_type="openai_responses", model_id="test-model",
        base_url="https://example.org/v1", api_key="test-key", transport=httpx.MockTransport(handle),
    )


def text_part(text, annotations=()):
    return {"type": "output_text", "text": text, "annotations": list(annotations)}


def message(*parts):
    return {"type": "message", "role": "assistant", "content": list(parts)}


def completion(*output):
    return {"type": "response.completed", "response": {"status": "completed", "output": list(output)}}


def delta(text, content_index=0, output_index=0):
    return {"type": "response.output_text.delta", "output_index": output_index, "content_index": content_index, "delta": text}


def citation(start, end, url=URL):
    return {"type": "url_citation", "url": url, "title": "Primary source", "start_index": start, "end_index": end}


def render(provider, text, existing=()):
    native = _normalize_web_sources(provider.last_sources)
    merged = _normalize_web_sources([*existing, *native])
    return _render_native_web_citations(text, native, merged, provider)


@pytest.mark.parametrize("mode", ["chat", "answer"])
@pytest.mark.parametrize("citation_event", ["added", "part", "item", "completed"])
def test_merges_stream_and_final_annotations_and_rebases_all_uses(mode, citation_event):
    first = "甲" + RAW + "。"
    second = "乙。"
    partial = citation(0, 2)
    final = citation(0, 1)
    early = {
        "added": {"type": "response.output_text.annotation.added", "output_index": 1, "content_index": 0, "annotation": partial},
        "part": {"type": "response.content_part.done", "output_index": 1, "content_index": 0, "part": text_part(first, [partial])},
        "item": {"type": "response.output_item.done", "output_index": 1, "item": message(text_part(first, [partial]))},
    }.get(citation_event)
    events = [delta(first, output_index=1), delta(second, content_index=1, output_index=1)]
    if early is not None:
        events.append(early)
    events.append(completion(
        {"type": "web_search_call", "id": "ws_1", "status": "completed", "action": {
            "type": "search", "sources": [{"type": "url", "url": "https://example.org/unrelated"}],
        }},
        message(text_part(first, [partial] if early is None else []), text_part(second, [final, final])),
    ))
    provider = provider_for(events)
    if mode == "chat":
        output = "".join(event.content or "" for event in provider.stream_chat([ProviderChatMessage("user", "Search")]) if event.type == "text_delta")
    else:
        output = "".join(provider.stream_answer("Search"))
    assert output == first + second
    assert [s["url"] for s in provider.last_sources] == [URL]
    assert provider.last_sources[0]["end_indexes"] == [2, len(first) + 1]
    assert render(provider, output, [{"url": "https://example.org/existing"}, {"url": URL, "end_index": 99}]) == (
        f"甲{RAW}（网页引用：2）。乙（网页引用：2）。"
    )


def test_no_inline_links_are_fabricated_from_search_hits_or_invalid_annotations():
    text = "答" + RAW
    provider = provider_for([delta(text), completion(message(text_part(text, [
        {**citation(0, 1), "type": "file_citation"},
        citation(0, 1, "javascript:alert(1)"),
        citation(0, 1, "https://user:pass@example.org"),
    ])), {"type": "web_search_call", "action": {"type": "search", "sources": [{"url": URL}]}})])
    assert "".join(provider.stream_answer("Search")) == text
    assert provider.last_sources == []
    assert render(provider, text) == text


def test_misaligned_offsets_only_get_an_unanchored_source():
    provider = provider_for([delta("streamed"), completion(message(text_part("rewritten", [citation(0, 2)])))])
    assert "".join(provider.stream_answer("Search")) == "streamed"
    assert provider.last_sources[0]["end_indexes"] == []
    assert render(provider, "streamed") == "streamed"
    different_text = SimpleNamespace(last_citation_text="streamed", last_sources=[{"url": URL, "end_indexes": [2]}])
    assert render(different_text, "edited") == "edited"


@pytest.mark.parametrize('final_output', [False, True])
def test_bailian_search_sources_do_not_imply_citations_or_page_reads(final_output):
    search = {'type': 'web_search_call', 'id': 'ws_1', 'status': 'completed', 'action': {
        'type': 'search', 'query': 'learn', 'sources': [
            {'type': 'url', 'url': URL, 'title': 'Source'}, {'url': URL},
            {'url': 'https://user:password@example.org'}, {'url': 'javascript:unsafe'},
        ]}}
    final = {'status': 'completed', 'usage': {'input_tokens': 99, 'output_tokens': 12,
             'input_tokens_details': {'cached_tokens': 41}}}
    if final_output:
        final['output'] = [search, message(text_part('answer'))]
    events = [
        {'type': 'response.reasoning_text.delta', 'delta': 'thinking'},
        {'type': 'response.output_item.done', 'output_index': 0, 'item': search},
        delta('answer', output_index=1), {'type': 'response.completed', 'response': final},
    ]
    def handle(request):
        body = json.loads(request.content)
        assert request.url.path == '/compatible-mode/v1/responses'
        assert body['reasoning'] == {'effort': 'medium'} and 'prompt_cache_key' not in body
        assert body['include'] == ['web_search_call.action.sources']
        assert body['tools'] == [{'type': 'web_search'}]
        return httpx.Response(200, text=''.join(f'data: {json.dumps(e)}\n\n' for e in events))

    provider = OpenAIResponsesProvider(
        provider_id='bailian', model_id='qwen3.8-max', api_key='fixture', transport=httpx.MockTransport(handle),
        base_url='https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        call_options=ModelCallOptions('medium', 'medium', 'reasoning_effort', 'model_native', True, {}),
    )
    provider.bind_prompt_cache_scope('ws', 'user', 'session')
    result = list(provider.stream_chat([ProviderChatMessage('user', 'search')]))
    assert result[-1].type == 'completed'
    assert [(e.type, e.content) for e in result if e.content] == [('reasoning_delta', 'thinking'), ('text_delta', 'answer')]
    assert provider.last_usage['cached_input_tokens'] == 41
    assert provider.last_sources == [{'url': URL, 'title': 'Source', 'index': 1, 'end_indexes': [],
                                      'page_read': False, 'evidence_kind': 'search_result'}]
    assert render(provider, 'answer') == 'answer'


def test_bailian_usage_only_completion_requires_actual_output():
    provider = provider_for([{'type': 'response.completed', 'response': {'status': 'completed', 'usage': {}}}])
    provider.base_url = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    with pytest.raises(ProviderResponseError, match='missing the required response output'):
        list(provider.stream_chat([ProviderChatMessage('user', 'question')]))


def test_bailian_search_companion_asks_for_sources_and_counts_each_tool_only_once():
    from app.providers.remote.qwen_tools import QwenResponsesToolProvider

    def send(request):
        body = json.loads(request.content)
        assert request.url.path == '/compatible-mode/v1/responses'
        assert body['include'] == ['web_search_call.action.sources']
        return httpx.Response(200, json={
            'output': [{'type': 'web_search_call', 'action': {'sources': [{'url': URL, 'title': 'Source'}]}}],
            'tool_usage': {'web_search': {'num_requests': 2}},
            'usage': {'x_tools': {'web_search': {'count': 1}}},
        })

    provider = QwenResponsesToolProvider(provider_id='test', api_key='fixture', model_id='qwen4-max',
        base_url='https://dashscope.aliyuncs.com/compatible-mode/v1', transport=httpx.MockTransport(send))
    assert [item.url for item in provider.search('example', 3)] == [URL]
    assert provider.last_tool_usage == {'web_search': 2}


@pytest.mark.parametrize('top,expected', [({}, 1024), ({'cached_tokens': 0}, 0), ({'cached_tokens': 512}, 512)])
def test_single_bailian_session_cache_breakdown_only_fills_missing_counters(top, expected):
    usage = {'input_tokens': 2000, 'input_tokens_details': top, 'x_details': [
        {'prompt_tokens_details': {'cached_tokens': 1024, 'cache_creation_input_tokens': 250}},
    ]}
    result = OpenAIResponsesProvider._usage_from_response({'usage': usage})
    assert result['cached_input_tokens'] == expected
    assert result['cache_creation_input_tokens'] == 250 and 'cache_conflict' not in result
