from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qsl, urlparse, urlunparse

import httpx

from app.domain.schemas.search import SearchResult


class SearchProviderError(RuntimeError):
    """A configured search provider failed; callers must not fall back silently."""


class SearchProviderTimeout(SearchProviderError):
    pass


class SearchProviderResponseError(SearchProviderError):
    pass


def normalize_domain(value: str) -> str:
    candidate = value.strip().casefold()
    if "://" in candidate:
        candidate = urlparse(candidate).hostname or ""
    return candidate.strip(".")


def domain_is_allowed(url: str, allowed_domains: set[str] | None) -> bool:
    if not allowed_domains:
        return True
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    hostname = parsed.hostname.casefold().strip(".")
    return any(hostname == domain or hostname.endswith(f".{domain}") for domain in allowed_domains)


def _safe_image_url(value: Any) -> str | None:
    """Return a bounded public http(s) URL for a vendor thumbnail, else None."""
    if not isinstance(value, str) or not value.strip():
        return None
    candidate = value.strip()
    parsed = urlparse(candidate)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return None
    return candidate[:2_000]


# Query parameters that exist purely for campaign/click tracking. Two pages that
# differ only in these share the same content, so they must collapse to one
# deduplication key instead of surfacing as separate (duplicate) sources.
_TRACKING_QUERY_PARAMS = frozenset(
    {
        "gclid",
        "fbclid",
        "dclid",
        "msclkid",
        "yclid",
        "twclid",
        "igshid",
        "mc_cid",
        "mc_eid",
        "li_fat_id",
        "utm_source",
        "utm_medium",
        "utm_campaign",
        "utm_term",
        "utm_content",
        "utm_id",
        "utm_campaignid",
        "utm_source_platform",
    }
)


def normalize_result_url(value: str) -> str:
    """Collapse URL variants that point at the same page into one key.

    Case-folded scheme/host, default ports, trailing slashes, URL fragments and
    known tracking parameters are dropped; remaining query pairs are sorted so
    ``?a=1&b=2`` and ``?b=2&a=1`` match. Non-http(s) values fall back to the
    exact string so the key is still deterministic.
    """
    parsed = urlparse(value)
    scheme = (parsed.scheme or "").casefold()
    if scheme not in {"http", "https"} or not parsed.hostname:
        return value.casefold().strip()
    hostname = parsed.hostname.casefold().strip(".")
    try:
        port = parsed.port
    except ValueError:
        port = None
    if port in {80, 443}:
        port = None
    authority = hostname if port is None else f"{hostname}:{port}"
    path = (parsed.path or "/").rstrip("/") or "/"
    kept: list[str] = []
    for key, item in parse_qsl(parsed.query, keep_blank_values=True):
        if key.casefold() in _TRACKING_QUERY_PARAMS:
            continue
        kept.append(f"{key}={item}")
    query = "&".join(sorted(kept))
    return urlunparse((scheme, authority, path, "", query, ""))


def dedupe_search_results(results: list[SearchResult]) -> list[SearchResult]:
    """Drop duplicate pages, keeping the first (highest-ranked) occurrence.

    Search providers routinely return the same page twice — duplicated entries,
    engine merges, or tracking-parameter variants. Deduplicating here (before
    the list reaches the model and the source_list part) keeps citation indexes
    consistent: the model only ever sees the unique list it is asked to cite.
    """
    seen: set[str] = set()
    deduped: list[SearchResult] = []
    for result in results:
        key = normalize_result_url(result.url)
        if key in seen:
            continue
        seen.add(key)
        deduped.append(result)
    return deduped


class SearXNGSearchProvider:
    """SearXNG JSON search adapter for an explicitly configured instance."""

    remote_capability = True

    def __init__(
        self,
        *,
        provider_id: str,
        base_url: str,
        api_key: str | None = None,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 15.0,
        allow_private_bridge_urls: bool = False,
    ) -> None:
        self.provider_id = provider_id
        # Local import avoids a module cycle: fetch.py reuses domain_is_allowed
        # from this module while this constructor validates bridge egress.
        from app.providers.remote.fetch import validate_bridge_url

        self.base_url = validate_bridge_url(base_url, allow_private=allow_private_bridge_urls)
        self.api_key = api_key
        self.transport = transport
        self.timeout_seconds = timeout_seconds

    def search(
        self,
        query: str,
        max_results: int,
        *,
        allowed_domains: set[str] | None = None,
    ) -> list[SearchResult]:
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        try:
            with httpx.Client(
                headers=headers,
                timeout=self.timeout_seconds,
                transport=self.transport,
                follow_redirects=False,
            ) as client:
                response = client.get(
                    f"{self.base_url}/search",
                    params={"q": query, "format": "json"},
                )
        except httpx.TimeoutException as exc:
            raise SearchProviderTimeout("Search provider timed out") from exc
        except httpx.HTTPError as exc:
            raise SearchProviderError("Search provider request failed") from exc
        if not response.is_success:
            raise SearchProviderError(f"Search provider returned HTTP {response.status_code}")
        try:
            payload = response.json()
        except ValueError as exc:
            raise SearchProviderResponseError("Search provider returned non-JSON data") from exc
        raw_results = payload.get("results") if isinstance(payload, dict) else None
        if not isinstance(raw_results, list):
            raise SearchProviderResponseError("Search provider response has no results array")

        permitted_domains = {
            domain
            for value in (allowed_domains or set())
            if (domain := normalize_domain(value))
        }
        now = datetime.now(timezone.utc)
        results: list[SearchResult] = []
        for item in raw_results:
            if not isinstance(item, dict):
                continue
            title = item.get("title")
            url = item.get("url")
            snippet = item.get("content") or item.get("snippet") or ""
            if not isinstance(title, str) or not title.strip() or not isinstance(url, str):
                continue
            if not domain_is_allowed(url, permitted_domains):
                continue
            results.append(
                SearchResult(
                    title=title.strip()[:1_000],
                    url=url[:4_000],
                    snippet=str(snippet).strip()[:8_000],
                    source_type="web_search",
                    fetched_at=now,
                    image_url=_safe_image_url(
                        item.get("img_src")
                        or item.get("thumbnail_src")
                        or item.get("image_url")
                    ),
                )
            )
            if len(results) >= max_results:
                break
        return dedupe_search_results(results)

    def image_search(
        self,
        query: str,
        *,
        image_url: str | None = None,
        max_results: int | None = None,
    ) -> list[dict[str, Any]]:
        """Search public images through the configured SearXNG instance (categories=images)."""
        if image_url is not None:
            raise SearchProviderError(
                "SearXNG 免费图搜仅支持文搜图，不支持图搜图（image_url）。"
            )
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        limit = max(1, min(int(max_results or getattr(self, "max_results", 12) or 12), 20))
        try:
            with httpx.Client(
                headers=headers,
                timeout=self.timeout_seconds,
                transport=self.transport,
                follow_redirects=False,
            ) as client:
                response = client.get(
                    f"{self.base_url}/search",
                    params={"q": query, "categories": "images", "format": "json"},
                )
        except httpx.TimeoutException as exc:
            raise SearchProviderTimeout("Search provider timed out") from exc
        except httpx.HTTPError as exc:
            raise SearchProviderError("Search provider request failed") from exc
        if not response.is_success:
            raise SearchProviderError(f"Search provider returned HTTP {response.status_code}")
        try:
            payload = response.json()
        except ValueError as exc:
            raise SearchProviderResponseError("Search provider returned non-JSON data") from exc
        raw_results = payload.get("results") if isinstance(payload, dict) else None
        if not isinstance(raw_results, list):
            raise SearchProviderResponseError("Search provider response has no results array")

        seen: set[str] = set()
        results: list[dict[str, Any]] = []
        for item in raw_results:
            if not isinstance(item, dict):
                continue
            img_url = _safe_image_url(
                item.get("img_src") or item.get("image_url") or item.get("thumbnail_src")
            )
            if not img_url:
                continue
            dedupe_key = normalize_result_url(img_url)
            if dedupe_key in seen:
                continue
            seen.add(dedupe_key)
            thumb_url = _safe_image_url(item.get("thumbnail_src") or item.get("thumbnail"))
            source_url = _safe_image_url(item.get("url"))
            title = str(item.get("title") or item.get("content") or query or "SearXNG 图片").strip()[:1_000]
            caption = str(item.get("content") or "").strip()[:500]
            entry: dict[str, Any] = {
                "title": title,
                "url": img_url[:4_000],
                "provider": "searxng",
            }
            if caption:
                entry["caption"] = caption
            if source_url:
                entry["source_url"] = source_url[:4_000]
            if thumb_url:
                entry["thumbnail_url"] = thumb_url[:4_000]
            resolution = str(item.get("resolution") or "").strip()
            if "x" in resolution.lower():
                parts = resolution.lower().split("x", 1)
                if parts[0].strip().isdigit() and parts[1].strip().isdigit():
                    entry["width"] = int(parts[0].strip())
                    entry["height"] = int(parts[1].strip())
            if item.get("license"):
                entry["license"] = str(item.get("license"))[:200]
            if item.get("source"):
                entry["attribution"] = str(item.get("source"))[:500]
            results.append(entry)
            if len(results) >= limit:
                break
        return results

    def probe(self) -> dict[str, object]:
        results = self.search("LearnGraph provider capability check", 1)
        return {
            "capability": "search",
            "provider_type": "searxng",
            "result_count": len(results),
        }


_HOSTNAME = re.compile(r"[\w.-]+")
_SEARCHAPI_NO_RESULTS = "Google didn't return any results."
# Above this, only the local filter applies: Google ignores the tail of long queries.
_SEARCHAPI_MAX_SITE_OPERATORS = 20


def _searchapi_query(query: str, permitted_domains: set[str]) -> str:
    """Ask Google for the allowed domains; the local filter stays authoritative."""
    sites = sorted(domain for domain in permitted_domains if _HOSTNAME.fullmatch(domain))
    if not sites or len(sites) > _SEARCHAPI_MAX_SITE_OPERATORS:
        return query
    return f"{query} ({' OR '.join(f'site:{site}' for site in sites)})"


def _searchapi_rows(
    payload: dict[str, Any], permitted_domains: set[str]
) -> list[dict[str, Any]]:
    """Map SearchApi organic results and filter them by publisher site.

    Many links are ``google.com/goto`` redirects that hide the publisher, whose
    host SearchApi returns in ``domain``. Those rows are filtered by, and
    titled with, that host.
    """
    metadata = payload.get("search_metadata")
    if isinstance(metadata, dict) and metadata.get("status") not in {None, "Success"}:
        raise SearchProviderError("Search provider did not complete the search")
    error = payload.get("error")
    if error == _SEARCHAPI_NO_RESULTS:
        return []
    if error:
        raise SearchProviderError("Search provider reported an error")
    raw_results = payload.get("organic_results")
    if raw_results is None and isinstance(metadata, dict):
        return []
    if not isinstance(raw_results, list):
        raise SearchProviderResponseError("Search provider response has no results array")

    usable = False
    rows: list[dict[str, Any]] = []
    for item in raw_results:
        if not isinstance(item, dict):
            continue
        url = item.get("link")
        title = item.get("title")
        if not isinstance(url, str) or not isinstance(title, str) or not title.strip():
            continue
        try:
            parsed = urlparse(url)
            hostname = parsed.hostname
        except ValueError:
            continue
        if parsed.scheme not in {"http", "https"} or not hostname:
            continue
        usable = True
        site: str | None = None
        if hostname in {"google.com", "www.google.com"} and parsed.path == "/goto":
            domain = item.get("domain")
            candidate = normalize_domain(domain) if isinstance(domain, str) else ""
            site = candidate if _HOSTNAME.fullmatch(candidate) else None
            if site is None and permitted_domains:
                continue
        if not domain_is_allowed(f"https://{site}" if site else url, permitted_domains):
            continue
        rows.append(
            {
                "url": url,
                "title": f"{title.strip()} ({site})" if site else title,
                "snippet": item.get("snippet"),
                "image_url": item.get("thumbnail"),
                "site": site,
            }
        )
    if raw_results and not usable:
        raise SearchProviderResponseError("Search provider response has no usable results")
    return rows


class CloudSearchProvider:
    """Real HTTP adapters for the explicitly selected cloud search boundary."""

    remote_capability = True

    def __init__(
        self,
        *,
        provider_id: str,
        provider_type: str,
        base_url: str,
        api_key: str,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 15.0,
        allow_private_bridge_urls: bool = False,
    ) -> None:
        if provider_type not in {
            "tavily",
            "exa",
            "brave_search",
            "firecrawl_search",
            "searchapi",
            "tinyfish_search",
        }:
            raise ValueError("Unsupported cloud search provider type")
        if provider_type == "searchapi":
            api_key = api_key.strip()
            if not api_key or any(not "!" <= char <= "~" for char in api_key):
                raise ValueError("SearchApi API key must be printable ASCII without spaces")
        if provider_type == "tinyfish_search":
            api_key = api_key.strip()
            if not api_key or any(not "!" <= char <= "~" for char in api_key):
                raise ValueError("TinyFish API key must be printable ASCII without spaces")
        self.provider_id = provider_id
        self.provider_type = provider_type
        # Local import avoids a module cycle; see SearXNGSearchProvider above.
        from app.providers.remote.fetch import validate_bridge_url

        self.base_url = validate_bridge_url(base_url, allow_private=allow_private_bridge_urls)
        self.api_key = api_key
        self.transport = transport
        self.timeout_seconds = timeout_seconds

    def _request(self, query: str, max_results: int, permitted_domains: set[str]) -> object:
        headers = {"Accept": "application/json"}
        method = "POST"
        url: str | httpx.URL = f"{self.base_url}/search"
        params: dict[str, Any] | None = None
        body: dict[str, Any] | None = {"query": query}
        if self.provider_type == "tavily":
            headers["Authorization"] = f"Bearer {self.api_key}"
            body.update({"max_results": max_results, "include_answer": False})
        elif self.provider_type == "exa":
            headers["x-api-key"] = self.api_key
            body.update({"numResults": max_results, "contents": {"text": {"maxCharacters": 8_000}}})
        elif self.provider_type == "brave_search":
            method = "GET"
            url = f"{self.base_url}/res/v1/web/search"
            headers["X-Subscription-Token"] = self.api_key
            params = {"q": query, "count": max_results}
            body = None
        elif self.provider_type == "searchapi":
            # One page holds up to 10 results; search() trims to max_results.
            method = "GET"
            base = httpx.URL(self.base_url)
            url = base.copy_with(path=f"{base.path.rstrip('/')}/api/v1/search").copy_merge_params(
                {"engine": "google", "q": _searchapi_query(query, permitted_domains)}
            )
            headers["Authorization"] = f"Bearer {self.api_key}"
            body = None
        elif self.provider_type == "tinyfish_search":
            # No count parameter: the result loop below caps the list.
            method = "GET"
            url = f"{self.base_url}/"
            headers["X-API-Key"] = self.api_key
            headers["X-TF-Client-Name"] = "learngraph"
            params = {"query": query}
            body = None
        else:
            # Firecrawl removed /v1/search; v2 returns web results under data.web.
            url = f"{self.base_url}/v2/search"
            headers["Authorization"] = f"Bearer {self.api_key}"
            body.update({"limit": max_results})
        try:
            with httpx.Client(
                headers=headers,
                timeout=self.timeout_seconds,
                transport=self.transport,
                follow_redirects=False,
            ) as client:
                response = client.request(method, url, params=params, json=body)
        except httpx.TimeoutException as exc:
            raise SearchProviderTimeout("Search provider timed out") from exc
        except httpx.HTTPError as exc:
            raise SearchProviderError("Search provider request failed") from exc
        if not response.is_success:
            raise SearchProviderError(f"Search provider returned HTTP {response.status_code}")
        try:
            return response.json()
        except ValueError as exc:
            raise SearchProviderResponseError("Search provider returned non-JSON data") from exc

    def search(
        self,
        query: str,
        max_results: int,
        *,
        allowed_domains: set[str] | None = None,
    ) -> list[SearchResult]:
        permitted_domains = {
            domain
            for value in (allowed_domains or set())
            if (domain := normalize_domain(value))
        }
        payload = self._request(query, max_results, permitted_domains)
        if not isinstance(payload, dict):
            raise SearchProviderResponseError("Search provider response must be an object")
        if self.provider_type == "brave_search":
            web = payload.get("web")
            raw_results = web.get("results") if isinstance(web, dict) else None
        elif self.provider_type == "firecrawl_search":
            raw_results = payload.get("data")
            if isinstance(raw_results, dict):
                web_results = raw_results.get("web")
                raw_results = raw_results.get("results") if web_results is None else web_results
        elif self.provider_type == "searchapi":
            raw_results = _searchapi_rows(payload, permitted_domains)
        else:
            raw_results = payload.get("results")
        if not isinstance(raw_results, list):
            raise SearchProviderResponseError("Search provider response has no results array")
        now = datetime.now(timezone.utc)
        results: list[SearchResult] = []
        for item in raw_results:
            if not isinstance(item, dict):
                continue
            url = item.get("url")
            title = item.get("title") or item.get("name")
            snippet = (
                item.get("content")
                or item.get("text")
                or item.get("description")
                or item.get("snippet")
                or ""
            )
            if not isinstance(url, str) or not isinstance(title, str) or not title.strip():
                continue
            # SearchApi rows were already filtered by publisher site above.
            is_searchapi = self.provider_type == "searchapi"
            if not is_searchapi and not domain_is_allowed(url, permitted_domains):
                continue
            results.append(
                SearchResult(
                    title=title.strip()[:1_000],
                    url=url[:4_000],
                    snippet=str(snippet).strip()[:8_000],
                    source_type=f"{self.provider_type}_web_search",
                    fetched_at=now,
                    site=item.get("site") if is_searchapi else None,
                    image_url=_safe_image_url(
                        item.get("image_url")
                        or (
                            item.get("thumbnail", {}).get("src")
                            if isinstance(item.get("thumbnail"), dict)
                            else None
                        )
                        or (
                            (item.get("meta") or {}).get("image")
                            if isinstance(item.get("meta"), dict)
                            else None
                        )
                    ),
                )
            )
            if len(results) >= max_results:
                break
        return dedupe_search_results(results)

    def probe(self) -> dict[str, object]:
        results = self.search("LearnGraph provider capability check", 1)
        return {
            "capability": "search",
            "provider_type": self.provider_type,
            "result_count": len(results),
        }


class WebRouterSearchProvider:
    """Keyless web search through the WebRouter library, run in-process.

    WebRouter is created with ``use_environment=False``: it reads no provider
    keys or settings from the environment, and searches its keyless providers.
    """

    remote_capability = True
    provider_type = "webrouter"

    def __init__(self, *, provider_id: str, timeout_seconds: float = 15.0) -> None:
        self.provider_id = provider_id
        self.timeout_seconds = timeout_seconds

    def search(
        self,
        query: str,
        max_results: int,
        *,
        allowed_domains: set[str] | None = None,
    ) -> list[SearchResult]:
        from web_router import (
            BudgetExceededError,
            DeadlineExceededError,
            ProviderError,
            WebRouter,
            WebRouterError,
        )

        permitted_domains = {
            domain
            for value in (allowed_domains or set())
            if (domain := normalize_domain(value))
        }
        try:
            with WebRouter(use_environment=False) as router:
                response = router.search(
                    query,
                    max_results=max_results,
                    include_domains=sorted(permitted_domains) or None,
                    timeout=self.timeout_seconds,
                    data_apis=False,
                )
        except (BudgetExceededError, DeadlineExceededError) as exc:
            # This adapter only sets a time budget, which can expire before dispatch.
            raise SearchProviderTimeout("Search provider timed out") from exc
        except ProviderError as exc:
            if exc.kind == "timeout":
                raise SearchProviderTimeout("Search provider timed out") from exc
            raise SearchProviderError("Search provider request failed") from exc
        except WebRouterError as exc:
            raise SearchProviderError("Search provider request failed") from exc

        now = datetime.now(timezone.utc)
        results: list[SearchResult] = []
        for item in response.results:
            title = item.title
            url = item.url
            if not isinstance(title, str) or not title.strip() or not isinstance(url, str):
                continue
            if urlparse(url).scheme not in {"http", "https"}:
                continue
            if not domain_is_allowed(url, permitted_domains):
                continue
            results.append(
                SearchResult(
                    title=title.strip()[:1_000],
                    url=url[:4_000],
                    snippet=str(item.description or "").strip()[:8_000],
                    source_type="webrouter_web_search",
                    fetched_at=now,
                )
            )
            if len(results) >= max_results:
                break
        return dedupe_search_results(results)

    def probe(self) -> dict[str, object]:
        results = self.search("LearnGraph provider capability check", 1)
        return {
            "capability": "search",
            "provider_type": self.provider_type,
            "result_count": len(results),
        }


class UnavailableSearchProvider:
    """Keeps a broken explicit configuration visible instead of returning fixtures."""

    remote_capability = True
    available = False

    def __init__(self, provider_id: str, reason: str) -> None:
        self.provider_id = provider_id
        self.reason = reason

    def search(
        self,
        query: str,
        max_results: int,
        *,
        allowed_domains: set[str] | None = None,
    ) -> list[SearchResult]:
        del query, max_results, allowed_domains
        raise SearchProviderError(self.reason)

    def probe(self) -> dict[str, object]:
        raise SearchProviderError(self.reason)
