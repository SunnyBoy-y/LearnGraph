import asyncio
import json
import logging

import httpx

from app.core import turn_latency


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
