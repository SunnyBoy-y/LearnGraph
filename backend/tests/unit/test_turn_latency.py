import asyncio
import json
import logging

import httpx

from app.core import turn_latency


def test_body_latency_excludes_narration_and_does_not_buffer_after_leading_space():
    from app.providers.ports.model import ProviderStreamEvent
    from app.services.stream_buffer import coalesce_deltas

    for kind in ("progress", "commentary", "plan_narration"):
        assert not turn_latency.is_body_delta({"type": "text", "content_delta": "working", "data": {"kind": kind}})
    assert not turn_latency.is_body_delta({"type": "reasoning", "content_delta": "thinking"})
    assert not turn_latency.is_body_delta({"type": "text", "content_delta": "\n\u200b\ufeff"})
    assert turn_latency.is_body_delta({"type": "text", "content_delta": " 答"})

    trace = turn_latency.TurnLatency("timing")
    token = turn_latency.current.set(trace)
    try:
        def events():
            yield ProviderStreamEvent("text_delta", content="\n")
            assert "first_text_delta" not in trace.marks
            yield ProviderStreamEvent("text_delta", content="答")
            yield ProviderStreamEvent("text_delta", content="案")
        chunks = list(coalesce_deltas(events(), window_ms=1000, count=8, on_idle=lambda: None))
        assert [item.content for item in chunks] == ["\n", "答", "案"]
        assert trace.marks["first_text_delta"] >= trace.marks["provider_start"]
    finally:
        turn_latency.current.reset(token)


def test_turn_log_correlates_parallel_operations_without_payloads_or_paths(caplog):
    async def handler(scope, receive, send):
        trace = turn_latency.current.get()
        await asyncio.sleep(0)
        assert trace is turn_latency.current.get()
        if trace:
            trace.mark("ready")
            for _ in range(20):
                request = httpx.Request("POST", "https://private.invalid/path", content="private question",
                                        headers={"Authorization": "private key"})
                turn_latency.trace_request(request)
                if "trace" in request.extensions:
                    request.extensions["trace"]("http11.send_request_body.complete", {"request": request})

    middleware = turn_latency.ChatTimingMiddleware(handler)

    async def invoke(path, supplied):
        await middleware({"type": "http", "method": "POST", "path": path,
                          "headers": [(b"x-chat-trace", supplied)]}, None, None)
        assert turn_latency.current.get() is None

    async def exercise():
        await asyncio.gather(
            invoke("/api/v1/sessions", b"a" * 32),
            invoke("/api/v1/sessions/private/messages/stream", b"a" * 32),
            invoke("/api/v1/sessions/private/messages/private/retry", b"private header"),
            invoke("/api/v1/unrelated", b"b" * 32),
        )

    with caplog.at_level(logging.INFO, logger=turn_latency.logger.name):
        asyncio.run(exercise())
    reports = [json.loads(message.removeprefix("chat_latency ")) for message in caplog.messages
               if message.startswith("chat_latency ")]
    assert len(reports) == 3 and "private" not in json.dumps(reports)
    assert {row["operation"] for row in reports} == {"session", "stream", "retry"}
    for row in reports:
        assert (row["trace_id"] == "a" * 32) == (row["operation"] != "retry")
        assert row["marks_ms"]["ready"] <= row["marks_ms"]["http_end"]
        assert len(row["requests_ms"]) == 16
        assert "send_request_body.complete" in row["requests_ms"][0]
