"""Bounded, append-only diagram declarations in the answer stream."""
from __future__ import annotations

import json
import re
from xml.etree import ElementTree as ET

from app.domain.safe_svg import NATIVE_MAX_NODES, NATIVE_MAX_SOURCE_BYTES, SVG_NS, TAGS, validate_illustration_svg
from app.services.svg_controls import compile_control

ID = re.compile(r"[a-zA-Z0-9_-]{1,70}\Z")
DRAWABLE = {"path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text"}
PARENTS = {"g", "text", "tspan"}
MAX_LINE = 12_000


class SvgDeclaration:
    def __init__(self, block_id: str):
        self.block_id = block_id
        self.view_box = ""
        self.title = ""
        self.display_mode = "inline"
        self.nodes: dict[str, tuple[str, int, ET.Element]] = {}
        self.controls: set[str] = set()
        self.bytes = 0
        self.text_size = 0
        self.attempted_header = False
        self.has_content = False
        self.skipped = False

    def feed_line(self, line: str) -> list[dict]:
        if not line.strip():
            return []
        try:
            if len(line.encode("utf-8")) > MAX_LINE:
                raise ValueError("SVG line too large")
            value = json.loads(line)
            if not isinstance(value, dict):
                raise ValueError("Expected an SVG object")
            if not self.attempted_header:
                self.attempted_header = True
                box, title = value.get("viewBox"), value.get("title")
                display_mode = value.get("display_mode", "inline")
                if (set(value) - {"viewBox", "title", "display_mode"} or "viewBox" not in value or "title" not in value
                    or not isinstance(box, list)
                    or len(box) != 4 or any(type(n) not in {int, float} or not -10000 <= n <= 10000 for n in box)
                    or not isinstance(title, str) or not title.strip() or len(title) > 240
                    or display_mode not in {"inline", "artifact"}):
                    raise ValueError("Invalid SVG header")
                view_box = " ".join(str(n) for n in box)
                validate_illustration_svg(f'<svg viewBox="{view_box}"><rect/></svg>', native=True)
                self.bytes = len(_serialize(_root(view_box)).encode("utf-8"))
                self.view_box, self.title, self.display_mode = view_box, title.strip(), display_mode
                return [{"op": "start", "block_id": self.block_id, "view_box": self.view_box,
                         "title": self.title, "display_mode": self.display_mode}]
            if not self.view_box:
                return []
            if "control" in value:
                if len(value) != 1 or not self.has_content:
                    return []
                control = compile_control(value["control"], self.nodes, self.controls)
                if control is None:
                    return []
                self.controls.add(control["name"])
                return [{"op": "control", "block_id": self.block_id, "control": control}]
            node = self._node(value)
            return [{"op": "node", "block_id": self.block_id, "node": node}]
        except (ValueError, TypeError, RecursionError, UnicodeError, ET.ParseError):
            self.attempted_header = True
            self.skipped = True
            return []

    def _node(self, value: dict) -> dict:
        node_id, parent, tag = value.get("id"), value.get("parent_id"), value.get("tag")
        # Models often name only groups referenced by parent_id.
        if node_id is None or node_id == "":
            index = len(self.nodes)
            while f"_auto{index}" in self.nodes:
                index += 1
            node_id = f"_auto{index}"
        attrs, text = value.get("attrs", {}), value.get("text", "")
        if (set(value) - {"id", "parent_id", "tag", "attrs", "text"}
            or not isinstance(node_id, str) or not ID.fullmatch(node_id) or node_id in self.nodes
            or not isinstance(tag, str) or tag not in TAGS or tag == "svg"
            or not isinstance(attrs, dict) or len(attrs) > 24
            or not isinstance(text, str) or self.text_size + len(text) > 4000
            or len(self.nodes) >= NATIVE_MAX_NODES):
            raise ValueError("Invalid SVG node")
        parent_entry = None
        if parent is not None:
            if not isinstance(parent, str) or parent not in self.nodes:
                raise ValueError("Missing SVG parent")
            parent_entry = self.nodes[parent]
            if parent_entry[0] not in PARENTS or (parent_entry[0] in {"text", "tspan"} and tag != "tspan"):
                raise ValueError("Invalid SVG parent")
        depth = parent_entry[1] + 1 if parent_entry else 1
        if depth > 8 or any(not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9-]*", k) or k in {"id", "xmlns"}
                           or type(v) not in {str, int, float} for k, v in attrs.items()):
            raise ValueError("Invalid SVG attributes")
        node_attrs = {k: str(v).strip() for k, v in attrs.items()}
        element = ET.Element(tag, node_attrs)
        element.text = text
        markup = _serialize(element)
        cost = len(markup.encode("utf-8"))
        if self.bytes + cost > NATIVE_MAX_SOURCE_BYTES:
            raise ValueError("SVG budget exceeded")
        # Reuse the static allowlist; the sentinel only makes isolated groups
        # and labels valid during validation and is never emitted or stored.
        validate_illustration_svg(f'<svg viewBox="{self.view_box}"><rect/>{markup}</svg>', native=True)
        self.nodes[node_id] = (tag, depth, element)
        self.bytes += cost
        self.text_size += len(text)
        self.has_content |= tag in DRAWABLE
        return {"id": node_id, "parent_id": parent, "tag": tag, "attrs": node_attrs, "text": text}

    def finish(self, *, interrupted: bool = False) -> dict:
        return {"op": "end", "block_id": self.block_id,
                "state": ("removed" if not self.has_content else
                          "partial" if interrupted or self.skipped else "complete")}


def _root(view_box: str) -> ET.Element:
    return ET.Element("svg", {"xmlns": SVG_NS, "viewBox": view_box})


def _serialize(element: ET.Element) -> str:
    # Explicit closing tags keep byte accounting exact when children arrive later.
    return ET.tostring(element, encoding="unicode", short_empty_elements=False)


def render_svg_markup(data: dict) -> str:
    """Serialize validated nodes for preview, export and artifact comparison."""
    root = _root(data["view_box"])
    elements = {None: root}
    for node in data["nodes"]:
        element = ET.SubElement(elements[node["parent_id"]], node["tag"], node["attrs"])
        element.text = node["text"]
        elements[node["id"]] = element
    return _serialize(root)
