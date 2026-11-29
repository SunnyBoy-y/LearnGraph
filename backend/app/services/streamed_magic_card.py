"""Incremental JSON & HTML streaming for channel-B magic_card tool calls.

Mirrors UIArgumentStream in streamed_ui.py: only safe, bounded, complete HTML
nodes and stylesheets are exposed while tool arguments stream. Scripts and
inline event handlers are withheld until the final validated tool commit.
"""
from __future__ import annotations

import copy
import json
import re
from typing import Any

from app.services.canvas_cards import HEIGHT_MODES, MAX_MAGIC_CARD_PREVIEW_CHARS

MAX_STREAM_CARD_BYTES = MAX_MAGIC_CARD_PREVIEW_CHARS + 16_384
MIN_EMIT_DELTA_CHARS = 96

_STYLE_BLOCK_RE = re.compile(r"<style\b[^>]*>([\s\S]*?)</style\s*>", re.IGNORECASE)
_SCRIPT_BLOCK_RE = re.compile(r"<script\b[^>]*>[\s\S]*?</script\s*>", re.IGNORECASE)
_UNCLOSED_SCRIPT_RE = re.compile(r"<script\b[\s\S]*$", re.IGNORECASE)
_UNCLOSED_STYLE_RE = re.compile(r"<style\b[\s\S]*$", re.IGNORECASE)
_UNCLOSED_COMMENT_RE = re.compile(r"<!--[\s\S]*$")
_UNCLOSED_TAG_RE = re.compile(r"<[^>]*$")
_DANGEROUS_TAG_RE = re.compile(
    r"<(iframe|object|embed|form|base)\b[^>]*>[\s\S]*?</\1\s*>|<(iframe|object|embed|form|base)\b[^>]*/?>",
    re.IGNORECASE,
)
_INLINE_EVENT_ATTR_RE = re.compile(
    r"""\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""",
    re.IGNORECASE,
)
_JAVASCRIPT_URL_ATTR_RE = re.compile(
    r"""(\s+(?:href|src|xlink:href)\s*=\s*)(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)""",
    re.IGNORECASE,
)
_BODY_OPEN_RE = re.compile(r"<body\b[^>]*>", re.IGNORECASE)
_BODY_CLOSE_RE = re.compile(r"</body\s*>[\s\S]*$", re.IGNORECASE)
_HEAD_BLOCK_RE = re.compile(r"<head\b[^>]*>[\s\S]*?</head\s*>", re.IGNORECASE)
_UNCLOSED_HEAD_RE = re.compile(r"<head\b[\s\S]*$", re.IGNORECASE)
_DOCTYPE_HTML_RE = re.compile(r"<!doctype\b[^>]*>|</?html\b[^>]*>", re.IGNORECASE)
_META_TITLE_LINK_RE = re.compile(
    r"<(?:meta|link)\b[^>]*>|<title\b[^>]*>[\s\S]*?</title\s*>",
    re.IGNORECASE,
)
_COMPLETE_BLOCK_TAG_RE = re.compile(
    r"</(?:div|section|article|header|footer|main|aside|nav|h[1-6]|p|ul|ol|li|table|tr|figure|svg|dl|blockquote|pre)\s*>",
    re.IGNORECASE,
)


def extract_streaming_html_snapshot(partial_html: str) -> dict[str, Any]:
    """Split a partial HTML stream into Phase-1 CSS and Phase-2 safe body HTML.

    - Completed `<style>` blocks are extracted immediately so styles land before
      or alongside the first visible nodes (no FOUC).
    - `<script>` blocks (complete or unclosed) and inline `on*` handlers are
      stripped during streaming so half-baked JS never executes.
    - Any trailing unclosed `<tag...`, `<!--...`, or `<style...` is trimmed so
      only complete tags reach the iframe incremental DOM renderer.
    """
    if not isinstance(partial_html, str) or not partial_html:
        return {"styles": "", "body_html": "", "node_chunks": 0, "has_pending_script": False}

    raw = partial_html
    has_pending_script = bool(_SCRIPT_BLOCK_RE.search(raw) or _UNCLOSED_SCRIPT_RE.search(raw))

    styles: list[str] = []
    for match in _STYLE_BLOCK_RE.finditer(raw):
        css = (match.group(1) or "").strip()
        if css:
            styles.append(css)

    cleaned = _STYLE_BLOCK_RE.sub("", raw)
    cleaned = _SCRIPT_BLOCK_RE.sub("", cleaned)
    cleaned = _UNCLOSED_SCRIPT_RE.sub("", cleaned)
    cleaned = _UNCLOSED_STYLE_RE.sub("", cleaned)
    cleaned = _UNCLOSED_COMMENT_RE.sub("", cleaned)

    body_match = _BODY_OPEN_RE.search(cleaned)
    if body_match:
        cleaned = cleaned[body_match.end():]
        cleaned = _BODY_CLOSE_RE.sub("", cleaned)
    else:
        cleaned = _HEAD_BLOCK_RE.sub("", cleaned)
        cleaned = _UNCLOSED_HEAD_RE.sub("", cleaned)
        cleaned = _DOCTYPE_HTML_RE.sub("", cleaned)
        cleaned = _META_TITLE_LINK_RE.sub("", cleaned)

    cleaned = _UNCLOSED_TAG_RE.sub("", cleaned)
    cleaned = _DANGEROUS_TAG_RE.sub("", cleaned)
    cleaned = _INLINE_EVENT_ATTR_RE.sub("", cleaned)
    cleaned = _JAVASCRIPT_URL_ATTR_RE.sub("", cleaned)

    body_html = cleaned.strip()
    node_chunks = len(_COMPLETE_BLOCK_TAG_RE.findall(body_html))
    return {
        "styles": "\n\n".join(styles),
        "body_html": body_html,
        "node_chunks": node_chunks,
        "has_pending_script": has_pending_script,
    }


class MagicCardArgumentStream:
    """Bounded incremental JSON lexer for `canvas_emit_magic_card` tool deltas.

    Exposes completed scalar metadata (`title`, `card_id`, `height_mode`, etc.)
    and the longest valid UTF-8 prefix of `preview_html` as it streams.
    """

    def __init__(self) -> None:
        self.root: Any = None
        self.stack: list[dict[str, Any]] = []
        self.complete: set[tuple[Any, ...]] = set()
        self.token = ""
        self.string = False
        self.key_string = False
        self.escape = False
        self.size = 0
        self.disabled = False
        self.last: dict[str, Any] | None = None
        self.last_chunks = -1
        self.last_styles_len = 0
        self.since_emit = 0

    def _path(self) -> tuple[Any, ...]:
        if not self.stack:
            return ()
        frame = self.stack[-1]
        return frame["path"] + (
            (frame["key"] if isinstance(frame["value"], dict) else len(frame["value"])),
        )

    def _put(self, value: Any) -> tuple[Any, ...]:
        path = self._path()
        if not self.stack:
            if self.root is not None:
                raise ValueError("Multiple JSON roots")
            self.root = value
        else:
            frame = self.stack[-1]
            if frame["expect"] != "value":
                raise ValueError("Unexpected JSON value")
            if isinstance(frame["value"], dict):
                frame["value"][frame["key"]] = value
            else:
                frame["value"].append(value)
            frame["expect"] = "comma"
        return path

    def _string_value(self) -> str:
        value = json.loads('"' + self.token + '"')
        value.encode("utf-8")
        return value

    def _decode_partial_string(self) -> str | None:
        for trim in range(min(13, len(self.token) + 1)):
            try:
                text = json.loads('"' + (self.token[:-trim] if trim else self.token) + '"')
                text.encode("utf-8")
                return text
            except (ValueError, UnicodeError):
                continue
        return None

    def feed(self, delta: str) -> dict[str, Any] | None:
        if self.disabled:
            return None
        if not isinstance(delta, str):
            self.disabled = True
            return None
        try:
            self.size += len(delta.encode("utf-8"))
        except UnicodeError:
            self.disabled = True
            return None
        self.since_emit += len(delta)
        if self.size > MAX_STREAM_CARD_BYTES:
            self.disabled = True
            return None
        try:
            for char in delta:
                if self.string:
                    if char == '"' and not self.escape:
                        value = self._string_value()
                        self.string = False
                        if self.key_string:
                            frame = self.stack[-1]
                            if value in frame["value"]:
                                raise ValueError("Duplicate JSON key")
                            frame.update(key=value, expect="colon")
                        else:
                            self.complete.add(self._put(value))
                        self.token = ""
                    else:
                        self.token += char
                        self.escape = char == "\\" and not self.escape
                    continue
                if self.token:
                    if char not in " \r\n\t,]}":
                        self.token += char
                        continue
                    self.complete.add(self._put(json.loads(self.token)))
                    self.token = ""
                if char.isspace():
                    continue
                if char == '"':
                    self.string = True
                    self.key_string = bool(self.stack and self.stack[-1]["expect"] == "key")
                elif char in "{[":
                    value: Any = {} if char == "{" else []
                    path = self._put(value)
                    self.stack.append(
                        {
                            "path": path,
                            "value": value,
                            "key": None,
                            "expect": "key" if char == "{" else "value",
                            "fresh": True,
                        }
                    )
                    if len(self.stack) > 16:
                        raise ValueError("JSON nesting limit")
                elif char in "}]":
                    frame = self.stack.pop()
                    if (char == "}") != isinstance(frame["value"], dict):
                        raise ValueError("Mismatched JSON container")
                    if frame["expect"] not in {"comma", "key", "value"} or (
                        frame["expect"] != "comma" and not frame["fresh"]
                    ):
                        raise ValueError("Incomplete JSON container")
                    self.complete.add(frame["path"])
                elif char == ":" and self.stack[-1]["expect"] == "colon":
                    self.stack[-1]["expect"] = "value"
                elif char == "," and self.stack[-1]["expect"] == "comma":
                    self.stack[-1].update(
                        expect="key" if isinstance(self.stack[-1]["value"], dict) else "value",
                        fresh=False,
                    )
                elif char in "-0123456789tfn":
                    self.token = char
                else:
                    raise ValueError("Invalid JSON token")
            return self._preview()
        except (ValueError, TypeError, KeyError, IndexError, AttributeError, UnicodeError, RecursionError):
            self.disabled = True
            return None

    def _current_preview_html(self) -> str:
        if isinstance(self.root, dict) and ("preview_html",) in self.complete:
            val = self.root.get("preview_html")
            return val if isinstance(val, str) else ""
        if self.string and not self.key_string and self._path() == ("preview_html",):
            decoded = self._decode_partial_string()
            return decoded or ""
        return ""

    def _preview(self) -> dict[str, Any] | None:
        raw = self.root
        if not isinstance(raw, dict):
            return None
        title = raw.get("title") if ("title",) in self.complete else None
        if not isinstance(title, str) or not title.strip():
            partial_html = self._current_preview_html()
            if not partial_html:
                return None
            cleaned_title = "交互卡片"
        else:
            cleaned_title = " ".join(title.split())[:200] or "交互卡片"

        partial_html = self._current_preview_html()
        extracted = extract_streaming_html_snapshot(partial_html)

        if not cleaned_title and not extracted["body_html"] and not extracted["styles"]:
            return None

        styles_len = len(extracted["styles"])
        chunks = extracted["node_chunks"]

        if (
            self.last is not None
            and chunks == self.last_chunks
            and styles_len == self.last_styles_len
            and self.since_emit < MIN_EMIT_DELTA_CHARS
            and cleaned_title == self.last.get("title")
        ):
            return None

        payload: dict[str, Any] = {
            "title": cleaned_title,
            "stream_styles": extracted["styles"],
            "stream_body_html": extracted["body_html"],
            "stream_node_chunks": chunks,
            "has_pending_script": extracted["has_pending_script"],
        }
        if ("card_id",) in self.complete and isinstance(raw.get("card_id"), str) and raw["card_id"].strip():
            payload["card_id"] = raw["card_id"].strip()[:100]
        if ("fallback_text",) in self.complete and isinstance(raw.get("fallback_text"), str):
            payload["fallback_text"] = raw["fallback_text"][:500]
        if ("display_mode",) in self.complete and isinstance(raw.get("display_mode"), str):
            mode = raw["display_mode"].strip().lower()
            if mode in {"inline", "artifact"}:
                payload["display_mode"] = mode
        if ("height_mode",) in self.complete and isinstance(raw.get("height_mode"), str):
            hm = raw["height_mode"].strip().lower()
            if hm in HEIGHT_MODES:
                payload["height_mode"] = hm
        if ("preferred_height",) in self.complete and isinstance(raw.get("preferred_height"), int):
            payload["preferred_height"] = max(120, min(900, raw["preferred_height"]))
        if ("max_height",) in self.complete and isinstance(raw.get("max_height"), int):
            payload["max_height"] = max(160, min(1600, raw["max_height"]))
        if ("aspect_ratio",) in self.complete and isinstance(raw.get("aspect_ratio"), str) and raw["aspect_ratio"].strip():
            payload["aspect_ratio"] = raw["aspect_ratio"].strip()[:32]

        candidate = copy.deepcopy(payload)
        if candidate == self.last:
            return None
        self.last = candidate
        self.last_chunks = chunks
        self.last_styles_len = styles_len
        self.since_emit = 0
        return candidate
