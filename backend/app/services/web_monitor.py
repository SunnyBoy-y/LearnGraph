"""Structured web adapters (Discourse, RSS/Atom, HTML) and incremental monitor state."""
from __future__ import annotations

import hashlib
import html
import re
import xml.etree.ElementTree as ET
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.models import WebMonitorState, utc_now
from app.providers.remote.fetch import UnsafeFetchURL, require_public_http_url

_DISCOURSE_TOPIC_RE = re.compile(r"^/t/(?:[^/]+/)?(\d+)(?:/\d+)?(?:\.json)?/?$")
_HTML_TAG_RE = re.compile(r"<[^>]+>")

WEB_MONITOR_TOOL = {
    "type": "function",
    "function": {
        "name": "web_monitor_check",
        "description": (
            "Check an authorized URL for incremental updates using structured adapters "
            "(Discourse JSON API for forums like linux.do, RSS/Atom feeds, or HTML content hash). "
            "Tracks previous state in WebMonitorState and returns only new posts/items since the last check."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "maxLength": 2000},
                "adapter": {"type": "string", "enum": ["auto", "discourse", "rss", "html"], "default": "auto"},
            },
            "required": ["url"],
            "additionalProperties": False,
        },
    },
}


def _strip_html(raw: str) -> str:
    text = _HTML_TAG_RE.sub(" ", raw or "")
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def detect_adapter_type(url: str) -> str:
    parsed = urlparse(url)
    path = parsed.path or ""
    if _DISCOURSE_TOPIC_RE.match(path):
        return "discourse"
    lower = path.casefold()
    if lower.endswith((".rss", ".atom", ".xml")) or "/feed" in lower or "/rss" in lower:
        return "rss"
    return "html"


def discourse_json_url(url: str) -> str | None:
    parsed = urlparse(url)
    match = _DISCOURSE_TOPIC_RE.match(parsed.path or "")
    if not match:
        return None
    topic_id = match.group(1)
    return f"{parsed.scheme}://{parsed.netloc}/t/{topic_id}.json"


def parse_discourse_payload(
    data: dict[str, Any],
    *,
    last_post_number: int = 0,
) -> dict[str, Any]:
    title = str(data.get("title") or "")
    posts_count = int(data.get("posts_count") or 0)
    last_posted_at = str(data.get("last_posted_at") or "")
    stream = data.get("post_stream") if isinstance(data.get("post_stream"), dict) else {}
    raw_posts = stream.get("posts") if isinstance(stream.get("posts"), list) else []
    new_posts: list[dict[str, Any]] = []
    max_post_number = last_post_number
    for post in raw_posts:
        if not isinstance(post, dict):
            continue
        num = int(post.get("post_number") or 0)
        if num > max_post_number:
            max_post_number = num
        if num > last_post_number:
            new_posts.append({
                "post_number": num,
                "id": post.get("id"),
                "username": str(post.get("username") or ""),
                "created_at": str(post.get("created_at") or ""),
                "excerpt": _strip_html(str(post.get("cooked") or ""))[:1500],
            })
    changed = bool(new_posts) or (posts_count > last_post_number and last_post_number > 0)
    return {
        "title": title,
        "posts_count": posts_count,
        "last_posted_at": last_posted_at,
        "new_items": new_posts[:30],
        "changed": changed,
        "cursor": {
            "last_post_number": max(max_post_number, posts_count if not raw_posts else max_post_number),
            "posts_count": posts_count,
            "last_posted_at": last_posted_at,
        },
    }


def parse_rss_payload(
    xml_text: str,
    *,
    seen_ids: list[str] | None = None,
) -> dict[str, Any]:
    seen = set(seen_ids or [])
    root = ET.fromstring(xml_text)
    items: list[dict[str, str]] = []
    # RSS 2.0
    for item in root.findall(".//item"):
        guid = (item.findtext("guid") or item.findtext("link") or item.findtext("title") or "").strip()
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        pub = (item.findtext("pubDate") or "").strip()
        if guid:
            items.append({"id": guid, "title": title, "url": link, "published_at": pub})
    # Atom
    if not items:
        ns = {"atom": "http://www.w3.org/2005/Atom"}
        for entry in root.findall(".//atom:entry", ns) or root.findall(".//entry"):
            eid = (entry.findtext("atom:id", namespaces=ns) or entry.findtext("id") or "").strip()
            title = (entry.findtext("atom:title", namespaces=ns) or entry.findtext("title") or "").strip()
            link_el = entry.find("atom:link", ns) or entry.find("link")
            link = (link_el.attrib.get("href", "") if link_el is not None else "").strip()
            pub = (entry.findtext("atom:updated", namespaces=ns) or entry.findtext("updated") or "").strip()
            if eid or link:
                items.append({"id": eid or link, "title": title, "url": link, "published_at": pub})
    new_items = [item for item in items if item["id"] not in seen][:30]
    next_seen = [item["id"] for item in items[:100]]
    return {
        "new_items": new_items,
        "changed": bool(new_items),
        "cursor": {"seen_ids": next_seen},
    }


class WebMonitorService:
    def __init__(self, db: Session, workspace_id: str) -> None:
        self.db = db
        self.workspace_id = workspace_id

    def check_url(
        self,
        url: str,
        *,
        allowed_domains: list[str],
        fetch_provider: Any | None = None,
        adapter: str = "auto",
    ) -> dict[str, Any]:
        target_url = url.strip()
        domains = {d.strip().casefold() for d in allowed_domains if isinstance(d, str) and d.strip()}
        if not domains:
            raise AppError(403, "fetch_domain_not_authorized", "Authorize the target domain before monitoring")
        try:
            require_public_http_url(target_url, domains)
        except UnsafeFetchURL as exc:
            raise AppError(422, "fetch_url_blocked", "The monitor URL is outside authorized public domains") from exc

        resolved_adapter = detect_adapter_type(target_url) if adapter == "auto" else adapter
        state = self.db.scalar(
            select(WebMonitorState).where(
                WebMonitorState.workspace_id == self.workspace_id,
                WebMonitorState.url == target_url,
            )
        )
        is_first_check = state is None
        if state is None:
            state = WebMonitorState(
                workspace_id=self.workspace_id,
                url=target_url,
                adapter_type=resolved_adapter,
                cursor_json={},
            )
            self.db.add(state)

        now = utc_now()
        try:
            if resolved_adapter == "discourse":
                result = self._check_discourse(target_url, state, domains)
            elif resolved_adapter == "rss":
                result = self._check_rss(target_url, state, domains)
            else:
                result = self._check_html(target_url, state, domains, fetch_provider=fetch_provider)
        except Exception as exc:
            state.last_checked_at = now
            state.last_error = str(exc)[:500]
            state.consecutive_failures = int(state.consecutive_failures or 0) + 1
            self.db.commit()
            if isinstance(exc, AppError):
                raise
            raise AppError(502, "web_monitor_failed", f"Web monitor check failed: {exc}") from exc

        state.adapter_type = resolved_adapter
        state.last_checked_at = now
        state.last_error = None
        state.consecutive_failures = 0
        if result["changed"] or is_first_check:
            state.last_changed_at = now
        self.db.commit()
        return {
            "url": target_url,
            "adapter_type": resolved_adapter,
            "is_first_check": is_first_check,
            "changed": bool(result["changed"]) or is_first_check,
            "title": result.get("title", ""),
            "new_items": result.get("new_items", []),
            "content": result.get("content", ""),
            "cursor": state.cursor_json,
            "checked_at": now.isoformat(),
        }

    def _check_discourse(self, url: str, state: WebMonitorState, domains: set[str]) -> dict[str, Any]:
        api_url = discourse_json_url(url) or url
        require_public_http_url(api_url, domains)
        with httpx.Client(timeout=15.0, follow_redirects=True) as client:
            resp = client.get(api_url, headers={"Accept": "application/json"})
        if resp.status_code >= 400:
            raise AppError(502, "web_monitor_failed", f"Discourse API returned HTTP {resp.status_code}", {"diagnostic": {"stage": "http_status_error", "http_status": resp.status_code}})
        data = resp.json()
        last_num = int((state.cursor_json or {}).get("last_post_number") or 0)
        parsed = parse_discourse_payload(data, last_post_number=last_num)
        state.cursor_json = parsed["cursor"]
        state.content_hash = hashlib.sha256(f"{parsed['posts_count']}:{parsed['last_posted_at']}".encode()).hexdigest()
        return parsed

    def _check_rss(self, url: str, state: WebMonitorState, domains: set[str]) -> dict[str, Any]:
        headers: dict[str, str] = {}
        if state.etag:
            headers["If-None-Match"] = state.etag
        if state.last_modified:
            headers["If-Modified-Since"] = state.last_modified
        with httpx.Client(timeout=15.0, follow_redirects=True) as client:
            resp = client.get(url, headers=headers)
        if resp.status_code == 304:
            return {"changed": False, "new_items": []}
        if resp.status_code >= 400:
            raise AppError(502, "web_monitor_failed", f"Feed returned HTTP {resp.status_code}", {"diagnostic": {"stage": "http_status_error", "http_status": resp.status_code}})
        if resp.headers.get("etag"):
            state.etag = resp.headers["etag"][:255]
        if resp.headers.get("last-modified"):
            state.last_modified = resp.headers["last-modified"][:255]
        seen_ids = list((state.cursor_json or {}).get("seen_ids") or [])
        parsed = parse_rss_payload(resp.text, seen_ids=seen_ids)
        state.cursor_json = parsed["cursor"]
        state.content_hash = hashlib.sha256(resp.text.encode("utf-8")).hexdigest()
        return parsed

    def _check_html(
        self,
        url: str,
        state: WebMonitorState,
        domains: set[str],
        *,
        fetch_provider: Any | None = None,
    ) -> dict[str, Any]:
        title = ""
        content = ""
        if fetch_provider is not None:
            doc = fetch_provider.fetch(url)
            require_public_http_url(doc.final_url, domains)
            title = str(doc.title or "")
            content = str(doc.content or "")
        else:
            headers: dict[str, str] = {}
            if state.etag:
                headers["If-None-Match"] = state.etag
            if state.last_modified:
                headers["If-Modified-Since"] = state.last_modified
            with httpx.Client(timeout=15.0, follow_redirects=True) as client:
                resp = client.get(url, headers=headers)
            if resp.status_code == 304:
                return {"changed": False, "title": "", "content": ""}
            if resp.status_code >= 400:
                raise AppError(502, "web_monitor_failed", f"HTTP {resp.status_code}", {"diagnostic": {"stage": "http_status_error", "http_status": resp.status_code}})
            if resp.headers.get("etag"):
                state.etag = resp.headers["etag"][:255]
            if resp.headers.get("last-modified"):
                state.last_modified = resp.headers["last-modified"][:255]
            content = _strip_html(resp.text)
        new_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
        changed = new_hash != (state.content_hash or "")
        state.content_hash = new_hash
        return {
            "changed": changed,
            "title": title,
            "content": content[:12000] if changed else "",
        }
