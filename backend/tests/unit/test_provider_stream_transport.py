import json
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading

import httpx
import pytest

from app.providers.error_policy import provider_stream_retry_category
from app.providers.ports.model import ProviderChatMessage
from app.providers.remote.deepseek import DeepSeekChatProvider
from app.providers.remote.http_pool import close_idle_clients
from app.core import turn_latency
from app.providers.remote.openai import (
    OpenAICompatibleChatProvider,
    ProviderHTTPError, ProviderInvalidUrlError, ProviderResponseError,
    ProviderTimeoutError, ProviderTransportError,
)


@pytest.mark.parametrize('error,category', [
    (ProviderTransportError('connection closed'), 'upstream_transport'),
    (ProviderTimeoutError('timeout'), 'timeout'),
    (ProviderHTTPError('overloaded', status_code=503), 'upstream_http'),
    (ProviderHTTPError('invalid model', status_code=400), None),
    (ProviderHTTPError('invalid key', status_code=401), None),
    (ProviderHTTPError('vendor error with no status'), None),
    (ProviderResponseError('bad SSE JSON'), None),
    (ProviderInvalidUrlError('bad URL'), None),
])
def test_stream_retry_classification(error, category):
    assert provider_stream_retry_category(error) == category


def test_legacy_adapter_transport_cause_remains_retryable():
    error = ProviderHTTPError('connection failed')
    error.__cause__ = httpx.RemoteProtocolError('Server disconnected without sending a response.')
    assert provider_stream_retry_category(error) == 'upstream_transport'


def test_deepseek_discards_failed_pool_and_accepts_next_request():
    calls = 0

    def respond(request):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise httpx.RemoteProtocolError('Server disconnected without sending a response.', request=request)
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')

    provider = DeepSeekChatProvider(provider_id='p', model_id='deepseek-flash',
        base_url='https://api.deepseek.com', api_key='test', transport=httpx.MockTransport(respond))
    messages = [ProviderChatMessage(role='user', content='hello')]
    old_client = provider._client()
    with pytest.raises(ProviderTransportError):
        list(provider.stream_chat(messages))
    assert old_client.is_closed
    assert provider._http_client is None
    events = list(provider.stream_chat(messages))
    assert ''.join(e.content or '' for e in events if e.type == 'text_delta') == 'OK'
    provider.reset_transport()


def test_finite_streams_reuse_connections_without_leaking_request_state(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    accepted, requests = [], []
    simultaneous = threading.Barrier(2, timeout=10)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def setup(self):
            super().setup()
            accepted.append(self.client_address)

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            requests.append((self.headers.get("Authorization"), self.headers.get("Cookie")))
            if len(requests) > 3:
                simultaneous.wait()
            data = (b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
                    b'data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":1}}\n\ndata: [DONE]\n\n')
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Set-Cookie", "test=private")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def send(key):
        provider = OpenAICompatibleChatProvider(provider_id="scope", model_id="test", api_key=key,
            base_url=f"http://127.0.0.1:{server.server_port}/v1", timeout_seconds=10)
        events = list(provider.stream_chat([ProviderChatMessage(role="user", content="test")]))
        assert events[-1].type == "completed" and provider.last_usage["input_tokens"] == 8
        provider.reset_transport()

    trace = turn_latency.TurnLatency("test")
    token = turn_latency.current.set(trace)
    try:
        send("one")
        send("one")
        assert len(accepted) == 1
        assert "connect_tcp.complete" in trace.requests[0] and "connect_tcp.complete" not in trace.requests[1]
        for attempt in trace.requests:
            assert attempt["receive_response_headers.complete"] <= attempt["first_body_chunk"] <= attempt["first_line"]
        send("two")
        assert len(accepted) == 2
        assert requests == [("Bearer one", None), ("Bearer one", None), ("Bearer two", None)]
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(send, ("one", "one")))
        assert len(accepted) == 3 and requests[-2:] == [("Bearer one", None)] * 2
    finally:
        turn_latency.current.reset(token)
        close_idle_clients()
        server.shutdown()
        server.server_close()
        thread.join(5)


@pytest.mark.parametrize("version,headers", [(b"HTTP/2", {}), (b"HTTP/1.1", {"transfer-encoding": "chunked"}),
                                            (b"HTTP/1.1", {"content-length": "999"})])
def test_terminal_marker_does_not_wait_for_eof(version, headers):
    class NoEOF(httpx.SyncByteStream):
        def __iter__(self):
            yield b'data: [DONE]\n\n'
            raise AssertionError("Unbounded read after terminal event")

    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(
            200, headers=headers, extensions={"http_version": version}, stream=NoEOF()))) as client:
        with client.stream("POST", "https://example.invalid") as response:
            assert list(OpenAICompatibleChatProvider._sse_events(response)) == [None]


def test_truncated_stream_does_not_execute_partial_tool_calls():
    provider = DeepSeekChatProvider(provider_id='p', model_id='deepseek-flash',
        base_url='https://api.deepseek.com', api_key='test',
        transport=httpx.MockTransport(lambda request: httpx.Response(200, text=
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lg_goal_create","arguments":"{}"}}]}}]}\n\n')))
    events = []
    with pytest.raises(ProviderTransportError):
        for event in provider.stream_chat([ProviderChatMessage(role='user', content='hello')]):
            events.append(event)
    assert not any(event.type == 'tool_calls' for event in events)
    assert provider._http_client is None


def test_large_deepseek_request_uses_bounded_chunks_without_losing_tool_context():
    from app.services.sandbox import SandboxAgentWorkspaceService
    received = {}
    class Transport(httpx.BaseTransport):
        def handle_request(self, request):
            chunks = list(request.stream)
            received.update(headers=dict(request.headers), chunks=chunks, payload=json.loads(b"".join(chunks)))
            return httpx.Response(200, stream=httpx.ByteStream(
                b'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
            ))
    provider = DeepSeekChatProvider(provider_id="p", model_id="deepseek-chat", base_url="https://api.deepseek.com",
                                    api_key="test", transport=Transport())
    tools = [tool for tool in SandboxAgentWorkspaceService.agent_tool_definitions() if tool["function"]["name"] == "sandbox_bash"]
    text = "已完成操作的中文结果" * 1000
    messages = [ProviderChatMessage(role="user", content=text),
                ProviderChatMessage(role="assistant", reasoning_content="continuation state", tool_calls=[{
                    "id":"once", "type":"function", "function":{"name":"sandbox_bash","arguments":"{}"}}]),
                ProviderChatMessage(role="tool", tool_call_id="once", content="already completed")]
    events = list(provider.stream_chat(messages, tools=tools))
    assert events[-1].type == "completed"
    assert received["headers"]["transfer-encoding"] == "chunked"
    assert received["headers"]["content-type"] == "application/json"
    assert len(received["chunks"]) > 1 and max(map(len, received["chunks"])) <= 1024
    assert received["payload"]["messages"] == [message.as_payload() for message in messages]
    assert received["payload"]["tools"] == tools
    provider.reset_transport()


def test_compatible_chat_transport_error_includes_underlying_reason():
    def respond(request):
        raise httpx.RemoteProtocolError(
            "Server disconnected without sending a response.",
            request=request,
        )

    provider = OpenAICompatibleChatProvider(
        provider_id="p",
        model_id="gemini-4-hydrogen",
        base_url="https://example.invalid/v1",
        api_key="test",
        transport=httpx.MockTransport(respond),
    )
    with pytest.raises(
        ProviderTransportError,
        match=r"RemoteProtocolError: Server disconnected without sending a response\.",
    ):
        list(provider.stream_chat([ProviderChatMessage(role="user", content="hello")]))
    assert provider._http_client is None
