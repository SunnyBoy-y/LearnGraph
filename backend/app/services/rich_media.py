"""Bounded, asynchronous image search using the workspace's existing provider.

Workers receive no database session. Only the streaming thread may publish a
result, after rechecking its node id, query, and current snapshot revision.
"""
from __future__ import annotations

import copy
import hashlib
import logging
import re
import time
import httpx
from threading import BoundedSemaphore, Lock
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from urllib.parse import urlsplit

from app.providers.remote.fetch import UnsafeFetchURL, require_public_http_url
from app.core.config import get_settings
from app.services.external_acquisition import PublicImageDownloadClient

_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="rich-media")
_CAPACITY = BoundedSemaphore(32)
_SEARCH_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="rich-image-query")
_SEARCH_HEDGE_SECONDS = 1.5
_HOST_COOLDOWNS = {}
_HOST_COOLDOWN_LOCK = Lock()


def _host_cooling_down(host):
    with _HOST_COOLDOWN_LOCK:
        return _HOST_COOLDOWNS.get(host, 0) > time.monotonic()


def _cool_down_host(host, retry_after):
    try:
        seconds = float(retry_after)
    except (TypeError, ValueError):
        try:
            seconds = (parsedate_to_datetime(retry_after) - datetime.now(timezone.utc)).total_seconds()
        except (TypeError, ValueError, OverflowError):
            seconds = 60
    with _HOST_COOLDOWN_LOCK:
        now = time.monotonic()
        for key in list(_HOST_COOLDOWNS):
            if _HOST_COOLDOWNS[key] <= now:
                del _HOST_COOLDOWNS[key]
        if len(_HOST_COOLDOWNS) >= 128 and host not in _HOST_COOLDOWNS:
            del _HOST_COOLDOWNS[min(_HOST_COOLDOWNS, key=_HOST_COOLDOWNS.get)]
        _HOST_COOLDOWNS[host] = max(_HOST_COOLDOWNS.get(host, 0), now + max(1, seconds))


class MediaResult(list):
    """Private worker outcome; only an enumerated reason enters the snapshot."""
    def __init__(self, values=(), *, reason="no_results"):
        super().__init__(values)
        self.reason = reason


RESOURCE_BUDGET_SECONDS = 25
SEARCH_BUDGET_SECONDS = 20


def _error_name(exc):
    """Keep diagnostic status/codes, never query URLs, credentials or bodies."""
    status = getattr(exc, "details", {}).get("remote_status")
    if isinstance(status, int):
        return f"HTTP{status}"
    code = getattr(exc, "code", None)
    status = getattr(exc, "status_code", None)
    return code or (f"HTTP{status}" if isinstance(status, int) else type(exc.__cause__ or exc).__name__)


def _relevant_openverse_images(images, query, contrast_queries=()):
    """Descriptions can mention unrelated subjects. Prefer explicit titles.

    Conservative lexical evidence, not a claim of vision verification. No
    topic-specific words or replacement pictures are supplied by the host.
    """
    def words(text):
        return [word[:-2] if word.endswith("oes") else word[:-1] if len(word) > 3 and word.endswith("s") and not word.endswith("ss") else word
                for word in re.findall(r"[a-z0-9]+", text.casefold())
                if word not in {"a", "an", "the", "of", "in", "on", "with", "for", "to", "from", "and", "at", "by"}]
    terms = words(query)
    if not terms:
        return []
    def score(image):
        title_words = words(str(image.get("title", "")))
        title = set(title_words)
        # Names of flags, logos and icons can contain a physical subject's
        # name. Keep those artifacts only when the query requests their type.
        if (title - set(terms)) & {"icon", "logo", "flag", "symbol", "emblem", "map",
                "sticker", "label", "packaging", "advertisement", "wallpaper", "painting",
                "illustration", "sculpture", "toy", "replica"}:
            return 0
        matches = len(set(terms) & title)
        # For separately requested subjects of the same kind, reject titles
        # that also name the other subject. A misleading alias or a composite
        # comparison is not a clear individual example. No entities are fixed
        # in host code: contrasts come from this document's other queries.
        for contrast in contrast_queries:
            other = words(contrast)
            if (len(terms) >= 2 and len(other) >= 2 and terms[1] == other[1] and terms[0] != other[0]
                    and any(title_words[i:i + 2] == other[:2] for i in range(len(title_words) - 1))):
                return 0
        # A multiword subject is not a bag of unrelated words: e.g. a
        # different bridge followed by a city name must not match that city's
        # named bridge. Preserve the query's leading subject word order.
        ordered = terms[0] in title and (len(terms) < 2 or terms[1] in title_words[title_words.index(terms[0]) + 1:])
        return matches if ordered and matches >= min(2, len(set(terms))) else 0
    return sorted((item for item in images if isinstance(item, dict) and score(item)),
        key=lambda item: (-score(item), len(set(words(str(item.get("title", "")))) - set(terms))))


def _candidate_batches(provider, queries, progress):
    """Hedge a stalled catalogue request with a model-supplied alternative.

    At most two searches are in flight per resource, across a bounded pool.
    Fast primary requests incur no additional search. Each worker owns its
    HTTP client, so cancelled/late work cannot use a closed client or a DB.
    """
    if getattr(provider, "provider_type", "") != "openverse_image_search":
        for query in queries:
            remaining = provider.resource_deadline - time.monotonic()
            if remaining <= 0:
                break
            provider.timeout_seconds = min(provider.timeout_seconds, remaining)
            try:
                yield query, provider.image_search(query)
            except Exception:
                yield query, None
        return

    def search(worker, query):
        worker.resource_progress = {}
        if time.monotonic() >= worker.resource_deadline:
            raise TimeoutError("Image search deadline exceeded")
        session = getattr(worker, "resource_http_session", None)
        with (session() if callable(session) else httpx.Client(transport=getattr(worker, "transport", None), follow_redirects=True)) as client:
            worker.resource_http_client = client
            return worker.image_search(query)

    pending = {}
    index = 0
    search_host = urlsplit(provider.base_url).hostname
    try:
        while pending or index < len(queries):
            if _host_cooling_down(search_host):
                progress.update(last_error="HTTP429", search_rate_limited=True)
                break
            remaining = provider.resource_deadline - time.monotonic()
            if remaining <= 0:
                break
            if not pending:
                pending[_SEARCH_POOL.submit(search, copy.copy(provider), queries[index])] = index
                index += 1
            progress["phase"] = "search_wait"
            done, _ = wait(pending, timeout=min(_SEARCH_HEDGE_SECONDS, remaining), return_when=FIRST_COMPLETED)
            if not done:
                if index < len(queries) and len(pending) < 2:
                    pending[_SEARCH_POOL.submit(search, copy.copy(provider), queries[index])] = index
                    index += 1
                continue
            for future in sorted(done, key=lambda item: pending[item]):
                query = queries[pending.pop(future)]
                try:
                    images = future.result()
                except Exception as exc:
                    progress["last_error"] = _error_name(exc)
                    if getattr(exc, "status_code", None) == 429:
                        _cool_down_host(search_host, getattr(exc, "retry_after", ""))
                        progress["search_rate_limited"] = True
                    images = None
                yield query, images
                if progress.get("search_rate_limited"):
                    return
    finally:
        for future in pending:
            future.cancel()


def _layout_default_limit(layout: str | None, max_images: int | None = None) -> int:
    if isinstance(max_images, int) and max_images >= 1:
        return min(max_images, 12)
    if layout in {"figure", "thumbnail"}:
        return 1
    if layout == "comparison":
        return 2
    if layout == "bento":
        return 3
    return 6


def search_media(
    provider,
    query: str,
    allowed_domains: set[str],
    *,
    limit=6,
    settings=None,
    alternatives=(),
    progress=None,
    contrast_queries=(),
    registry=None,
    image_id: str | None = None,
) -> list[dict]:
    """Resolve real search results into sanitized bytes, without a DB session.

    Prefer CDN thumbnails; API thumbnail proxies remain a backup when their
    originals are healthy. Provenance and every download hop stay checked.
    Bytes remain private to the worker result; only file IDs reach SSE.
    """
    from app.services.media_registry import MediaResourceRegistry

    settings = settings or get_settings()
    active_registry = registry if isinstance(registry, MediaResourceRegistry) else MediaResourceRegistry()
    results = MediaResult()
    progress = progress if progress is not None else {}
    progress.update(started=time.monotonic(), phase="initializing")
    deadline = time.monotonic() + RESOURCE_BUDGET_SECONDS
    search_deadline = time.monotonic() + SEARCH_BUDGET_SECONDS
    downloader = PublicImageDownloadClient(settings, deadline=deadline)
    batches = None
    search_session = None
    try:
        # Step 1: Check MediaResourceRegistry first (reuse Responses-native or
        # earlier turn results without redundant upstream image searches).
        pre_registered_candidates: list[dict] = []
        if image_id:
            found = active_registry.get(image_id)
            if found is not None and found.status not in {"failed", "unavailable"}:
                pre_registered_candidates = [found.to_search_candidate()]
        elif query:
            reused = active_registry.find_by_query(query, limit=max(limit * 2, 6))
            if reused:
                pre_registered_candidates = [res.to_search_candidate() for res in reused]

        # A separate shallow provider copy avoids mutating shared configuration.
        provider_copy = copy.copy(provider) if provider is not None else None
        if provider_copy is not None:
            if getattr(provider_copy, "provider_type", "") == "openverse_image_search":
                provider_copy.prefer_catalogued_images = True
            provider_copy.timeout_seconds = min(getattr(provider_copy, "timeout_seconds", 8), 8)
            provider_copy.resource_deadline = search_deadline
            provider_copy.resource_progress = progress
            progress["provider"] = type(provider_copy).__name__
            session = getattr(provider_copy, "resource_http_session", None)
            if getattr(provider_copy, "provider_type", "") == "openverse_image_search" and callable(session):
                progress["phase"] = "search_client"
                search_session = session()
                search_session.__enter__()
            if hasattr(provider_copy, "max_results"):
                provider_copy.max_results = (
                    min(20, max(12, limit))
                    if getattr(provider_copy, "provider_type", "") == "openverse_image_search"
                    else min(provider_copy.max_results, max(3, limit * 2))
                )
        else:
            progress["provider"] = "MediaResourceRegistry"

        queries = list(dict.fromkeys([q for q in (query, *alternatives) if q]))[:3]

        def source_batches():
            if pre_registered_candidates:
                yield query, pre_registered_candidates
            if provider_copy is None or not callable(getattr(provider_copy, "image_search", None)) or not queries:
                return
            for catalogued in ([True, False] if getattr(provider_copy, "provider_type", "") == "openverse_image_search" else [False]):
                provider_copy.prefer_catalogued_images = catalogued
                provider_copy.resource_deadline = min(search_deadline, time.monotonic() + 10) if catalogued else search_deadline
                lane = _candidate_batches(provider_copy, queries, progress)
                try:
                    for batch in lane:
                        yield batch
                        if catalogued and progress.pop("origin_limited", False):
                            break
                finally:
                    lane.close()
                if progress.get("search_rate_limited"):
                    break

        batches = source_batches()
        seen_urls: set[str] = set()
        for candidate_query, images in batches:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                results.reason = "timeout"
                break
            if provider_copy is not None:
                provider_copy.timeout_seconds = min(provider_copy.timeout_seconds, remaining)
            try:
                progress["phase"] = "search"
                if not isinstance(images, list):
                    raise ValueError("Invalid image search response")
                if provider_copy is not None and getattr(provider_copy, "provider_type", "") == "openverse_image_search":
                    images = _relevant_openverse_images(images, candidate_query, contrast_queries)
            except Exception:
                if results.reason == "no_results":
                    results.reason = "search_failed"
                continue
            if images:
                results.reason = "download_failed"
            provider_tag = str(
                getattr(provider_copy, "last_lane_provider_type", "")
                or getattr(provider_copy, "provider_type", "")
                or "image_search"
            )
            for image in images[:12]:
                if time.monotonic() >= deadline:
                    break
                try:
                    url = image.get("url", "")
                    if not url or url in seen_urls:
                        continue
                    seen_urls.add(url)
                    source = image.get("source_url", "")
                    reg_entry = active_registry.register(
                        image,
                        query=candidate_query or query,
                        provider=str(image.get("provider") or provider_tag),
                        allowed_domains=allowed_domains,
                        url_validator=require_public_http_url,
                    )
                    if reg_entry is None:
                        continue
                    if active_registry.is_displayed(reg_entry.image_id) and not image_id:
                        continue
                    # Already cached in this turn? Reuse file_id directly without re-downloading!
                    if reg_entry.file_id and reg_entry.status == "ready":
                        results.reason = "ready"
                        active_registry.mark_displayed(reg_entry.image_id)
                        results.append(reg_entry.to_media_dict())
                        if len(results) >= limit:
                            break
                        continue

                    def validate(value):
                        parsed = urlsplit(value)
                        if (len(value) > 2000 or parsed.scheme != "https" or parsed.username or parsed.password
                                or parsed.port or "." not in (parsed.hostname or "")
                                or parsed.path.lower().endswith(".svg")):
                            raise ValueError("Unsupported image URL")
                        require_public_http_url(value, allowed_domains)
                        return parsed.hostname
                    progress["phase"] = "host_validation"
                    hosts = {validate(url)}
                    source_referer: str | None = None
                    if source:
                        source_host = validate(source)
                        hosts.add(source_host)
                        source_referer = f"https://{source_host}/"
                    candidates = [url]
                    thumbnail = image.get("thumbnail_url")
                    if thumbnail:
                        try:
                            hosts.add(validate(thumbnail))
                            if (provider_copy is not None
                                    and getattr(provider_copy, "provider_type", "") == "openverse_image_search"
                                    and urlsplit(thumbnail).hostname == urlsplit(provider_copy.base_url).hostname):
                                candidates.append(thumbnail)
                            else:
                                candidates.insert(0, thumbnail)
                        except (ValueError, TypeError, UnsafeFetchURL):
                            pass
                    for candidate in dict.fromkeys(candidates):
                        host = urlsplit(candidate).hostname
                        if _host_cooling_down(host):
                            progress["origin_limited"] = True
                            continue
                        try:
                            progress["phase"] = "download"
                            downloader.deadline = min(deadline, time.monotonic() + 3)
                            try:
                                response = downloader._download(
                                    candidate,
                                    allowed_hosts=hosts,
                                    max_bytes=min(settings.external_image_download_max_bytes, 2 * 1024 * 1024),
                                    accept="image/*,*/*;q=0.8",
                                )
                            except Exception as dl_exc:
                                # Anti-hotlink fallback: retry once with safe validated origin Referer on HTTP 403.
                                if getattr(dl_exc, "details", {}).get("remote_status") == 403 and source_referer:
                                    response = downloader._download(
                                        candidate,
                                        allowed_hosts=hosts,
                                        max_bytes=min(settings.external_image_download_max_bytes, 2 * 1024 * 1024),
                                        accept="image/*,*/*;q=0.8",
                                        referer=source_referer,
                                    )
                                else:
                                    raise
                            data, mime, img_w, img_h, *_ = downloader._sanitize_image(response.data)
                            if len(data) > 2 * 1024 * 1024:
                                raise ValueError("Image resource too large")
                            cached_entry, is_dup = active_registry.mark_cached(
                                reg_entry.image_id,
                                data=data,
                                width=img_w,
                                height=img_h,
                            )
                            if is_dup:
                                # Skip visually identical/near-identical image already selected.
                                break
                            results.reason = "ready"
                            active_registry.mark_displayed(reg_entry.image_id)
                            media_payload = (cached_entry or reg_entry).to_media_dict()
                            media_payload["_data"] = data
                            media_payload["_mime"] = mime
                            results.append(media_payload)
                            break
                        except Exception as exc:
                            progress["last_error"] = _error_name(exc)
                            details = getattr(exc, "details", {})
                            if details.get("remote_status") == 429:
                                _cool_down_host(host, details.get("retry_after"))
                                progress["last_error"] = "HTTP429"
                                progress["origin_limited"] = True
                            if time.monotonic() >= deadline:
                                break
                    else:
                        active_registry.mark_failed(reg_entry.image_id)
                except Exception as exc:
                    progress["last_error"] = _error_name(exc)
                    continue
                if len(results) >= limit:
                    break
                if provider_copy is not None and getattr(provider_copy, "prefer_catalogued_images", False) and progress.get("origin_limited"):
                    break
            if len(results) >= limit or results:
                break
        if not results and progress.get("search_rate_limited"):
            results.reason = "search_failed"
        if not results and (time.monotonic() >= deadline or
                (time.monotonic() >= search_deadline and results.reason in {"no_results", "search_failed"})):
            results.reason = "timeout"
    finally:
        progress["phase_at_finish"] = progress.get("phase", "unknown")
        progress["phase"] = "finished"
        downloader.close()
        if batches is not None:
            batches.close()
        if search_session is not None:
            search_session.__exit__(None, None, None)
    return results


def persist_media(db, workspace_id, actor_id, session_id, media, settings, *, retry_locked=False, registry=None):
    """Publish through the existing workspace/blob/file services on the caller thread."""
    from sqlalchemy import func, select
    from app.domain.models import FileRecord
    from app.services.session_workspace import SessionWorkspaceService
    def store():
        with db.begin_nested():
            quota = int(settings.workspace_storage_quota_bytes or 0)
            new_bytes = sum(len(item["_data"]) for item in media if "_data" in item)
            if quota and new_bytes:
                used = db.scalar(select(func.coalesce(func.sum(FileRecord.size_bytes), 0)).where(
                    FileRecord.workspace_id == workspace_id, FileRecord.lifecycle_status != "deleted")) or 0
                if used + new_bytes > quota:
                    return []
            workspace = SessionWorkspaceService(db, workspace_id, actor_id, settings)
            result = []
            for item in media:
                if item.get("file_id") and "_data" not in item:
                    result.append({k: v for k, v in item.items() if not k.startswith("_")})
                    continue
                data, mime = item["_data"], item["_mime"]
                extension = {"image/jpeg": "jpg", "image/webp": "webp", "image/png": "png"}[mime]
                digest = hashlib.sha256(data).hexdigest()
                view = workspace.put_bytes(chat_session_id=session_id,
                    path=f"resources/rich/{digest}.{extension}", data=data, mime_type=mime,
                    role="input", source="external_download", publish_file=True, commit=False)
                clean_entry = {**{k: v for k, v in item.items() if not k.startswith("_")}, "file_id": view["file_id"]}
                if registry is not None and clean_entry.get("image_id"):
                    reg = registry.get(clean_entry["image_id"])
                    if reg is not None:
                        reg.file_id = view["file_id"]
                        reg.status = "ready"
                result.append(clean_entry)
            return result
    try:
        if retry_locked:
            from app.core.database import retry_sqlite_locked
            return retry_sqlite_locked(db, store)
        return store()
    except Exception as exc:
        logging.getLogger(__name__).warning("Image resource storage failed: %s sqlite=%s",
            type(exc).__name__, getattr(getattr(exc, "orig", None), "sqlite_errorname", "none"))
        return []


class MediaJobs:
    def __init__(self, *, registry=None):
        from app.services.media_registry import MediaResourceRegistry

        self.jobs: dict[tuple, tuple[Future, float]] = {}
        self.seen: set[tuple] = set()
        self.progress: dict[tuple, dict] = {}
        self.registry: MediaResourceRegistry = registry if isinstance(registry, MediaResourceRegistry) else MediaResourceRegistry()

    def _submit_one(
        self,
        key: tuple,
        *,
        provider,
        enabled: bool,
        domains: set[str],
        query: str,
        alternatives: list[str] | tuple[str, ...],
        limit: int,
        settings,
        contrast_queries: tuple[str, ...] = (),
        image_id: str | None = None,
    ) -> None:
        if key in self.seen:
            return
        self.seen.add(key)
        future = Future()
        progress = self.progress[key] = {"phase": "queued"}
        has_registry_hit = bool(
            (image_id and self.registry.get(image_id) is not None)
            or (query and self.registry.find_by_query(query, limit=1))
        )
        can_search = (
            (enabled or has_registry_hit)
            and (has_registry_hit or (provider is not None and callable(getattr(provider, "image_search", None))))
            and bool(query or image_id)
            and len(self.seen) <= 16
            and _CAPACITY.acquire(blocking=False)
        )
        if can_search:
            future = _POOL.submit(
                search_media,
                provider,
                query,
                domains,
                alternatives=alternatives,
                limit=limit,
                settings=settings,
                progress=progress,
                contrast_queries=contrast_queries,
                registry=self.registry,
                image_id=image_id,
            )
            future.add_done_callback(lambda _: _CAPACITY.release())
        else:
            reason = (
                "disabled"
                if not enabled and not has_registry_hit
                else "provider_unavailable"
                if (not has_registry_hit and (provider is None or not callable(getattr(provider, "image_search", None))))
                else "no_results"
                if not (query or image_id)
                else "capacity"
            )
            future.set_result(MediaResult(reason=reason))
        self.jobs[key] = (future, time.monotonic())

    def schedule(self, snapshot: dict, provider, enabled: bool, domains: set[str], *, settings=None):
        block_id = snapshot["block_id"]
        if snapshot.get("component") == "image_block":
            props = snapshot.get("props") or {}
            items = snapshot.get("image_items") or []
            if items:
                contrast = tuple(it.get("query", "") for it in items if it.get("query"))
                for item in items:
                    if item.get("resource_state", "pending") != "pending":
                        continue
                    q = item.get("query", "")
                    alts = tuple(item.get("query_alternatives", []))
                    img_id = item.get("image_id")
                    key = (block_id, f"__item__::{item['id']}", q, alts)
                    self._submit_one(
                        key,
                        provider=provider,
                        enabled=enabled,
                        domains=domains,
                        query=q,
                        alternatives=alts,
                        limit=1,
                        settings=settings,
                        contrast_queries=tuple(c for c in contrast if c != q),
                        image_id=img_id,
                    )
            elif snapshot.get("resource_state", "pending") == "pending" and props.get("query"):
                q = props.get("query", "")
                alts = tuple(props.get("query_alternatives", []))
                key = (block_id, "__block__", q, alts)
                self._submit_one(
                    key,
                    provider=provider,
                    enabled=enabled,
                    domains=domains,
                    query=q,
                    alternatives=alts,
                    limit=_layout_default_limit(props.get("image_layout"), props.get("max_images")),
                    settings=settings,
                )
            return

        for node in snapshot.get("blocks", []):
            node_type = node["type"]
            if node_type == "image_block":
                items = node.get("image_items") or []
                if items:
                    contrast = tuple(it.get("query", "") for it in items if it.get("query"))
                    for item in items:
                        if item.get("resource_state", "pending") != "pending":
                            continue
                        q = item.get("query", "")
                        alts = tuple(item.get("query_alternatives", []))
                        key = (block_id, f"{node['id']}::item::{item['id']}", q, alts)
                        self._submit_one(
                            key,
                            provider=provider,
                            enabled=enabled,
                            domains=domains,
                            query=q,
                            alternatives=alts,
                            limit=1,
                            settings=settings,
                            contrast_queries=tuple(c for c in contrast if c != q),
                            image_id=item.get("image_id"),
                        )
                    continue
                if node.get("resource_state", "pending") != "pending":
                    continue
                key = (block_id, node["id"], node["query"], tuple(node.get("query_alternatives", [])))
                self._submit_one(
                    key,
                    provider=provider,
                    enabled=enabled,
                    domains=domains,
                    query=node["query"],
                    alternatives=node.get("query_alternatives", []),
                    limit=_layout_default_limit(node.get("image_layout"), node.get("max_images")),
                    settings=settings,
                )
                continue
            if node_type not in {"image", "image_group", "gallery"} or node["resource_state"] != "pending":
                continue
            key = (block_id, node["id"], node["query"], tuple(node.get("query_alternatives", [])))
            self._submit_one(
                key,
                provider=provider,
                enabled=enabled,
                domains=domains,
                query=node["query"],
                alternatives=node.get("query_alternatives", []),
                limit=1 if node_type == "image" else 6,
                settings=settings,
                contrast_queries=tuple(
                    other.get("query", "")
                    for other in snapshot.get("blocks", [])
                    if other["id"] != node["id"]
                    and other["type"] in {"image", "image_group", "gallery", "image_block"}
                    and other.get("query")
                ),
            )

    def poll(self, *, finish=False):
        for key, (future, started) in list(self.jobs.items()):
            if future.done() or finish or time.monotonic() - started > RESOURCE_BUDGET_SECONDS + 1:
                del self.jobs[key]
                try:
                    result = future.result() if future.done() and not future.cancelled() else MediaResult(reason="timeout")
                except Exception:
                    result = MediaResult(reason="search_failed")
                future.cancel()
                progress = self.progress.pop(key, {})
                logger = logging.getLogger(__name__)
                (logger.info if result else logger.warning)(
                    "Rich image resource outcome=%s phase=%s elapsed=%.2f queue=%.2f provider=%s error=%s",
                    getattr(result, "reason", "ready" if result else "no_results"),
                    progress.get("phase_at_finish", progress.get("phase", "unknown")),
                    time.monotonic() - started, max(0, progress.get("started", time.monotonic()) - started),
                    progress.get("provider", "unknown"), progress.get("last_error", "none"),
                )
                yield key, result
