"""Offline, static IM snapshots of completed answer visuals. Never execute model code."""
from __future__ import annotations

from html import escape
import math
from xml.etree import ElementTree as ET

from app.core.errors import AppError
from app.domain.safe_svg import validate_illustration_svg


def _text(value):
    return escape(str(value if value is not None else ""))


def _svg(data):
    markup = data.get("svg_markup") or data.get("svg") or data.get("fallback_svg")
    if markup:
        return validate_illustration_svg(markup, native=True)
    if not data.get("view_box") or not data.get("nodes"):
        return ""
    root = ET.Element("svg", {"xmlns": "http://www.w3.org/2000/svg", "viewBox": data["view_box"]})
    parents = {}
    for node in data["nodes"]:
        parent = parents.get(node.get("parent_id"), root)
        element = ET.SubElement(parent, node["tag"], node.get("attrs") or {})
        element.text = node.get("text") or ""
        parents[node["id"]] = element
    return validate_illustration_svg(ET.tostring(root, encoding="unicode"), native=True)


def _chart(data):
    props = data.get("props") or {}
    labels = data.get("labels") or [r.get("label", "") for r in data.get("rows", [])]
    series = data.get("series") or [
        {"name": c.get("label", c["key"]), "values": [r.get("values", {}).get(c["key"]) for r in data.get("rows", [])]}
        for c in props.get("columns", [])]
    numbers = [v for s in series for v in s.get("values", [])
               if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)]
    if not labels or not numbers:
        return ""
    low, high = min(0, min(numbers)), max(0, max(numbers))
    span = high - low or 1
    y = lambda v: 330 - (v - low) / span * 280
    step = 800 / max(1, len(labels))
    colors = ["#2563eb", "#d97706", "#059669", "#9333ea", "#dc2626", "#0891b2", "#db2777", "#475569"]
    nodes = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 430" role="img">']
    for i in range(5):
        value = low + span * i / 4
        nodes.append(f'<line x1="70" x2="880" y1="{y(value)}" y2="{y(value)}" stroke="#e2e8f0"/><text x="60" y="{y(value)+5}" text-anchor="end" font-size="13">{value:.4g}</text>')
    kind = data.get("chart_type") or props.get("chart_type", "line")
    if kind == "pie":
        values = series[0].get("values", [])
        total = sum(v for v in values if isinstance(v, (int, float)) and v > 0)
        if not total:
            return ""
        nodes = [nodes[0]]
        angle = -math.pi / 2
        for i, value in enumerate(values):
            if value is None or value <= 0:
                continue
            end = angle + value / total * 2 * math.pi
            color = colors[i % len(colors)]
            if value == total:
                nodes.append(f'<circle cx="300" cy="205" r="165" fill="{color}"/>')
            else:
                x1, y1 = 300 + 165 * math.cos(angle), 205 + 165 * math.sin(angle)
                x2, y2 = 300 + 165 * math.cos(end), 205 + 165 * math.sin(end)
                nodes.append(f'<path d="M300 205 L{x1} {y1} A165 165 0 {int(end-angle > math.pi)} 1 {x2} {y2} Z" fill="{color}"/>')
            nodes.append(f'<text x="510" y="{40+i*25}" fill="{color}">{_text(labels[i])}: {value:g} ({value/total:.1%})</text>')
            angle = end
    else:
        for si, series_item in enumerate(series[:8]):
            color = colors[si]
            points = []
            for i, value in enumerate(series_item.get("values", [])[:len(labels)]):
                if value is None or not isinstance(value, (int, float)) or not math.isfinite(value):
                    if points:
                        nodes.append(f'<polyline points="{" ".join(points)}" stroke="{color}" fill="none" stroke-width="3"/>')
                        points = []
                    continue
                x = 80 + (i + .5) * step
                if kind == "bar":
                    bar_w = step * .75 / len(series)
                    bx = x - step * .375 + si * bar_w
                    nodes.append(f'<rect x="{bx}" y="{min(y(0), y(value))}" width="{bar_w*.9}" height="{abs(y(value)-y(0))}" fill="{color}"/>')
                else:
                    points.append(f'{x},{y(value)}')
                    nodes.append(f'<circle cx="{x}" cy="{y(value)}" r="4" fill="{color}"/>')
            if points:
                nodes.append(f'<polyline points="{" ".join(points)}" stroke="{color}" fill="none" stroke-width="3"/>')
            name = series_item.get("name") or series_item.get("label") or f"Series {si+1}"
            nodes.append(f'<text x="{80+si*105}" y="410" fill="{color}" font-size="14">{_text(name)}</text>')
        for i, label in enumerate(labels):
            nodes.append(f'<text x="{80+(i+.5)*step}" y="360" text-anchor="middle" font-size="12">{_text(label)}</text>')
    return "".join(nodes) + "</svg>"


def visual_html(part_type: str, data: dict) -> str | None:
    """Build inert snapshots; return None for nonvisual or removed parts."""
    if (data.get("state") in {"removed", "failed", "error", "cancelled"}
        or data.get("status") in {"failed", "error", "cancelled"}
        or (data.get("artifact_registry") or {}).get("suppressed")):
        return None
    props = data.get("props") or {}
    title = data.get("title") or props.get("title") or ""
    if props.get("unit"):
        title = f"{title} ({props['unit']})"
    body = ""
    if data.get("svg_markup") or part_type == "svg":
        body = _svg(data)
    elif data.get("preview_html"):
        body = data["preview_html"]
    elif part_type == "chart" or data.get("component") == "chart":
        body = _chart(data)
    elif part_type == "ui":
        component = data.get("component")
        if component == "document":
            children = {}
            for node in data.get("blocks", []):
                children.setdefault(node.get("parent_id"), []).append(node)
            def render_nodes(parent=None, depth=0):
                if depth > 8:
                    return ""
                result = []
                for node in children.get(parent, []):
                    if node.get("state") != "completed":
                        continue
                    kind = node.get("type")
                    if node.get("visual"):
                        fragment = visual_html("ui", {**node["visual"], "component": "graph" if kind == "diagram" else kind}) or ""
                    elif node.get("svg") or node.get("fallback_svg"):
                        fragment = _svg(node)
                    else:
                        tag = "h3" if kind == "heading" else "pre" if kind == "code" else "p"
                        fragment = f'<{tag}>{_text(node.get("text") or node.get("label"))}</{tag}>'
                    result.append(fragment + render_nodes(node.get("id"), depth+1))
                return "".join(result)
            body = render_nodes()
        elif component == "table":
            columns = props.get("columns", [])
            body = "<table><tr>" + "".join(f'<th>{_text(c.get("label"))}</th>' for c in columns) + "</tr>"
            for row in data.get("rows", []):
                body += "<tr>" + "".join(f'<td>{_text(row.get("values", {}).get(c["key"]))}</td>' for c in columns) + "</tr>"
            body += "</table>"
        elif component in {"metric", "timeline"}:
            body = "".join(f'<p><b>{_text(i.get("date"))} {_text(i.get("label"))}: {_text(i.get("value"))}</b><br>{_text(i.get("description"))}</p>' for i in data.get("items", []))
        elif component == "graph":
            nodes = data.get("nodes", [])
            positions = {n["id"]: (140 + (i % 3)*300, 50 + (i//3)*100) for i, n in enumerate(nodes)}
            body = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 {max(100, math.ceil(len(nodes)/3)*100)}">'
            for edge in data.get("edges", []):
                if edge.get("source") not in positions or edge.get("target") not in positions:
                    continue
                x1, y1 = positions[edge["source"]]
                x2, y2 = positions[edge["target"]]
                body += f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="#94a3b8"/><text x="{(x1+x2)/2}" y="{(y1+y2)/2-8}" font-size="12">{_text(edge.get("label"))}</text>'
            for node in nodes:
                x, y = positions[node["id"]]
                body += f'<rect x="{x-110}" y="{y-20}" width="220" height="40" rx="8" fill="#eff6ff" stroke="#2563eb"/><text x="{x}" y="{y+5}" text-anchor="middle">{_text(node.get("label"))}</text>'
            body += "</svg>"
    if not body:
        return None
    note = props.get("source_note") or data.get("source_note") or ""
    sources = data.get("sources") or []
    if sources:
        note += " " + "; ".join(str(s.get("title") or "") + " " + str(s.get("url") or "") for s in sources[:8] if isinstance(s, dict))
    if props.get("data_kind") == "example" and "示例" not in note:
        note = "示例数据 · " + note
    return f'<h2>{_text(title)}</h2>{body}<p>{_text(note)}</p>'


def render_visual_to_png(html: str) -> bytes:
    from app.services.im_media import _render_html_via_browser
    png = _render_html_via_browser(html)
    if not png:
        raise AppError(503, "im_visual_renderer_unavailable", "图片渲染失败，请检查 Chromium/Edge 浏览器安装")
    return png
