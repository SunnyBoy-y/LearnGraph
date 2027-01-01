"""Exclusive leases for HTTPX clients. Only idle, sanitized clients are shared."""
from __future__ import annotations

import atexit
from contextlib import contextmanager
from hashlib import sha256
import os
import threading
import time
from urllib.request import getproxies

import httpx

from app.core.turn_latency import current, trace_request

_lock = threading.Lock()
_idle: list[tuple[bytes, float, httpx.Client]] = []
_MAX_IDLE = 32
_IDLE_SECONDS = 30


def close_idle_clients() -> None:
    with _lock:
        stale = _idle[:]
        _idle.clear()
    for _, _, client in stale:
        client.close()


atexit.register(close_idle_clients)


class _FirstChunkStream(httpx.SyncByteStream):
    """Observe bytes delivered by HTTPX before decompression or SSE framing."""

    def __init__(self, stream, trace, attempt):
        self.stream, self.trace, self.attempt = stream, trace, attempt

    def __iter__(self):
        iterator = iter(self.stream)
        for chunk in iterator:
            if chunk:
                self.trace.mark("first_body_chunk")
                with self.trace.lock:
                    self.attempt["first_body_chunk"] = self.trace.elapsed()
                yield chunk
                yield from iterator
                return
            yield chunk

    def close(self):
        self.stream.close()


def _observe_response(response: httpx.Response) -> None:
    trace = current.get()
    attempt = response.request.extensions.get("lg_timing")
    if trace is not None and attempt is not None and not response.is_stream_consumed:
        response.stream = _FirstChunkStream(response.stream, trace, attempt)


def _take(key: bytes) -> httpx.Client:
    now = time.monotonic()
    expired = []
    client = None
    with _lock:
        while _idle and _idle[0][1] <= now:
            expired.append(_idle.pop(0)[2])
        for index in range(len(_idle) - 1, -1, -1):
            if _idle[index][0] == key:
                client = _idle.pop(index)[2]
                break
    for previous in expired:
        previous.close()
    if client is not None:
        return client
    return httpx.Client(limits=httpx.Limits(max_keepalive_connections=1, keepalive_expiry=_IDLE_SECONDS),
                        event_hooks={"request": [trace_request], "response": [_observe_response]})


@contextmanager
def lease_client(provider, headers: dict[str, str]):
    # Do not retain routing secrets or session headers on idle connections.
    identity = (os.getpid(), provider.provider_id, provider.provider_type, provider.base_url,
                provider.authorization_scheme, provider.api_key, sorted(provider.extra_headers.items()),
                sorted(getproxies().items()), os.getenv("SSL_CERT_FILE"), os.getenv("SSL_CERT_DIR"))
    key = sha256(repr(identity).encode()).digest()
    client = _take(key)
    try:
        client.headers = headers
        client.timeout = provider.timeout_seconds
        provider._http_client = client
        yield client
    except BaseException:
        client.close()
        raise
    finally:
        # A cancelling thread can atomically take the active client for close.
        # Never put a cancelled connection back into another turn's pool.
        with _lock:
            owned = provider._http_client is client
            if owned:
                provider._http_client = None
    if not owned or client.is_closed:
        client.close()
        return
    client.cookies.clear()
    client.headers.clear()
    with _lock:
        _idle.append((key, time.monotonic() + _IDLE_SECONDS, client))
        evicted = _idle.pop(0)[2] if len(_idle) > _MAX_IDLE else None
    if evicted is not None:
        evicted.close()


def discard_client(provider) -> None:
    with _lock:
        client, provider._http_client = provider._http_client, None
    if client is not None:
        client.close()
