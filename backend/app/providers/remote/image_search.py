from __future__ import annotations

from typing import Any
from contextlib import contextmanager, nullcontext
from threading import Lock
import copy
import re
import time

import httpx

from app.providers.remote.search import (
    SearchProviderError,
    SearchProviderResponseError,
    SearchProviderTimeout,
    normalize_result_url,
)

_HTML_TAG_RE = re.compile(r"<[^>]+>")


def _strip_html(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(_HTML_TAG_RE.sub(" ", value).split())


def extract_openai_responses_image_results(payload: Any, *, query: str = "") -> list[dict[str, Any]]:
    """Extract normalized image_result items from OpenAI Responses web_search_call objects.

    Accepts a single ``web_search_call`` item, a full ``response`` object, or a
    ``results`` list so streaming ``response.output_item.done`` and terminal
    ``response.completed`` share one parser.
    """
    calls: list[dict[str, Any]] = []
    if isinstance(payload, dict):
        if payload.get("type") == "web_search_call":
            calls.append(payload)
        elif isinstance(payload.get("output"), list):
            calls.extend(
                item for item in payload["output"]
                if isinstance(item, dict) and item.get("type") == "web_search_call"
            )
        elif isinstance(payload.get("results"), list):
            calls.append(payload)
    elif isinstance(payload, list):
        calls.extend(
            item for item in payload
            if isinstance(item, dict) and item.get("type") == "web_search_call"
        )

    seen: set[str] = set()
    extracted: list[dict[str, Any]] = []
    for call in calls:
        action = call.get("action") if isinstance(call.get("action"), dict) else {}
        call_query = str(action.get("query") or query or "").strip()[:200]
        raw_results = call.get("results")
        if not isinstance(raw_results, list):
            continue
        for raw in raw_results:
            if not isinstance(raw, dict):
                continue
            if raw.get("type") not in {"image_result", "image"}:
                continue
            image_url = raw.get("image_url") or raw.get("url")
            if not isinstance(image_url, str) or not image_url.startswith(("http://", "https://")):
                continue
            key = normalize_result_url(image_url)
            if key in seen:
                continue
            seen.add(key)
            caption = str(raw.get("caption") or raw.get("title") or "").strip()[:500]
            entry: dict[str, Any] = {
                "title": caption or call_query or "OpenAI 图片搜索",
                "caption": caption,
                "url": image_url[:4_000],
                "provider": "openai_responses",
                "query": call_query,
            }
            thumb = raw.get("thumbnail_url")
            if isinstance(thumb, str) and thumb.startswith(("http://", "https://")):
                entry["thumbnail_url"] = thumb[:4_000]
            source = raw.get("source_website_url") or raw.get("source_url")
            if isinstance(source, str) and source.startswith(("http://", "https://")):
                entry["source_url"] = source[:4_000]
            for dim in ("width", "height"):
                val = raw.get(dim)
                if isinstance(val, int) and not isinstance(val, bool) and val > 0:
                    entry[dim] = val
            extracted.append(entry)
    return extracted


class ImageSearchProvider:
    """统一 REST 文搜图 lane：SearXNG / Wikimedia Commons / OpenAI Responses / Tavily / Openverse / Pexels / Pixabay。

    与 qwen_image_search（Responses API 双模式）不同，这些供应商只支持
    文搜图（text）：文本描述 → 公网图片 URL。传入 ``image_url`` 时抛出
    ``SearchProviderError``，由 Agent 运行时转成明确的错误提示。
    """

    remote_capability = True
    supports_reverse_image = False

    _SUPPORTED_TYPES = frozenset(
        {
            "searxng_image_search",
            "wikimedia_commons_image_search",
            "openai_responses_image_search",
            "tavily_image_search",
            "openverse_image_search",
            "pexels_image_search",
            "pixabay_image_search",
        }
    )

    def __init__(
        self,
        *,
        provider_id: str,
        provider_type: str,
        base_url: str,
        api_key: str | None = None,
        extra_headers: dict[str, str] | None = None,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 30.0,
        max_results: int = 12,
        model_id: str | None = None,
        allow_private_bridge_urls: bool = False,
    ) -> None:
        if provider_type not in self._SUPPORTED_TYPES:
            raise ValueError("Unsupported image search provider type")
        self.provider_id = provider_id
        self.provider_type = provider_type
        if provider_type == "searxng_image_search":
            from app.providers.remote.fetch import validate_bridge_url

            self.base_url = validate_bridge_url(base_url, allow_private=allow_private_bridge_urls)
        else:
            self.base_url = (base_url or "").rstrip("/")
        self.api_key = (api_key or "").strip()
        self.extra_headers = dict(extra_headers or {})
        self.transport = transport
        self.timeout_seconds = timeout_seconds
        self.max_results = max(1, min(int(max_results), 20))
        self.model_id = (model_id or "").strip()
        self.allow_private_bridge_urls = allow_private_bridge_urls
        # Shallow resource copies share this provider-scoped pool. A parent
        # job and every active query hold leases; late work cannot use a closed
        # client. Nothing is shared across provider configurations/workspaces.
        self._resource_http_state = {"lock": Lock(), "client": None, "users": 0}

    @contextmanager
    def resource_http_session(self):
        state = self._resource_http_state
        with state["lock"]:
            if state["client"] is None:
                # The bounded rich-image query executor has eight workers.
                # A provider is shared by several image nodes, each of which
                # may hedge a slow query. Two connections starve those other
                # nodes before their metadata request can even be sent.
                state["client"] = httpx.Client(transport=self.transport, follow_redirects=True,
                    limits=httpx.Limits(max_connections=8, max_keepalive_connections=8))
            client = state["client"]
            state["users"] += 1
        try:
            yield client
        finally:
            with state["lock"]:
                state["users"] -= 1
                if not state["users"]:
                    state["client"] = None
                    client.close()

    # ------------------------------------------------------------------
    # Public lane entry point (duck-typed by agent_runtime._search_images)
    # ------------------------------------------------------------------

    def image_search(
        self,
        query: str,
        *,
        image_url: str | None = None,
    ) -> list[dict[str, Any]]:
        if image_url is not None:
            raise SearchProviderError(
                "该文搜图供应商不支持图搜图（image_url）；"
                "请改用支持双模式的 qwen_image_search 或后续接入的图搜图供应商"
            )
        if self.provider_type == "searxng_image_search":
            return self._search_searxng(query)
        if self.provider_type == "wikimedia_commons_image_search":
            return self._search_wikimedia_commons(query)
        if self.provider_type == "openai_responses_image_search":
            return self._search_openai_responses(query)
        if self.provider_type == "tavily_image_search":
            return self._search_tavily(query)
        if self.provider_type == "openverse_image_search":
            return self._search_openverse(query)
        if self.provider_type == "pexels_image_search":
            return self._search_pexels(query)
        return self._search_pixabay(query)

    def probe(self) -> dict[str, object]:
        try:
            results = self.image_search("LearnGraph provider capability check")
            count = len(results)
        except SearchProviderError:
            count = 0
        return {
            "capability": "image_search",
            "provider_type": self.provider_type,
            "result_count": count,
        }

    # ------------------------------------------------------------------
    # HTTP plumbing
    # ------------------------------------------------------------------

    def _headers(self, **overrides: str) -> dict[str, str]:
        """Compose outbound headers; custom headers cannot smuggle credentials."""
        headers: dict[str, str] = {"Accept": "application/json"}
        for raw_key, raw_value in self.extra_headers.items():
            key = str(raw_key).strip()
            value = str(raw_value).strip()
            if not key or not value:
                continue
            if key.casefold() in {"authorization", "x-api-key", "api-key"}:
                continue
            headers[key] = value
        headers.update(overrides)
        return headers

    def _get_json(self, url: str, *, params: dict[str, Any] | None = None, headers: dict[str, str] | None = None) -> Any:
        progress = getattr(self, "resource_progress", None)
        timeout = self.timeout_seconds
        deadline = getattr(self, "resource_deadline", None)
        if deadline is not None:
            timeout = min(timeout, deadline - time.monotonic())
            if timeout <= 0:
                raise SearchProviderTimeout("Image resource deadline exceeded")
        try:
            if progress is not None:
                progress["phase"] = "search_client"
            with (nullcontext(self.resource_http_client) if getattr(self, "resource_http_client", None) is not None else httpx.Client(
                timeout=timeout,
                transport=self.transport,
                follow_redirects=True,
            )) as client:
                # Constructing a TLS client also takes time; never issue a
                # request with a deadline calculated before that work.
                if deadline is not None:
                    timeout = min(timeout, deadline - time.monotonic())
                    if timeout <= 0:
                        raise SearchProviderTimeout("Image resource deadline exceeded")
                if progress is not None:
                    progress["phase"] = "search_request"
                # Optional hedged queries must not occupy the whole response
                # budget waiting behind active primary requests in the pool.
                request_timeout = httpx.Timeout(timeout, pool=min(1.0, timeout)) if getattr(self, "resource_http_client", None) is not None else timeout
                response = client.get(url, params=params, headers=headers, timeout=request_timeout)
        except httpx.TimeoutException as exc:
            if progress is not None:
                progress["last_error"] = type(exc).__name__
            raise SearchProviderTimeout("Image search provider timed out") from exc
        except httpx.HTTPError as exc:
            if progress is not None:
                progress["last_error"] = type(exc).__name__
            raise SearchProviderError("Image search provider request failed") from exc
        if not response.is_success:
            if progress is not None:
                progress["last_error"] = f"HTTP{response.status_code}"
            error = SearchProviderError(
                f"Image search provider returned HTTP {response.status_code}"
            )
            error.status_code = response.status_code
            error.retry_after = response.headers.get("retry-after", "")
            raise error
        try:
            return response.json()
        except ValueError as exc:
            raise SearchProviderResponseError(
                "Image search provider returned non-JSON data"
            ) from exc

    def _post_json(self, url: str, *, json: dict[str, Any], headers: dict[str, str] | None = None) -> Any:
        try:
            with httpx.Client(
                headers=headers,
                timeout=self.timeout_seconds,
                transport=self.transport,
                follow_redirects=False,
            ) as client:
                response = client.post(url, json=json)
        except httpx.TimeoutException as exc:
            raise SearchProviderTimeout("Image search provider timed out") from exc
        except httpx.HTTPError as exc:
            raise SearchProviderError("Image search provider request failed") from exc
        if not response.is_success:
            raise SearchProviderError(
                f"Image search provider returned HTTP {response.status_code}"
            )
        try:
            return response.json()
        except ValueError as exc:
            raise SearchProviderResponseError(
                "Image search provider returned non-JSON data"
            ) from exc

    @staticmethod
    def _image_item(*, title: Any, url: Any, source_url: Any = None, thumbnail_url: Any = None) -> dict[str, str]:
        item: dict[str, str] = {
            "title": str(title or "")[:1_000],
            "url": str(url or "")[:4_000],
        }
        if source_url:
            item["source_url"] = str(source_url)[:4_000]
        if thumbnail_url:
            item["thumbnail_url"] = str(thumbnail_url)[:4_000]
        return item

    # ------------------------------------------------------------------
    # Vendors
    # ------------------------------------------------------------------

    def _search_searxng(self, query: str) -> list[dict[str, Any]]:
        headers = self._headers()
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        payload = self._get_json(
            f"{self.base_url}/search",
            headers=headers,
            params={"q": query, "categories": "images", "format": "json"},
        )
        if not isinstance(payload, dict):
            raise SearchProviderResponseError("SearXNG image search response must be an object")
        raw_results = payload.get("results")
        if not isinstance(raw_results, list):
            return []
        seen: set[str] = set()
        results: list[dict[str, Any]] = []
        for raw in raw_results:
            if not isinstance(raw, dict):
                continue
            url = raw.get("img_src") or raw.get("image_url") or raw.get("thumbnail_src")
            if not isinstance(url, str) or not url.startswith(("http://", "https://")):
                continue
            key = normalize_result_url(url)
            if key in seen:
                continue
            seen.add(key)
            item: dict[str, Any] = self._image_item(
                title=raw.get("title") or raw.get("content") or query or "SearXNG 图片",
                url=url,
                source_url=raw.get("url"),
                thumbnail_url=raw.get("thumbnail_src") or raw.get("thumbnail"),
            )
            item["provider"] = "searxng"
            if raw.get("content"):
                item["caption"] = str(raw["content"]).strip()[:500]
            resolution = str(raw.get("resolution") or "").strip()
            if "x" in resolution.lower():
                parts = resolution.lower().split("x", 1)
                if parts[0].strip().isdigit() and parts[1].strip().isdigit():
                    item["width"] = int(parts[0].strip())
                    item["height"] = int(parts[1].strip())
            if raw.get("license"):
                item["license"] = str(raw["license"])[:200]
            if raw.get("source"):
                item["attribution"] = str(raw["source"])[:500]
            results.append(item)
            if len(results) >= self.max_results:
                break
        return results

    def _search_wikimedia_commons(self, query: str) -> list[dict[str, Any]]:
        payload = self._get_json(
            f"{self.base_url}/w/api.php",
            headers=self._headers(**{"User-Agent": "LearnGraph-ImageSearch/1.0 (https://github.com/LearnGraph)"}),
            params={
                "action": "query",
                "generator": "search",
                "gsrnamespace": "6",
                "gsrsearch": query,
                "gsrlimit": str(min(self.max_results, 20)),
                "prop": "imageinfo",
                "iiprop": "url|size|extmetadata|mime",
                "iiurlwidth": "960",
                "format": "json",
            },
        )
        if not isinstance(payload, dict):
            raise SearchProviderResponseError("Wikimedia Commons response must be an object")
        pages = (payload.get("query") or {}).get("pages") if isinstance(payload.get("query"), dict) else None
        if not isinstance(pages, dict):
            return []
        ordered_pages = sorted(
            (page for page in pages.values() if isinstance(page, dict)),
            key=lambda p: int(p.get("index", 9999)) if isinstance(p.get("index"), int) else 9999,
        )
        seen: set[str] = set()
        results: list[dict[str, Any]] = []
        for page in ordered_pages:
            infos = page.get("imageinfo")
            if not isinstance(infos, list) or not infos or not isinstance(infos[0], dict):
                continue
            info = infos[0]
            mime = str(info.get("mime") or "").casefold()
            if mime and mime not in {"image/jpeg", "image/png", "image/webp"}:
                continue
            url = info.get("url")
            if not isinstance(url, str) or not url.startswith(("http://", "https://")):
                continue
            key = normalize_result_url(url)
            if key in seen:
                continue
            seen.add(key)
            meta = info.get("extmetadata") if isinstance(info.get("extmetadata"), dict) else {}
            license_name = _strip_html((meta.get("LicenseShortName") or {}).get("value"))
            artist = _strip_html((meta.get("Artist") or {}).get("value"))
            desc = _strip_html((meta.get("ImageDescription") or {}).get("value"))
            raw_title = str(page.get("title") or "").removeprefix("File:").rsplit(".", 1)[0].strip()
            item: dict[str, Any] = self._image_item(
                title=raw_title or desc or "Wikimedia Commons 图片",
                url=url,
                source_url=info.get("descriptionurl") or url,
                thumbnail_url=info.get("thumburl") or url,
            )
            item["provider"] = "wikimedia_commons"
            if desc:
                item["caption"] = desc[:500]
            if license_name:
                item["license"] = license_name[:200]
            attribution = " · ".join(part for part in (artist[:120], license_name[:120]) if part)
            if attribution:
                item["attribution"] = attribution
            for dim in ("width", "height"):
                val = info.get(dim)
                if isinstance(val, int) and val > 0:
                    item[dim] = val
            results.append(item)
            if len(results) >= self.max_results:
                break
        return results

    def _search_openai_responses(self, query: str) -> list[dict[str, Any]]:
        if not self.api_key:
            raise SearchProviderError("OpenAI Responses image search requires an API key")
        if not self.model_id:
            raise SearchProviderError("OpenAI Responses image search requires a configured model")
        model_id = self.model_id
        payload = self._post_json(
            f"{self.base_url}/responses",
            headers=self._headers(Authorization=f"Bearer {self.api_key}"),
            json={
                "model": model_id,
                "input": f"Search for real public images matching: {query}",
                "store": False,
                "tools": [
                    {
                        "type": "web_search",
                        "search_content_types": ["image"],
                        "image_settings": {
                            "max_results": min(self.max_results, 8),
                            "caption": True,
                        },
                    }
                ],
                "tool_choice": "required",
                "include": ["web_search_call.results"],
            },
        )
        return extract_openai_responses_image_results(payload, query=query)[: self.max_results]

    def _search_tavily(self, query: str) -> list[dict[str, str]]:
        if not self.api_key:
            raise SearchProviderError("Tavily image search requires an API key")
        payload = self._post_json(
            f"{self.base_url}/search",
            headers=self._headers(Authorization=f"Bearer {self.api_key}"),
            json={
                "query": query,
                "include_images": True,
                "include_image_descriptions": True,
                "max_results": self.max_results,
                "search_depth": "basic",
            },
        )
        if not isinstance(payload, dict):
            raise SearchProviderResponseError("Tavily image search response must be an object")
        raw_images = payload.get("images")
        if not isinstance(raw_images, list):
            return []
        results: list[dict[str, str]] = []
        for raw in raw_images:
            if not isinstance(raw, dict):
                continue
            url = raw.get("url")
            if not isinstance(url, str) or not url.startswith(("http://", "https://")):
                continue
            results.append(
                self._image_item(
                    title=raw.get("description") or raw.get("title") or "Tavily 图片",
                    url=url,
                    source_url=raw.get("url"),
                )
            )
            if len(results) >= self.max_results:
                break
        return results

    def _search_openverse(self, query: str) -> list[dict[str, str]]:
        # Illustrative resources prefer a catalogued Commons file to a personal
        # journal's broad description tags. Normal explicit image search keeps
        # the configured provider behavior. No topic or image is hard-coded.
        params = {"q": query, "page_size": min(self.max_results, 20)}
        payload = self._get_json(
            f"{self.base_url}/v1/images/",
            headers=self._headers(),
            # Openverse's Commons records commonly have category=null. A
            # photograph filter silently removes actual photographs, causing
            # an unnecessary second request and a less specific stock hit.
            params={**params, **({"source": "wikimedia"} if getattr(self, "prefer_catalogued_images", False) else {})},
        )
        if (getattr(self, "prefer_catalogued_images", False) and isinstance(payload, dict)
                and payload.get("results") == []):
            payload = self._get_json(f"{self.base_url}/v1/images/", headers=self._headers(), params=params)
        if not isinstance(payload, dict):
            raise SearchProviderResponseError("Openverse image search response must be an object")
        raw_results = payload.get("results")
        if not isinstance(raw_results, list):
            return []
        results: list[dict[str, str]] = []
        for raw in raw_results:
            if not isinstance(raw, dict):
                continue
            url = raw.get("url")
            if not isinstance(url, str) or not url.startswith(("http://", "https://")):
                continue
            item = self._image_item(title=raw.get("title") or "Openverse 图片", url=url,
                source_url=raw.get("foreign_landing_url"), thumbnail_url=raw.get("thumbnail"))
            license_name = str(raw.get("license") or "").upper()
            if license_name and license_name != "CC0":
                license_name = "CC " + license_name
            item["attribution"] = " · ".join(str(value).strip() for value in
                (raw.get("creator"), " ".join(value for value in (license_name, str(raw.get("license_version") or "")) if value)) if value)
            results.append(item)
            if len(results) >= self.max_results:
                break
        return results

    def _search_pexels(self, query: str) -> list[dict[str, str]]:
        if not self.api_key:
            raise SearchProviderError("Pexels image search requires an API key")
        payload = self._get_json(
            f"{self.base_url}/v1/search",
            headers=self._headers(Authorization=self.api_key),
            params={"query": query, "per_page": min(self.max_results, 20)},
        )
        if not isinstance(payload, dict):
            raise SearchProviderResponseError("Pexels image search response must be an object")
        raw_photos = payload.get("photos")
        if not isinstance(raw_photos, list):
            return []
        results: list[dict[str, str]] = []
        for raw in raw_photos:
            if not isinstance(raw, dict):
                continue
            src = raw.get("src")
            image_url = (
                (src.get("large2x") if isinstance(src, dict) else None)
                or (src.get("original") if isinstance(src, dict) else None)
                or raw.get("url")
            )
            if not isinstance(image_url, str) or not image_url.startswith(("http://", "https://")):
                continue
            results.append(
                self._image_item(
                    title=raw.get("alt") or "Pexels 图片",
                    url=image_url,
                    source_url=raw.get("url"),
                    thumbnail_url=(src.get("medium") if isinstance(src, dict) else None),
                )
            )
            if len(results) >= self.max_results:
                break
        return results

    def _search_pixabay(self, query: str) -> list[dict[str, str]]:
        if not self.api_key:
            raise SearchProviderError("Pixabay image search requires an API key")
        payload = self._get_json(
            f"{self.base_url}/",
            headers=self._headers(),
            params={
                "key": self.api_key,
                "q": query,
                "image_type": "photo",
                "per_page": min(self.max_results, 20),
                "safesearch": "true",
                "min_width": 200,
            },
        )
        if not isinstance(payload, dict):
            raise SearchProviderResponseError("Pixabay image search response must be an object")
        raw_hits = payload.get("hits")
        if not isinstance(raw_hits, list):
            return []
        results: list[dict[str, str]] = []
        for raw in raw_hits:
            if not isinstance(raw, dict):
                continue
            image_url = raw.get("largeImageURL") or raw.get("webformatURL") or raw.get("imageURL")
            if not isinstance(image_url, str) or not image_url.startswith(("http://", "https://")):
                continue
            results.append(
                self._image_item(
                    title=raw.get("tags") or "Pixabay 图片",
                    url=image_url,
                    source_url=raw.get("pageURL"),
                    thumbnail_url=raw.get("webformatURL"),
                )
            )
            if len(results) >= self.max_results:
                break
        return results


class ImageSearchRouter:
    """Unified ImageSearchProvider router with capability detection, free-first routing, and fallback.

    Routes queries across ordered lanes (e.g., SearXNG free default -> configured
    REST/Qwen/Responses provider -> Wikimedia Commons open-license fallback) and
    checks an optional turn-scoped MediaResourceRegistry first so images already
    obtained in the same task are reused without redundant upstream searches.
    """

    remote_capability = True

    def __init__(
        self,
        lanes: list[Any],
        *,
        provider_id: str = "image-search-router",
        registry: Any | None = None,
    ) -> None:
        self.lanes = [lane for lane in lanes if lane is not None and callable(getattr(lane, "image_search", None))]
        self.provider_id = (
            self.lanes[0].provider_id
            if self.lanes and hasattr(self.lanes[0], "provider_id")
            else provider_id
        )
        self.provider_type = "image_search_router"
        self.registry = registry
        self.supports_reverse_image = any(
            bool(getattr(lane, "supports_reverse_image", False)) for lane in self.lanes
        )
        self.last_lane_provider_type: str = ""
        self.timeout_seconds = max(
            (float(getattr(lane, "timeout_seconds", 15.0)) for lane in self.lanes),
            default=15.0,
        )
        self.max_results = max(
            (int(getattr(lane, "max_results", 12)) for lane in self.lanes),
            default=12,
        )

    def image_search(
        self,
        query: str,
        *,
        image_url: str | None = None,
    ) -> list[dict[str, Any]]:
        if image_url is None and self.registry is not None:
            reused = self.registry.find_by_query(query, limit=self.max_results)
            if reused:
                self.last_lane_provider_type = reused[0].provider or "registry_cache"
                return [res.to_search_candidate() for res in reused]

        last_error: Exception | None = None
        for configured_lane in self.lanes:
            if image_url is not None and not getattr(configured_lane, "supports_reverse_image", False):
                continue
            lane = copy.copy(configured_lane)
            deadline = getattr(self, "resource_deadline", None)
            if deadline is not None and deadline <= time.monotonic():
                break
            try:
                if deadline is not None:
                    lane.resource_deadline = deadline
                if hasattr(lane, "timeout_seconds"):
                    remaining = deadline - time.monotonic() if deadline is not None else self.timeout_seconds
                    lane.timeout_seconds = min(float(lane.timeout_seconds), float(self.timeout_seconds), max(0.01, remaining))
                results = lane.image_search(query, image_url=image_url)
            except (SearchProviderError, httpx.HTTPError) as exc:
                last_error = exc
                continue
            if results:
                self.last_lane_provider_type = str(getattr(lane, "provider_type", type(lane).__name__))
                if self.registry is not None and image_url is None:
                    self.registry.register_many(results, query=query, provider=self.last_lane_provider_type)
                return results
        if last_error is not None:
            raise last_error
        return []
