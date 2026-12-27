"""Incremental JSON input for UI previews; never execute an unfinished command."""
from __future__ import annotations

import copy

from app.services.incremental_json import IncrementalJSONStream
from app.services.stream_ui import MAX_UI_BYTES


PROGRESSIVE_BLOCK_KEYS = ("text", "label", "caption")
PROGRESSIVE_ITEM_KEYS = ("label", "description")


class UIArgumentStream(IncrementalJSONStream):
    """A bounded JSON lexer. Only completed fields and inert text are exposed.

    Values remain attached to their path while containers are open. Escape and
    Unicode sequences are decoded only once complete, including surrogate pairs.
    The normal tool dispatcher still parses and validates the original full JSON.
    """

    def __init__(self) -> None:
        super().__init__(max_bytes=MAX_UI_BYTES, max_depth=24)
        self.last_count = -1

    def _apply_progressive_keys(self, target: dict, path: tuple, keys: tuple[str, ...]):
        if not (self.string and not self.key_string):
            return
        current_path = self._path()
        for key in keys:
            if current_path == path + (key,):
                decoded = self._decode_partial_string()
                if decoded is not None:
                    target[key] = decoded
                return

    def _preview(self):
        raw = self.root
        if not isinstance(raw, dict) or raw.get("op") not in {"mount", "patch"}:
            return None
        required = {"op", "block_id"} | ({"component"} if raw["op"] == "mount" else {"base_revision"})
        if any((key,) not in self.complete for key in required):
            return None
        if any(key in raw and not isinstance(raw[key], dict) for key in ("props", "upsert")):
            raise ValueError("UI props and upsert must be objects")
        if raw["op"] == "mount" and ("props", "title") not in self.complete:
            return None
        command = {key: raw[key] for key in required}
        command["props"] = {key: value for key, value in raw.get("props", {}).items()
                            if ("props", key) in self.complete}
        command["upsert"] = {}
        count = 0
        for collection in ("blocks", "rows", "nodes", "edges", "items", "image_items"):
            entries = []
            for index, value in enumerate(raw.get("upsert", {}).get(collection, [])):
                path = ("upsert", collection, index)
                if path in self.complete:
                    entries.append(value)
                    count += 1
                elif collection == "blocks" and isinstance(value, dict):
                    node = {key: item for key, item in value.items() if path + (key,) in self.complete}
                    self._apply_progressive_keys(node, path, PROGRESSIVE_BLOCK_KEYS)
                    node_type = node.get("type")
                    if ("id" in node and node_type in {"paragraph", "heading", "caption", "list", "quote", "code", "math", "rail_item"}
                            and (node_type != "rail_item" or (node.get("parent_id") and str(node.get("label", "")).strip()))):
                        node["state"] = "streaming"
                        entries.append(node)
                    elif ("id" in node and node_type in {"section", "stack", "row", "column", "columns", "grid", "card", "media_text",
                                                        "tabs", "accordion", "figure", "feature_list", "step_list", "status_list"}
                            and any(str(node.get(key, "")).strip() for key in ("label", "caption", "text"))):
                        node["state"] = "streaming"
                        entries.append(node)
                    elif "id" in node and node_type in {"svg", "chart", "metric", "table", "graph", "diagram", "timeline", "image_block"}:
                        # Establish a stable slot before the data or SVG object closes.
                        entries.append({key: node[key] for key in ("id", "parent_id", "type", "label", "alt", "image_layout", "aspect_ratio") if key in node} | {"state": "pending"})
                elif collection == "items" and isinstance(value, dict) and raw.get("component") != "metric":
                    item = {key: entry for key, entry in value.items() if path + (key,) in self.complete}
                    self._apply_progressive_keys(item, path, PROGRESSIVE_ITEM_KEYS)
                    if "id" in item and str(item.get("label", "")).strip():
                        entries.append(item)
            if entries:
                command["upsert"][collection] = entries
        # Bound persistence/SSE volume for token-sized chunks, but publish each
        # completed record immediately, even if the next record has not started.
        if (self.last is not None and count == self.last_count and self.since_emit < 128
                and command["props"] == self.last.get("props")):
            return None
        candidate = copy.deepcopy(command)
        if candidate == self.last:
            return None
        self.last = candidate
        self.last_count = count
        self.since_emit = 0
        return candidate
