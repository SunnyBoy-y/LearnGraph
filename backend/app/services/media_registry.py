"""Unified Media Resource Registry for internet image search and ImageBlock.

Tracks image identity, provenance, dimensions, licensing, availability, URL
deduplication, and optional perceptual hash (dHash) deduplication across a turn
without unconditionally downloading every search candidate.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass
import hashlib
from io import BytesIO
from threading import Lock
from typing import Any, Literal
from urllib.parse import urlsplit

from PIL import Image, UnidentifiedImageError

from app.providers.remote.fetch import UnsafeFetchURL, require_public_http_url
from app.providers.remote.search import normalize_result_url

MediaStatus = Literal["pending", "ready", "failed", "unavailable"]

# 64-bit difference hash Hamming distance threshold for near-duplicate photos.
DEFAULT_DHASH_THRESHOLD = 6


def compute_image_dhash(data: bytes) -> tuple[int | None, int | None, int | None]:
    """Compute (64-bit dHash, width, height) from validated raster image bytes."""
    if not data:
        return None, None, None
    try:
        with Image.open(BytesIO(data)) as img:
            width, height = img.size
            gray = img.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
            pixels = list(gray.getdata())
    except (UnidentifiedImageError, OSError, ValueError):
        return None, None, None
    bits = 0
    for row in range(8):
        offset = row * 9
        for col in range(8):
            bits = (bits << 1) | (1 if pixels[offset + col] > pixels[offset + col + 1] else 0)
    return bits, int(width), int(height)


def hamming_distance(a: int, b: int) -> int:
    return (a ^ b).bit_count()


def make_image_id(normalized_url: str) -> str:
    digest = hashlib.sha256(normalized_url.encode("utf-8")).hexdigest()[:12]
    return f"img_{digest}"


def is_safe_public_image_url(
    value: Any,
    allowed_domains: set[str] | None = None,
    *,
    validator: Any | None = None,
) -> str | None:
    """Validate that value is a public credential-free HTTPS raster image URL."""
    if not isinstance(value, str):
        return None
    candidate = value.strip()
    if not candidate or len(candidate) > 2000:
        return None
    try:
        parsed = urlsplit(candidate)
        if (parsed.scheme != "https" or parsed.username or parsed.password or parsed.port
                or "." not in (parsed.hostname or "") or parsed.path.lower().endswith(".svg")):
            return None
        check = validator if callable(validator) else require_public_http_url
        check(candidate, allowed_domains or set())
    except (UnsafeFetchURL, ValueError):
        return None
    return candidate


def _optional_positive_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value > 0:
        return min(value, 100_000)
    if isinstance(value, str) and value.strip().isdigit():
        parsed = int(value.strip())
        return min(parsed, 100_000) if parsed > 0 else None
    return None


@dataclass
class MediaResource:
    image_id: str
    image_url: str
    thumbnail_url: str = ""
    source_url: str = ""
    title: str = ""
    caption: str = ""
    width: int | None = None
    height: int | None = None
    query: str = ""
    provider: str = ""
    license: str = ""
    attribution: str = ""
    status: MediaStatus = "pending"
    file_id: str | None = None
    dhash: int | None = None

    def to_media_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "image_id": self.image_id,
            "url": self.image_url,
            "thumbnail_url": self.thumbnail_url,
            "source_url": self.source_url,
            "title": self.title[:500],
            "caption": self.caption[:500],
            "attribution": self.attribution[:500],
            "provider": self.provider[:80],
            "license": self.license[:200],
            "query": self.query[:200],
            "status": self.status,
        }
        if self.file_id:
            payload["file_id"] = self.file_id
        if self.width is not None:
            payload["width"] = self.width
        if self.height is not None:
            payload["height"] = self.height
        return payload

    def to_search_candidate(self) -> dict[str, Any]:
        item: dict[str, Any] = {
            "image_id": self.image_id,
            "url": self.image_url,
            "title": self.title or self.caption or "检索图片",
            "caption": self.caption,
            "provider": self.provider,
        }
        if self.thumbnail_url:
            item["thumbnail_url"] = self.thumbnail_url
        if self.source_url:
            item["source_url"] = self.source_url
        if self.attribution:
            item["attribution"] = self.attribution
        if self.license:
            item["license"] = self.license
        if self.width is not None:
            item["width"] = self.width
        if self.height is not None:
            item["height"] = self.height
        if self.file_id:
            item["file_id"] = self.file_id
        return item

    def snapshot(self) -> dict[str, Any]:
        return asdict(self)


class MediaResourceRegistry:
    """Thread-safe turn/session media registry with URL & perceptual dedup."""

    def __init__(self, *, enable_perceptual_dedup: bool = True, dhash_threshold: int = DEFAULT_DHASH_THRESHOLD) -> None:
        self._lock = Lock()
        self._by_id: dict[str, MediaResource] = {}
        self._by_url: dict[str, str] = {}
        self._by_query: dict[str, list[str]] = {}
        self._displayed: set[str] = set()
        self._enable_perceptual_dedup = enable_perceptual_dedup
        self._dhash_threshold = dhash_threshold

    def register(
        self,
        raw: dict[str, Any],
        *,
        query: str = "",
        provider: str = "",
        allowed_domains: set[str] | None = None,
        url_validator: Any | None = None,
    ) -> MediaResource | None:
        """Validate and register a search candidate without downloading bytes."""
        if not isinstance(raw, dict):
            return None
        raw_url = raw.get("image_url") or raw.get("url")
        image_url = is_safe_public_image_url(raw_url, allowed_domains, validator=url_validator)
        if not image_url:
            return None
        raw_thumb = raw.get("thumbnail_url")
        thumbnail_url = is_safe_public_image_url(raw_thumb, allowed_domains, validator=url_validator) or ""
        raw_source = raw.get("source_website_url") or raw.get("source_url")
        source_url = is_safe_public_image_url(raw_source, allowed_domains, validator=url_validator) or ""

        norm_url = normalize_result_url(image_url)
        norm_query = " ".join(str(query or raw.get("query") or "").strip().casefold().split())
        title = str(raw.get("title") or raw.get("caption") or "").strip()[:500]
        caption = str(raw.get("caption") or raw.get("description") or "").strip()[:500]
        license_text = str(raw.get("license") or "").strip()[:200]
        attribution = str(raw.get("attribution") or license_text or "").strip()[:500]
        provider_name = str(provider or raw.get("provider") or "").strip()[:80]
        width = _optional_positive_int(raw.get("width"))
        height = _optional_positive_int(raw.get("height"))

        with self._lock:
            existing_id = self._by_url.get(norm_url)
            if existing_id and existing_id in self._by_id:
                existing = self._by_id[existing_id]
                if not existing.thumbnail_url and thumbnail_url:
                    existing.thumbnail_url = thumbnail_url
                if not existing.source_url and source_url:
                    existing.source_url = source_url
                if not existing.caption and caption:
                    existing.caption = caption
                if not existing.title and title:
                    existing.title = title
                if existing.width is None and width is not None:
                    existing.width = width
                if existing.height is None and height is not None:
                    existing.height = height
                if norm_query:
                    bucket = self._by_query.setdefault(norm_query, [])
                    if existing.image_id not in bucket:
                        bucket.append(existing.image_id)
                return existing

            image_id = make_image_id(norm_url)
            resource = MediaResource(
                image_id=image_id,
                image_url=image_url,
                thumbnail_url=thumbnail_url,
                source_url=source_url,
                title=title,
                caption=caption,
                width=width,
                height=height,
                query=str(query or raw.get("query") or "").strip()[:200],
                provider=provider_name,
                license=license_text,
                attribution=attribution,
                status="pending",
            )
            self._by_id[image_id] = resource
            self._by_url[norm_url] = image_id
            if norm_query:
                bucket = self._by_query.setdefault(norm_query, [])
                if image_id not in bucket:
                    bucket.append(image_id)
            return resource

    def register_many(
        self,
        items: list[dict[str, Any]],
        *,
        query: str = "",
        provider: str = "",
        allowed_domains: set[str] | None = None,
    ) -> list[MediaResource]:
        registered: list[MediaResource] = []
        seen_ids: set[str] = set()
        for raw in items:
            res = self.register(raw, query=query, provider=provider, allowed_domains=allowed_domains)
            if res is not None and res.image_id not in seen_ids:
                seen_ids.add(res.image_id)
                registered.append(res)
        return registered

    def mark_cached(
        self,
        image_id: str,
        *,
        file_id: str | None = None,
        data: bytes | None = None,
        width: int | None = None,
        height: int | None = None,
    ) -> tuple[MediaResource | None, bool]:
        """Record sanitized image dimensions/file_id and check perceptual duplicates.

        Returns ``(resource, is_visual_duplicate)``. When ``is_visual_duplicate``
        is True, ``resource`` is the existing visually matching entry.
        """
        dhash: int | None = None
        detected_w: int | None = width
        detected_h: int | None = height
        if data:
            dhash, img_w, img_h = compute_image_dhash(data)
            if detected_w is None:
                detected_w = img_w
            if detected_h is None:
                detected_h = img_h

        with self._lock:
            resource = self._by_id.get(image_id)
            if resource is None:
                return None, False
            if self._enable_perceptual_dedup and dhash is not None:
                for other_id, other in self._by_id.items():
                    if other_id == image_id or other.dhash is None or other.status != "ready":
                        continue
                    if hamming_distance(dhash, other.dhash) <= self._dhash_threshold:
                        resource.dhash = dhash
                        resource.status = "unavailable"
                        return other, True
            resource.dhash = dhash
            if detected_w is not None:
                resource.width = detected_w
            if detected_h is not None:
                resource.height = detected_h
            if file_id:
                resource.file_id = file_id
            resource.status = "ready"
            return resource, False

    def mark_failed(self, image_id: str) -> None:
        with self._lock:
            resource = self._by_id.get(image_id)
            if resource is not None and resource.status == "pending":
                resource.status = "failed"

    def get(self, image_id: str) -> MediaResource | None:
        with self._lock:
            return self._by_id.get(image_id)

    def find_by_query(
        self,
        query: str,
        *,
        limit: int = 6,
        exclude_ids: set[str] | tuple[str, ...] = (),
        include_unmatched_native: bool = True,
    ) -> list[MediaResource]:
        """Return already-registered candidates for query to avoid duplicate searches."""
        norm = " ".join(str(query or "").strip().casefold().split())
        excluded = set(exclude_ids)
        with self._lock:
            ordered_ids: list[str] = []
            if norm and norm in self._by_query:
                ordered_ids.extend(self._by_query[norm])
            if include_unmatched_native and len(ordered_ids) < limit:
                # Reuse OpenAI Responses native image_result entries from this turn
                # even when the model wrote a slightly rephrased block query.
                query_tokens = [tok for tok in norm.split() if len(tok) >= 2]
                for res in self._by_id.values():
                    if res.image_id in ordered_ids or res.provider != "openai_responses":
                        continue
                    if res.status in {"failed", "unavailable"}:
                        continue
                    haystack = f"{res.query} {res.title} {res.caption}".casefold()
                    if not query_tokens or any(tok in haystack for tok in query_tokens) or (norm and norm in haystack):
                        ordered_ids.append(res.image_id)
                # Do not associate a result from an unrelated native query with this slot.
            results: list[MediaResource] = []
            for image_id in ordered_ids:
                if image_id in excluded or image_id in self._displayed:
                    continue
                res = self._by_id.get(image_id)
                if res is None or res.status in {"failed", "unavailable"}:
                    continue
                results.append(res)
                if len(results) >= limit:
                    break
            return results

    def mark_displayed(self, image_id: str) -> bool:
        with self._lock:
            if not image_id or image_id in self._displayed:
                return False
            self._displayed.add(image_id)
            return True

    def is_displayed(self, image_id: str) -> bool:
        with self._lock:
            return image_id in self._displayed

    def all_resources(self) -> list[MediaResource]:
        with self._lock:
            return list(self._by_id.values())
