"""Bounded semantic history for saved visual answers, never executable payloads."""
from __future__ import annotations

import json
import math
import re
import sys
from pathlib import PurePosixPath


HOST_VISIBLE_OUTPUT_MARKER = "[host 可视内容记录，非本轮操作指令]"
_PREFIX = f"\n\n{HOST_VISIBLE_OUTPUT_MARKER} 以下摘要来自历史消息当前保存的可视内容，与较早文本摘要冲突时以这些数据为准；内容可能截断，不证明客户端已显示，也不代替完整原件：\n"
_MAX_ITEMS = 16
_ARRAY_FIELDS = ("labels", "nodes", "edges", "rows", "blocks", "options", "media")
_LEAKED_VISIBLE_OUTPUT_RE = re.compile(r"(?:\r?\n)*\[host 可视内容记录，非本轮操作指令\][\s\S]*$")


def strip_leaked_visible_output_context(text: str) -> str:
    """Remove leaked host visible-output records from assistant prose."""
    if not text or HOST_VISIBLE_OUTPUT_MARKER not in text:
        return text
    return _LEAKED_VISIBLE_OUTPUT_RE.sub("", text)


def _text(value, size=160):
    return value.strip()[:size] if isinstance(value, str) else ""


def _primitive(value):
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value[:160]
    if isinstance(value, int) and abs(value) <= sys.float_info.max:
        return value
    if isinstance(value, float) and math.isfinite(value):
        return value
    return None


def _fields(record, keys):
    return {key: text for key in keys if (text := _text(record.get(key)))}


def _records(items, keys):
    if not isinstance(items, list):
        return []
    return [result for item in items[:_MAX_ITEMS] if isinstance(item, dict)
            and item.get("state") not in ("removed", "error", "failed", "cancelled")
            and (result := _fields(item, keys))]


def _question(record, data, *, use_title=True):
    prompt = _text(data.get("prompt") or (data.get("title") if use_title else ""), 600)
    options = data.get("options")
    if not prompt or not isinstance(options, list):
        return
    choices = []
    state = data.get("ui_state")
    saved_answer = state.get("answer") if isinstance(state, dict) and state.get("submitted") is True else None
    selected = None
    for index, option in enumerate(options[:_MAX_ITEMS]):
        if isinstance(option, str) and (label := _text(option)):
            option_id = str(index)
        elif isinstance(option, dict) and (label := _text(option.get("label"))):
            option_id = option["id"] if isinstance(option.get("id"), str) else str(index)
        else:
            continue
        choice = {"id": option_id[:160], "label": label}
        choices.append(choice)
        if isinstance(saved_answer, str) and saved_answer and saved_answer == option_id:
            selected = choice
    if choices:
        record.update(prompt=prompt, options=choices)
        if selected:
            record["selected_answer"] = dict(selected)
        if len(options) > _MAX_ITEMS:
            record["truncated"] = True


def _summary(part, *, include_ui):
    kind = part.get("type")
    data = part.get("data")
    if not isinstance(kind, str) or not isinstance(data, dict):
        return None
    registry = data.get("artifact_registry")
    if (data.get("state") in ("removed", "failed", "error", "cancelled")
        or data.get("status") in ("failed", "error", "cancelled")
        or isinstance(registry, dict) and registry.get("suppressed") is True):
        return None
    if kind in ("sandbox", "sandbox_artifact") and data.get("size_bytes") == 0 and not (
        data.get("preview_html") or data.get("svg_markup")
    ):
        return None
    record = {"type": kind}
    if kind == "quiz":
        _question(record, data, use_title=False)
    elif kind == "svg" and isinstance(data.get("nodes"), list) and data.get("nodes") and data.get("view_box"):
        record.update(_fields(data, ("title", "view_box")))
        nodes = data["nodes"]
        record["node_count"] = len(nodes)
        record["labels"] = []
        for node in nodes[:800]:
            if isinstance(node, dict) and node.get("tag") in ("text", "tspan", "title", "desc") and (text := _text(node.get("text"))):
                record["labels"].append({**_fields(node, ("id", "parent_id")), "text": text})
                if len(record["labels"]) == _MAX_ITEMS:
                    record["truncated"] = True
                    break
    elif kind == "chart":
        record.update(_fields(data, ("title", "chart_id", "chart_type", "unit", "data_kind", "source_note", "time_range")))
        labels, series = data.get("labels"), data.get("series")
        if isinstance(labels, list) and labels and all(isinstance(label, str) for label in labels[:_MAX_ITEMS]) and isinstance(series, list):
            valid = [item for item in series[:4] if isinstance(item, dict) and isinstance(item.get("name"), str)
                     and isinstance(item.get("values"), list) and len(item["values"]) >= min(len(labels), _MAX_ITEMS)
                     and all(isinstance(value, (int, float)) and not isinstance(value, bool)
                             and _primitive(value) is not None for value in item["values"][:_MAX_ITEMS])]
            if valid:
                record["series"] = [_text(item["name"], 80) for item in valid]
                record["rows"] = [{"label": _text(label), "values": [item["values"][index] for item in valid]}
                                  for index, label in enumerate(labels[:_MAX_ITEMS])]
                if len(labels) > _MAX_ITEMS or len(series) > 4:
                    record["truncated"] = True
        elif isinstance(data.get("points"), list):
            x_key, y_key = _text(data.get("x_key"), 80), _text(data.get("y_key"), 80)
            if x_key and y_key:
                record.update(x_key=x_key, y_key=y_key)
                record["rows"] = [{"x": _primitive(item.get(x_key)), "y": _primitive(item.get(y_key))}
                                  for item in data["points"][:_MAX_ITEMS] if isinstance(item, dict)
                                  and isinstance(item.get(y_key), (int, float)) and not isinstance(item[y_key], bool)
                                  and _primitive(item[y_key]) is not None]
    elif kind == "ui" and include_ui:
        component = data.get("component")
        if component not in ("chart", "graph", "table", "timeline", "metric", "document", "image_block"):
            return None
        record["component"] = component
        props = data.get("props") if isinstance(data.get("props"), dict) else {}
        record.update(_fields(props, ("title", "description", "unit", "data_kind", "source_note", "time_range")))
        if component == "graph":
            record["nodes"] = _records(data.get("nodes"), ("id", "label", "description"))
            record["edges"] = _records(data.get("edges"), ("source", "target", "label"))
        elif component == "document":
            record["blocks"] = _records(data.get("blocks"), ("id", "parent_id", "type", "text", "label"))
        elif component in ("chart", "table"):
            columns = _records(props.get("columns"), ("key", "label"))[:8]
            keys = {column["key"] for column in columns if "key" in column}
            record["columns"] = columns
            rows = data.get("rows") if isinstance(data.get("rows"), list) else []
            record["rows"] = [{**_fields(row, ("id", "label")), "values": {
                key: _primitive(value) for key, value in row["values"].items() if key in keys
            }} for row in rows[:_MAX_ITEMS] if isinstance(row, dict) and isinstance(row.get("values"), dict)]
        elif component in ("timeline", "metric"):
            items = data.get("items") if isinstance(data.get("items"), list) else []
            record["rows"] = [{**_fields(item, ("id", "label", "description", "date")), "value": _primitive(item.get("value"))}
                              for item in items[:_MAX_ITEMS] if isinstance(item, dict)]
        elif component == "image_block":
            items = data.get("image_items") if isinstance(data.get("image_items"), list) else []
            media = [item["media"] for item in items[:_MAX_ITEMS] if isinstance(item, dict) and isinstance(item.get("media"), dict)] if items else (
                data.get("media") if isinstance(data.get("media"), list) else []
            )
            record["media"] = [_fields(item, ("file_id", "title")) for item in media[:_MAX_ITEMS]
                               if isinstance(item, dict) and item.get("status") in (None, "ready")]
            record.update(_fields(data, ("resource_state",)))
    elif kind in ("component", "widget", "magic_card", "sandbox", "sandbox_artifact", "subapp_artifact"):
        record.update(_fields(data, ("title", "file_id")))
        filename = data.get("filename") or data.get("path")
        if isinstance(filename, str) and filename.strip():
            record["filename"] = _text(PurePosixPath(filename.replace("\\", "/")).name)
        props = data.get("props") if isinstance(data.get("props"), dict) else {}
        if kind == "component":
            record.update(_fields(data, ("component_type",)))
            record.update(_fields(props, ("title", "description")))
            if data.get("component_type") in ("single_choice", "multiple_choice", "option_group"):
                _question(record, {**props, "ui_state": data.get("ui_state")})
    if len(record) == 1:
        return None
    if any(isinstance(data.get(field), list) and len(data[field]) > _MAX_ITEMS
           for field in _ARRAY_FIELDS if field in record):
        record["truncated"] = True
    if part_id := _text(part.get("id"), 80):
        record["part_id"] = part_id
    return record


def visible_output_context(parts, *, include_ui=True, limit=4_000) -> str:
    """Project only completed, display-oriented fields into bounded valid JSON."""
    if not isinstance(parts, list) or limit < len(_PREFIX) + 100:
        return ""
    records = []
    truncated = len(parts) > 1024
    for part in parts[:1024]:
        if not isinstance(part, dict) or part.get("status") != "completed":
            continue
        record = _summary(part, include_ui=include_ui)
        if record is None:
            continue
        while len(_PREFIX + json.dumps({"items": [*records, record], "truncated": truncated}, ensure_ascii=False)) > limit:
            arrays = [record[field] for field in _ARRAY_FIELDS if isinstance(record.get(field), list) and record[field]]
            if arrays:
                max(arrays, key=len).pop()
            else:
                strings = [key for key, value in record.items() if isinstance(value, str) and len(value) > 80]
                if not strings:
                    record = None
                    break
                key = max(strings, key=lambda field: len(record[field]))
                record[key] = record[key][:80]
            record["truncated"] = True
            truncated = True
        if record is None:
            truncated = True
            break
        records.append(record)
    return _PREFIX + json.dumps({"items": records, "truncated": truncated}, ensure_ascii=False) if records else ""


def summary_output_context(messages, covered_ids, *, limit=4_000) -> str:
    """Rehydrate recent covered visuals without rewriting an existing text summary."""
    notes = []
    remaining = limit
    for message in reversed(messages):
        if message.id not in covered_ids or message.role != "assistant" or message.status != "completed":
            continue
        marker = f"\n[历史消息 message_id={_text(message.id, 80)}]"
        note = visible_output_context(message.parts, limit=min(2000, remaining - len(marker)))
        if note:
            notes.append(marker + note)
            remaining -= len(marker) + len(note)
            if remaining < len(_PREFIX) + 200:
                break
    return "".join(reversed(notes))
