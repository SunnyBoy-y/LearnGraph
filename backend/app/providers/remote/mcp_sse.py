"""MCP 2024-11-05 HTTP+SSE, with a dedicated reply stream per operation."""
from contextlib import contextmanager
import codecs
import re
import time
from urllib.parse import urljoin
from uuid import uuid4

import httpx

from app.providers.ports.mcp import (
    MCPProtocolFailure, MCPRemoteError, MCPResponseTooLarge, MCPTransportTimeout,
)
from app.providers.remote.mcp_http import COMPATIBLE_PROTOCOL_VERSIONS, StreamableHTTPMCPAdapter


class LegacySSEMCPAdapter(StreamableHTTPMCPAdapter):
    transport_id = "legacy_http_sse"
    compatible_versions = COMPATIBLE_PROTOCOL_VERSIONS | {"2024-11-05"}

    def _remaining(self):
        seconds = self._deadline - time.monotonic()
        if seconds <= 0:
            raise MCPTransportTimeout("MCP SSE session timed out")
        return seconds

    def _events(self, response):
        decoder = codecs.getincrementaldecoder("utf-8-sig")()
        buffer = ""
        size = 0
        try:
            for chunk in response.iter_bytes():
                self._remaining()
                size += len(chunk)
                if size > self.max_response_bytes:
                    raise MCPResponseTooLarge("MCP SSE response exceeded the configured limit")
                buffer += decoder.decode(chunk)
                while separator := re.search(r"\r?\n\r?\n", buffer):
                    frame, buffer = buffer[:separator.start()], buffer[separator.end():]
                    event, data = "message", []
                    for line in frame.splitlines():
                        key, _, value = line.partition(":")
                        if key == "event":
                            event = value.strip()
                        elif key == "data":
                            data.append(value.removeprefix(" "))
                    if data:
                        yield event, "\n".join(data)
                        size = len(buffer.encode())
        except UnicodeDecodeError as exc:
            raise MCPProtocolFailure("Invalid UTF-8 in MCP SSE stream") from exc
        raise MCPProtocolFailure("MCP SSE stream closed before receiving a reply")

    @contextmanager
    def _session(self):
        self._deadline = time.monotonic() + self.timeout_seconds
        headers = {**self._base_headers(), "Accept": "text/event-stream"}
        with self._client() as client, client.stream("GET", self.endpoint_url, headers=headers) as response:
            response.raise_for_status()
            if "text/event-stream" not in response.headers.get("content-type", "").lower():
                raise MCPProtocolFailure("Legacy MCP requires an SSE endpoint")
            self._replies = self._events(response)
            for event, data in self._replies:
                if event == "endpoint":
                    break
            try:
                target = httpx.URL(urljoin(self.endpoint_url, data))
            except (ValueError, httpx.InvalidURL) as exc:
                raise MCPProtocolFailure("Invalid MCP SSE endpoint") from exc
            origin = httpx.URL(self.endpoint_url)
            if (target.scheme, target.host, target.port) != (origin.scheme, origin.host, origin.port) or target.userinfo or target.fragment:
                raise MCPProtocolFailure("MCP SSE message endpoint must share the stream origin")
            self._post_url = target
            version, _, initialize = self._initialize(client)
            self._post(client, {"jsonrpc": "2.0", "method": "notifications/initialized"})
            yield client, version, None, initialize

    def _post(self, client, message):
        with client.stream("POST", self._post_url, headers=self._base_headers(), json=message,
                           timeout=self._remaining()) as response:
            response.raise_for_status()
            return response

    def _request(self, client, method, params, *, protocol_version=None, session_id=None):
        request_id = str(uuid4())
        response = self._post(client, {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        for event, data in self._replies:
            self._remaining()
            if event != "message":
                continue
            message = self._parse_json(data)
            if message.get("id") != request_id:
                continue
            if ("result" in message) == ("error" in message):
                raise MCPProtocolFailure("Invalid MCP SSE JSON-RPC response")
            if "error" in message:
                error = self._object(message["error"], "error")
                raise MCPRemoteError(error.get("code"), error.get("data"))
            return message["result"], response
