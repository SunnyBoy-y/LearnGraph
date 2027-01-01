"""Monotonic, request-local chat timings. No payloads, headers or ORM objects."""
from __future__ import annotations

import json
import logging
import re
import threading
from contextvars import ContextVar
from functools import wraps
from time import perf_counter
from uuid import uuid4

from starlette.datastructures import Headers

logger = logging.getLogger(__name__)
server_logger = logging.getLogger("uvicorn.error.chat_latency")
_ROUTE = re.compile(r"/sessions(?:/[^/]+/messages/(?:(?P<stream>stream)|[^/]+/(?P<retry>retry)))?/?$")
_BODY_TEXT = re.compile(r"[^\s\u200b-\u200f\u2060\ufeff]")


def has_body_text(value: object) -> bool:
    return isinstance(value, str) and _BODY_TEXT.search(value) is not None


def is_body_delta(part: dict) -> bool:
    metadata = part.get("data") or {}
    return (part.get("type") == "text" and has_body_text(part.get("content_delta"))
            and not (isinstance(metadata, dict) and metadata.get("kind") in ("plan_narration", "progress", "commentary")))


class TurnLatency:
    def __init__(self, trace_id: str, operation: str = "stream") -> None:
        self.trace_id = trace_id
        self.operation = operation
        self.started = perf_counter()
        self.marks: dict[str, float] = {}
        self.spans: dict[str, float] = {}
        self.requests: list[dict[str, float]] = []
        self.lock = threading.Lock()

    def elapsed(self) -> float:
        return round((perf_counter() - self.started) * 1000, 2)

    def mark(self, name: str) -> None:
        if name not in self.marks:
            with self.lock:
                self.marks.setdefault(name, self.elapsed())

    def wire(self, request) -> None:
        with self.lock:
            if len(self.requests) >= 16:
                return
            attempt = {"start": self.elapsed()}
            self.requests.append(attempt)

        def observe(name, _info):
            phase = name.partition(".")[2]
            if phase.split(".")[0] in {"connect_tcp", "start_tls", "send_request_headers",
                                      "send_request_body", "receive_response_headers"}:
                with self.lock:
                    attempt.setdefault(phase, self.elapsed())

        request.extensions.setdefault("trace", observe)
        request.extensions["lg_timing"] = attempt

    def report(self) -> None:
        target = logger if logger.isEnabledFor(logging.INFO) else server_logger
        if not target.isEnabledFor(logging.INFO):
            return
        with self.lock:
            data = json.dumps({"trace_id": self.trace_id, "operation": self.operation, "marks_ms": self.marks,
                               "duration_ms": self.spans, "requests_ms": self.requests})
        target.info("chat_latency %s", data)


current: ContextVar[TurnLatency | None] = ContextVar("chat_latency", default=None)


def mark(name: str) -> None:
    trace = current.get()
    if trace is not None:
        trace.mark(name)


def trace_request(request) -> None:
    trace = current.get()
    if trace is not None:
        trace.wire(request)


def timed(name: str):
    def decorate(func):
        @wraps(func)
        def run(*args, **kwargs):
            trace = current.get()
            if trace is None:
                return func(*args, **kwargs)
            start = perf_counter()
            try:
                return func(*args, **kwargs)
            finally:
                with trace.lock:
                    trace.spans[name] = round(trace.spans.get(name, 0) + (perf_counter() - start) * 1000, 2)
        return run
    return decorate


class ChatTimingMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (scope["type"] != "http" or scope["method"] != "POST"
                or not (route := _ROUTE.search(scope["path"]))):
            return await self.app(scope, receive, send)
        supplied = Headers(scope=scope).get("x-chat-trace", "")
        trace = TurnLatency(supplied if re.fullmatch(r"[a-fA-F0-9-]{32,36}", supplied) else uuid4().hex,
                            route.lastgroup or "session")
        token = current.set(trace)
        try:
            return await self.app(scope, receive, send)
        finally:
            current.reset(token)
            trace.mark("http_end")
            trace.report()
