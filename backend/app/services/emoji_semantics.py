from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

_LABELS_PATH = Path(__file__).with_name("emoji_labels.json")
_MAX_EMOJIS = 20
_MAX_CHARS = 300


@lru_cache(maxsize=1)
def _load_labels() -> tuple[dict[str, list[str]], int]:
    if not _LABELS_PATH.exists():
        return {}, 0
    raw = json.loads(_LABELS_PATH.read_text(encoding="utf-8"))
    max_len = max((len(k) for k in raw), default=0)
    return raw, max_len


def extract_emoji_semantics(text: str) -> str:
    if not text:
        return ""
    labels, max_len = _load_labels()
    if not labels or max_len == 0:
        return ""
    stripped = text.replace("\ufe0f", "")
    seen: set[str] = set()
    items: list[str] = []
    total_len = 0
    i = 0
    n = len(stripped)
    while i < n and len(items) < _MAX_EMOJIS:
        matched_key = ""
        end_limit = min(n, i + max_len)
        for j in range(end_limit, i, -1):
            candidate = stripped[i:j]
            if candidate in labels:
                matched_key = candidate
                break
        if matched_key:
            if matched_key not in seen:
                seen.add(matched_key)
                names = labels[matched_key]
                zh_name = names[0] if names else ""
                en_name = names[1] if len(names) > 1 and names[1] and names[1] != zh_name else ""
                entry = f"{matched_key}={zh_name}({en_name})" if en_name else f"{matched_key}={zh_name}"
                if total_len + len(entry) + 2 > _MAX_CHARS:
                    break
                items.append(entry)
                total_len += len(entry) + 2
            i += len(matched_key)
        else:
            i += 1
    if not items:
        return ""
    return "\n[本条消息小表情含义] " + "；".join(items)


def append_emoji_semantics(text: str) -> str:
    hint = extract_emoji_semantics(text)
    return f"{text}{hint}" if hint else text
