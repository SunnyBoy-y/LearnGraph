"""Direct HTTP fetching for the standalone desktop's own network environment."""
from __future__ import annotations

from dataclasses import replace
import os
import time
from urllib.parse import urljoin

import httpx
from lxml import html as lxml_html
import trafilatura

from app.providers.remote.fetch import (
    FetchedDocument, FetchProviderError, FetchProviderTimeout, UnsafeFetchURL,
    _parse_public_http_url,
)
from app.providers.remote.search import domain_is_allowed


def validate_url(url: str, allowed_domains=(), *, allow_all: bool = False) -> str:
    """Desktop fetches use the host network, including local development servers."""
    _, normalized = _parse_public_http_url(url, label="source")
    domains = set(allowed_domains)
    if not allow_all and (not domains or not domain_is_allowed(normalized, domains)):
        raise UnsafeFetchURL("The URL is outside the configured desktop domain policy")
    return normalized


def extract_document(html: str, url: str, *, max_content_chars: int = 48000) -> FetchedDocument:
    tree = lxml_html.fromstring(html or "<html></html>")
    title = " ".join(tree.xpath("//title/text()")).strip()[:1000]
    content = trafilatura.extract(html, url=url, output_format="markdown", include_links=True) or ""
    if not content.strip():
        for node in tree.xpath("//script|//style|//noscript|//template"):
            node.drop_tree()
        content = "\n".join(line.strip() for line in tree.text_content().splitlines() if line.strip())
    content = content.strip()
    return FetchedDocument(
        source_url=url, final_url=url, title=title, content=content[:max_content_chars],
        content_type="text/markdown",
        metadata={"provider": "desktop_web_fetch", "extracted_by": "trafilatura",
                  "truncated": len(content) > max_content_chars},
    )


class DesktopFetchProvider:
    remote_capability = True
    available = True
    provider_id = "desktop_web_fetch"
    provider_type = "desktop_web_fetch"
    display_name = "本机网页抓取"

    def __init__(self, *, allowed_domains=(), allow_all=True, timeout_seconds=30.0,
                 max_bytes=2 * 1024 * 1024, max_content_chars=48000, transport=None):
        self.allowed_domains = frozenset(allowed_domains)
        self.allow_all = allow_all
        self.timeout_seconds = timeout_seconds
        self.max_bytes = max_bytes
        self.max_content_chars = max_content_chars
        self.transport = transport

    def validate_url(self, url: str) -> str:
        return validate_url(url, self.allowed_domains, allow_all=self.allow_all)

    def fetch(self, url: str, *, allowed_domains=None) -> FetchedDocument:
        if self.transport is not None:
            return self._fetch_http(url, allowed_domains=allowed_domains)
        from app.core.errors import AppError
        from app.services.desktop_file_io import fetch_request

        domains = list(self.allowed_domains if allowed_domains is None else allowed_domains)
        validate_url(url.strip(), domains, allow_all=self.allow_all)
        payload = {
            "url": url, "allowed_domains": domains, "allow_all": self.allow_all,
            "timeout_seconds": self.timeout_seconds, "max_bytes": self.max_bytes,
            "max_content_chars": self.max_content_chars,
            "network_environment": {key: value for key, value in os.environ.items() if key.upper() in {
                "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"}},
        }
        try:
            value, _ = fetch_request(payload, timeout=self.timeout_seconds)
            return FetchedDocument(**value)
        except AppError as exc:
            if exc.code == "fetch_url_blocked":
                raise UnsafeFetchURL(exc.message) from exc
            if exc.status_code == 504:
                raise FetchProviderTimeout("Desktop web fetch timed out") from exc
            raise FetchProviderError("Desktop web fetch failed") from exc

    def _fetch_http(self, url: str, *, allowed_domains=None) -> FetchedDocument:
        domains = self.allowed_domains if allowed_domains is None else allowed_domains
        target = validate_url(url.strip(), domains, allow_all=self.allow_all)
        deadline = time.monotonic() + self.timeout_seconds
        try:
            with httpx.Client(transport=self.transport, follow_redirects=False,
                              headers={"User-Agent": "Mozilla/5.0 LearnGraph-Desktop/1.0",
                                       "Accept": "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5"}) as client:
                for _ in range(11):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise FetchProviderTimeout("Desktop web fetch timed out")
                    with client.stream("GET", target, timeout=remaining) as response:
                        if response.is_redirect and response.headers.get("location"):
                            target = validate_url(urljoin(target, response.headers["location"]), domains, allow_all=self.allow_all)
                            continue
                        response.raise_for_status()
                        content_type = response.headers.get("content-type", "text/html").split(";", 1)[0].strip().lower()
                        if content_type not in {"text/html", "application/xhtml+xml", "text/plain", "text/markdown",
                                                "application/json", "application/xml", "text/xml"}:
                            raise FetchProviderError("This URL does not return a readable web document")
                        body = bytearray()
                        for chunk in response.iter_bytes(chunk_size=65536):
                            if time.monotonic() > deadline:
                                raise FetchProviderTimeout("Desktop web fetch timed out")
                            if len(body) + len(chunk) > self.max_bytes:
                                raise FetchProviderError("Desktop web response exceeds the size limit")
                            body.extend(chunk)
                        text = bytes(body).decode(response.encoding or "utf-8", errors="replace")
                        break
                else:
                    raise FetchProviderError("Desktop web fetch encountered too many redirects")
        except httpx.TimeoutException as exc:
            raise FetchProviderTimeout("Desktop web fetch timed out") from exc
        except httpx.HTTPError as exc:
            raise FetchProviderError("Desktop web fetch failed to retrieve the page") from exc
        if content_type in {"text/html", "application/xhtml+xml"}:
            document = extract_document(text, target, max_content_chars=self.max_content_chars)
        else:
            content = text.strip()
            document = FetchedDocument(
                source_url=url, final_url=target, title="", content=content[:self.max_content_chars],
                content_type=content_type, metadata={"provider": self.provider_id, "extracted_by": "text",
                                                    "truncated": len(content) > self.max_content_chars},
            )
        return replace(document, source_url=url)

    def probe(self) -> dict[str, object]:
        return {"capability": "fetch", "provider_type": self.provider_type, "available": True}
