from __future__ import annotations

import base64
import html
import io
import json
import re
import zipfile
from collections.abc import Callable
from typing import Literal
from xml.sax.saxutils import escape as xml_escape

from PIL import Image, ImageDraw

from app.core.errors import AppError
from app.domain.models import StudyNote

FileResolver = Callable[[str], tuple[bytes, str, str] | None]

_SAFE_FILENAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')
_COLOR_MAP = {
    "gray": "6B7280",
    "brown": "92400E",
    "red": "DC2626",
    "orange": "EA580C",
    "yellow": "CA8A04",
    "green": "16A34A",
    "blue": "2563EB",
    "purple": "7C3AED",
    "pink": "DB2777",
    "default": None,
}
_HIGHLIGHT_MAP = {
    "yellow": "yellow",
    "green": "green",
    "blue": "cyan",
    "pink": "magenta",
    "purple": "darkMagenta",
    "red": "red",
    "gray": "lightGray",
    "orange": "darkYellow",
    "brown": "darkRed",
    "default": None,
}
_MAX_EMU_WIDTH = 5_400_000  # ~15 cm in EMU (fits A4 with standard margins)
_MAX_EMU_HEIGHT = 6_800_000


def sanitize_export_filename(title: str | None, ext: str) -> str:
    stem = _SAFE_FILENAME_RE.sub("_", (title or "").strip()).strip(" .")
    if not stem:
        stem = "学习笔记"
    return f"{stem[:120]}.{ext}"


def _render_drawing_png(block: dict) -> bytes:
    image = Image.new("RGB", (1200, 675), "white")
    draw = ImageDraw.Draw(image)
    raw_ink = (block.get("props") or {}).get("ink") or "[]"
    try:
        strokes = json.loads(raw_ink) if isinstance(raw_ink, str) else raw_ink
    except (TypeError, ValueError):
        strokes = []
    for stroke in strokes:
        points = [tuple(point) for point in stroke.get("points") or [] if len(point) >= 2]
        if not points:
            continue
        color = stroke.get("color") or "#202733"
        width = 24 if color.lower() == "#ffffff" else 4
        if len(points) >= 2:
            draw.line(points, fill=color, width=width, joint="curve")
        for x, y in (points[0], points[-1]):
            radius = width / 2
            draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color)
    output = io.BytesIO()
    image.save(output, "PNG")
    return output.getvalue()


def _normalize_image_png(raw: bytes) -> tuple[bytes, int, int] | None:
    try:
        with Image.open(io.BytesIO(raw)) as img:
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGBA" if "A" in img.getbands() else "RGB")
            width, height = img.size
            buf = io.BytesIO()
            img.save(buf, "PNG")
            return buf.getvalue(), max(1, width), max(1, height)
    except Exception:
        return None


def _resolve_block_image(
    block: dict,
    resolve_file: FileResolver | None,
) -> tuple[bytes, int, int, str] | None:
    if block.get("type") == "drawing":
        png = _render_drawing_png(block)
        return png, 1200, 675, "手写画板"
    props = block.get("props") or {}
    url = str(props.get("url") or "")
    caption = str(props.get("caption") or props.get("name") or "")
    raw: bytes | None = None
    if url.startswith("lg-file:") and resolve_file is not None:
        resolved = resolve_file(url[8:])
        if resolved is not None:
            raw = resolved[0]
    elif url.startswith("data:image/") and ";base64," in url:
        try:
            raw = base64.b64decode(url.split(";base64,", 1)[1])
        except Exception:
            raw = None
    if raw is None:
        return None
    normalized = _normalize_image_png(raw)
    if normalized is None:
        return None
    png, width, height = normalized
    return png, width, height, caption


def _plain_inline(content) -> str:
    if isinstance(content, list):
        return "".join(_plain_inline(item) for item in content)
    if isinstance(content, dict):
        if content.get("type") == "link":
            return _plain_inline(content.get("content"))
        return str(content.get("text") or _plain_inline(content.get("content")))
    return str(content or "")


# ---------------------------------------------------------------------------
# PDF export (PyMuPDF Story HTML -> Vector PDF with full CJK support)
# ---------------------------------------------------------------------------

_PDF_CSS = """
body {
  font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Hiragino Sans GB", "SimHei", sans-serif;
  font-size: 11pt;
  line-height: 1.65;
  color: #1f2937;
}
h1.doc-title {
  font-size: 20pt;
  font-weight: bold;
  color: #111827;
  margin: 0 0 14pt 0;
  padding-bottom: 8pt;
  border-bottom: 1pt solid #e5e7eb;
}
h1 { font-size: 16pt; font-weight: bold; color: #111827; margin: 14pt 0 6pt 0; }
h2 { font-size: 13.5pt; font-weight: bold; color: #111827; margin: 12pt 0 5pt 0; }
h3 { font-size: 12pt; font-weight: bold; color: #1f2937; margin: 10pt 0 4pt 0; }
p { margin: 0 0 7pt 0; }
blockquote {
  margin: 6pt 0 8pt 0;
  padding: 4pt 10pt;
  border-left: 3pt solid #9ca3af;
  color: #4b5563;
  background-color: #f9fafb;
}
pre {
  font-family: "Consolas", "Courier New", monospace;
  font-size: 9.5pt;
  background-color: #f3f4f6;
  padding: 8pt 10pt;
  margin: 6pt 0 8pt 0;
  white-space: pre-wrap;
}
code {
  font-family: "Consolas", "Courier New", monospace;
  font-size: 9.5pt;
  background-color: #f3f4f6;
}
ul, ol { margin: 4pt 0 8pt 18pt; padding: 0; }
li { margin: 2pt 0; }
table {
  width: 100%;
  border-collapse: collapse;
  margin: 8pt 0 10pt 0;
  font-size: 10pt;
}
td, th {
  border: 0.75pt solid #d1d5db;
  padding: 5pt 7pt;
  vertical-align: top;
}
.img-wrap { margin: 8pt 0 10pt 0; text-align: center; }
.img-wrap img { max-width: 100%; height: auto; }
.caption { font-size: 9pt; color: #6b7280; margin-top: 3pt; }
.attachment {
  margin: 6pt 0;
  padding: 5pt 8pt;
  background-color: #f9fafb;
  border: 0.75pt solid #e5e7eb;
  font-size: 10pt;
  color: #374151;
}
.nested { margin-left: 16pt; }
a { color: #2563eb; text-decoration: underline; }
"""


def _inline_to_html(content) -> str:
    if isinstance(content, str):
        return html.escape(content)
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for item in content:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "link":
            href = html.escape(str(item.get("href") or ""), quote=True)
            inner = _inline_to_html(item.get("content"))
            parts.append(f'<a href="{href}">{inner}</a>')
            continue
        text = html.escape(str(item.get("text") or "")).replace("\n", "<br/>")
        styles = item.get("styles") or {}
        if styles.get("code"):
            text = f"<code>{text}</code>"
        if styles.get("bold"):
            text = f"<strong>{text}</strong>"
        if styles.get("italic"):
            text = f"<em>{text}</em>"
        if styles.get("underline"):
            text = f"<u>{text}</u>"
        if styles.get("strike"):
            text = f"<s>{text}</s>"
        css_bits: list[str] = []
        text_color = _COLOR_MAP.get(str(styles.get("textColor") or ""))
        if text_color:
            css_bits.append(f"color:#{text_color}")
        bg_color = str(styles.get("backgroundColor") or "")
        if bg_color and bg_color != "default":
            bg_hex = _COLOR_MAP.get(bg_color)
            if bg_hex:
                css_bits.append(f"background-color:#{bg_hex}33")
            elif bg_color == "yellow":
                css_bits.append("background-color:#fef08a")
        if css_bits:
            text = f'<span style="{";".join(css_bits)}">{text}</span>'
        parts.append(text)
    return "".join(parts)


def _blocks_to_html(
    blocks: list[dict],
    resolve_file: FileResolver | None,
    assets: dict[str, bytes],
) -> str:
    out: list[str] = []
    idx = 0
    while idx < len(blocks):
        block = blocks[idx]
        btype = str(block.get("type") or "paragraph")
        if btype in ("bulletListItem", "numberedListItem"):
            tag = "ul" if btype == "bulletListItem" else "ol"
            items: list[str] = []
            while idx < len(blocks) and blocks[idx].get("type") == btype:
                cur = blocks[idx]
                inner = _inline_to_html(cur.get("content")) or "&nbsp;"
                children = cur.get("children") or []
                if children:
                    inner += _blocks_to_html(children, resolve_file, assets)
                items.append(f"<li>{inner}</li>")
                idx += 1
            out.append(f"<{tag}>{''.join(items)}</{tag}>")
            continue

        idx += 1
        props = block.get("props") or {}
        children = block.get("children") or []
        child_html = f'<div class="nested">{_blocks_to_html(children, resolve_file, assets)}</div>' if children else ""

        if btype == "heading":
            level = min(3, max(1, int(props.get("level") or 2)))
            text_html = _inline_to_html(block.get("content")) or "&nbsp;"
            out.append(f"<h{level}>{text_html}</h{level}>{child_html}")
        elif btype == "checkListItem":
            mark = "☑" if props.get("checked") else "☐"
            text_html = _inline_to_html(block.get("content")) or "&nbsp;"
            out.append(f"<p>{mark} {text_html}</p>{child_html}")
        elif btype == "quote":
            text_html = _inline_to_html(block.get("content")) or "&nbsp;"
            out.append(f"<blockquote>{text_html}{child_html}</blockquote>")
        elif btype == "codeBlock":
            code_text = html.escape(_plain_inline(block.get("content")))
            out.append(f"<pre>{code_text}</pre>{child_html}")
        elif btype == "table":
            rows = (block.get("content") or {}).get("rows") or []
            row_html: list[str] = []
            for row in rows:
                cells = row.get("cells") or []
                cell_html = "".join(f"<td>{_inline_to_html(cell) or '&nbsp;'}</td>" for cell in cells)
                row_html.append(f"<tr>{cell_html}</tr>")
            out.append(f"<table>{''.join(row_html)}</table>{child_html}")
        elif btype in ("image", "drawing"):
            resolved = _resolve_block_image(block, resolve_file)
            if resolved is not None:
                png_bytes, _, _, caption = resolved
                asset_name = f"asset_{len(assets) + 1}.png"
                assets[asset_name] = png_bytes
                cap_html = f'<div class="caption">{html.escape(caption)}</div>' if caption else ""
                out.append(f'<div class="img-wrap"><img src="{asset_name}" />{cap_html}</div>{child_html}')
            else:
                label = html.escape(str(props.get("name") or props.get("url") or "图片"))
                out.append(f'<div class="attachment">[图片] {label}</div>{child_html}')
        elif btype in ("video", "audio", "file"):
            label = html.escape(str(props.get("name") or props.get("url") or btype))
            kind_label = {"video": "视频", "audio": "音频", "file": "附件"}.get(btype, "附件")
            out.append(f'<div class="attachment">[{kind_label}] {label}</div>{child_html}')
        else:
            text_html = _inline_to_html(block.get("content"))
            if text_html:
                out.append(f"<p>{text_html}</p>{child_html}")
            elif child_html:
                out.append(child_html)
            else:
                out.append("<p>&nbsp;</p>")
    return "".join(out)


def export_note_pdf(note: StudyNote, resolve_file: FileResolver | None = None) -> bytes:
    try:
        import fitz
    except ImportError as exc:
        raise AppError(501, "pdf_export_unavailable", "当前环境未安装 PDF 导出组件 (PyMuPDF)。") from exc

    title = (note.title or "").strip() or "无标题笔记"
    assets: dict[str, bytes] = {}
    body_html = _blocks_to_html(note.blocks or [], resolve_file, assets)
    if not body_html:
        body_html = "<p></p>"
    full_html = (
        "<!DOCTYPE html><html><head><meta charset='utf-8'></head><body>"
        f"<h1 class='doc-title'>{html.escape(title)}</h1>"
        f"{body_html}</body></html>"
    )

    archive = fitz.Archive()
    for name, data in assets.items():
        archive.add(data, name)

    story = fitz.Story(html=full_html, user_css=_PDF_CSS, archive=archive)
    buf = io.BytesIO()
    writer = fitz.DocumentWriter(buf)
    mediabox = fitz.paper_rect("a4")
    where = mediabox + (48, 48, -48, -48)
    more = True
    while more:
        dev = writer.begin_page(mediabox)
        more, _ = story.place(where)
        story.draw(dev, None)
        writer.end_page()
    writer.close()
    return buf.getvalue()


# ---------------------------------------------------------------------------
# DOCX export (Pure-Python OOXML package with CJK fonts, tables, images)
# ---------------------------------------------------------------------------

_CONTENT_TYPES_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>"""

_RELS_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""

_STYLES_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:eastAsia="Microsoft YaHei" w:hAnsi="Calibri" w:cs="Calibri"/>
        <w:sz w:val="22"/>
        <w:szCs w:val="22"/>
        <w:color w:val="1F2937"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="140" w:line="320" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:before="0" w:after="240"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="40"/><w:szCs w:val="40"/><w:color w:val="111827"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/><w:color w:val="111827"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="200" w:after="100"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/><w:color w:val="111827"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="160" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/><w:color w:val="1F2937"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Quote">
    <w:name w:val="Quote"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:ind w:left="360"/>
      <w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="9CA3AF"/></w:pBdr>
    </w:pPr>
    <w:rPr><w:color w:val="4B5563"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="CodeBlock">
    <w:name w:val="Code Block"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>
      <w:spacing w:before="100" w:after="140" w:line="260" w:lineRule="auto"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Consolas" w:eastAsia="Microsoft YaHei" w:hAnsi="Consolas"/>
      <w:sz w:val="19"/><w:szCs w:val="19"/>
    </w:rPr>
  </w:style>
</w:styles>"""

_NUMBERING_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr>
    </w:lvl>
    <w:lvl w:ilvl="1">
      <w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/><w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="840" w:hanging="240"/></w:pPr>
    </w:lvl>
    <w:lvl w:ilvl="2">
      <w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="▪"/><w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="1200" w:hanging="240"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="2">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr>
    </w:lvl>
    <w:lvl w:ilvl="1">
      <w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/><w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="840" w:hanging="240"/></w:pPr>
    </w:lvl>
    <w:lvl w:ilvl="2">
      <w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%3."/><w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="1200" w:hanging="240"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>"""


class _DocxBuilder:
    def __init__(self, resolve_file: FileResolver | None):
        self.resolve_file = resolve_file
        self.rels: list[tuple[str, str, str, str | None]] = [
            ("rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles", "styles.xml", None),
            ("rId2", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering", "numbering.xml", None),
        ]
        self.media: dict[str, bytes] = {}
        self._next_rid = 3
        self._next_docpr = 1

    def _add_rel(self, rel_type: str, target: str, target_mode: str | None = None) -> str:
        rid = f"rId{self._next_rid}"
        self._next_rid += 1
        self.rels.append((rid, rel_type, target, target_mode))
        return rid

    def _run_xml(self, text: str, styles: dict | None = None, is_link: bool = False) -> str:
        styles = styles or {}
        rpr: list[str] = []
        if styles.get("bold"):
            rpr.append("<w:b/>")
        if styles.get("italic"):
            rpr.append("<w:i/>")
        if styles.get("underline") or is_link:
            rpr.append('<w:u w:val="single"/>')
        if styles.get("strike"):
            rpr.append("<w:strike/>")
        if styles.get("code"):
            rpr.append('<w:rFonts w:ascii="Consolas" w:eastAsia="Microsoft YaHei" w:hAnsi="Consolas"/>')
            rpr.append('<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>')
        color = _COLOR_MAP.get(str(styles.get("textColor") or ""))
        if is_link and not color:
            color = "2563EB"
        if color:
            rpr.append(f'<w:color w:val="{color}"/>')
        hl = _HIGHLIGHT_MAP.get(str(styles.get("backgroundColor") or ""))
        if hl:
            rpr.append(f'<w:highlight w:val="{hl}"/>')
        rpr_xml = f"<w:rPr>{''.join(rpr)}</w:rPr>" if rpr else ""

        lines = text.split("\n")
        inner: list[str] = []
        for i, line in enumerate(lines):
            if i > 0:
                inner.append("<w:br/>")
            if line:
                inner.append(f'<w:t xml:space="preserve">{xml_escape(line)}</w:t>')
        return f"<w:r>{rpr_xml}{''.join(inner)}</w:r>"

    def _inline_xml(self, content) -> str:
        if isinstance(content, str):
            return self._run_xml(content)
        if not isinstance(content, list):
            return ""
        out: list[str] = []
        for item in content:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "link":
                href = str(item.get("href") or "")
                children = item.get("content") or []
                if href.startswith(("http://", "https://", "mailto:")):
                    rid = self._add_rel(
                        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
                        href,
                        "External",
                    )
                    link_runs = "".join(
                        self._run_xml(str(c.get("text") or ""), c.get("styles"), is_link=True)
                        for c in children if isinstance(c, dict)
                    )
                    out.append(f'<w:hyperlink r:id="{rid}">{link_runs}</w:hyperlink>')
                else:
                    out.append(self._inline_xml(children))
            else:
                out.append(self._run_xml(str(item.get("text") or ""), item.get("styles")))
        return "".join(out)

    def _paragraph(self, runs_xml: str, style: str | None = None, ppr_extra: str = "") -> str:
        ppr_parts: list[str] = []
        if style:
            ppr_parts.append(f'<w:pStyle w:val="{style}"/>')
        if ppr_extra:
            ppr_parts.append(ppr_extra)
        ppr = f"<w:pPr>{''.join(ppr_parts)}</w:pPr>" if ppr_parts else ""
        return f"<w:p>{ppr}{runs_xml}</w:p>"

    def _image_paragraph(self, png_bytes: bytes, width: int, height: int, caption: str) -> str:
        name = f"image{len(self.media) + 1}.png"
        self.media[name] = png_bytes
        rid = self._add_rel(
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
            f"media/{name}",
        )
        cx = min(_MAX_EMU_WIDTH, max(1, width) * 9525)
        cy = int(cx * height / max(1, width))
        if cy > _MAX_EMU_HEIGHT:
            cy = _MAX_EMU_HEIGHT
            cx = int(cy * width / max(1, height))
        docpr_id = self._next_docpr
        self._next_docpr += 1
        drawing = (
            "<w:r><w:drawing>"
            '<wp:inline distT="0" distB="0" distL="0" distR="0" '
            'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">'
            f'<wp:extent cx="{cx}" cy="{cy}"/>'
            f'<wp:docPr id="{docpr_id}" name="{xml_escape(name)}"/>'
            '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
            '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
            '<pic:nvPicPr><pic:cNvPr id="0" name=""/><pic:cNvPicPr/></pic:nvPicPr>'
            f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
            f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
            '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
            "</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"
        )
        parts = [self._paragraph(drawing, ppr_extra='<w:jc w:val="center"/>')]
        if caption:
            cap_run = f'<w:r><w:rPr><w:sz w:val="18"/><w:color w:val="6B7280"/></w:rPr><w:t>{xml_escape(caption)}</w:t></w:r>'
            parts.append(self._paragraph(cap_run, ppr_extra='<w:jc w:val="center"/>'))
        return "".join(parts)

    def render_blocks(self, blocks: list[dict], depth: int = 0) -> list[str]:
        out: list[str] = []
        indent = f'<w:ind w:left="{depth * 360}"/>' if depth > 0 else ""
        for block in blocks:
            btype = str(block.get("type") or "paragraph")
            props = block.get("props") or {}
            if btype == "heading":
                level = min(3, max(1, int(props.get("level") or 2)))
                out.append(self._paragraph(self._inline_xml(block.get("content")), style=f"Heading{level}", ppr_extra=indent))
            elif btype == "bulletListItem":
                ilvl = min(2, depth)
                out.append(self._paragraph(self._inline_xml(block.get("content")), ppr_extra=f'<w:numPr><w:ilvl w:val="{ilvl}"/><w:numId w:val="1"/></w:numPr>'))
            elif btype == "numberedListItem":
                ilvl = min(2, depth)
                out.append(self._paragraph(self._inline_xml(block.get("content")), ppr_extra=f'<w:numPr><w:ilvl w:val="{ilvl}"/><w:numId w:val="2"/></w:numPr>'))
            elif btype == "checkListItem":
                mark = "☑ " if props.get("checked") else "☐ "
                out.append(self._paragraph(self._run_xml(mark) + self._inline_xml(block.get("content")), ppr_extra=indent))
            elif btype == "quote":
                out.append(self._paragraph(self._inline_xml(block.get("content")), style="Quote", ppr_extra=indent))
            elif btype == "codeBlock":
                code_text = _plain_inline(block.get("content"))
                out.append(self._paragraph(self._run_xml(code_text), style="CodeBlock", ppr_extra=indent))
            elif btype == "table":
                rows = (block.get("content") or {}).get("rows") or []
                row_xmls: list[str] = []
                for row in rows:
                    cells = row.get("cells") or []
                    cell_xmls = [
                        '<w:tc><w:tcPr><w:tcMar><w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar></w:tcPr>'
                        f"{self._paragraph(self._inline_xml(cell))}</w:tc>"
                        for cell in cells
                    ]
                    row_xmls.append(f"<w:tr>{''.join(cell_xmls)}</w:tr>")
                if row_xmls:
                    tbl_pr = (
                        "<w:tblPr>"
                        '<w:tblW w:w="5000" w:type="pct"/>'
                        "<w:tblBorders>"
                        '<w:top w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>'
                        '<w:left w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>'
                        '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>'
                        '<w:right w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>'
                        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>'
                        '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>'
                        "</w:tblBorders></w:tblPr>"
                    )
                    out.append(f"<w:tbl>{tbl_pr}{''.join(row_xmls)}</w:tbl>")
            elif btype in ("image", "drawing"):
                resolved = _resolve_block_image(block, self.resolve_file)
                if resolved is not None:
                    png_bytes, width, height, caption = resolved
                    out.append(self._image_paragraph(png_bytes, width, height, caption))
                else:
                    label = str(props.get("name") or props.get("url") or "图片")
                    out.append(self._paragraph(self._run_xml(f"[图片] {label}"), ppr_extra=indent))
            elif btype in ("video", "audio", "file"):
                label = str(props.get("name") or props.get("url") or btype)
                kind_label = {"video": "视频", "audio": "音频", "file": "附件"}.get(btype, "附件")
                out.append(self._paragraph(self._run_xml(f"[{kind_label}] {label}"), ppr_extra=indent))
            else:
                out.append(self._paragraph(self._inline_xml(block.get("content")), ppr_extra=indent))

            children = block.get("children") or []
            if children:
                out.extend(self.render_blocks(children, depth=depth + 1))
        return out

    def build(self, title: str, blocks: list[dict]) -> bytes:
        body_parts = [self._paragraph(self._run_xml(title), style="Title")]
        body_parts.extend(self.render_blocks(blocks))
        document_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f"<w:body>{''.join(body_parts)}"
            '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
            '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>'
            "</w:body></w:document>"
        )
        rel_nodes = []
        for rid, rel_type, target, target_mode in self.rels:
            mode_attr = f' TargetMode="{target_mode}"' if target_mode else ""
            rel_nodes.append(f'<Relationship Id="{rid}" Type="{rel_type}" Target="{xml_escape(target)}"{mode_attr}/>')
        doc_rels_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f"{''.join(rel_nodes)}</Relationships>"
        )
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("[Content_Types].xml", _CONTENT_TYPES_XML)
            zf.writestr("_rels/.rels", _RELS_XML)
            zf.writestr("word/document.xml", document_xml)
            zf.writestr("word/styles.xml", _STYLES_XML)
            zf.writestr("word/numbering.xml", _NUMBERING_XML)
            zf.writestr("word/_rels/document.xml.rels", doc_rels_xml)
            for name, data in self.media.items():
                zf.writestr(f"word/media/{name}", data)
        return buf.getvalue()


def export_note_docx(note: StudyNote, resolve_file: FileResolver | None = None) -> bytes:
    title = (note.title or "").strip() or "无标题笔记"
    return _DocxBuilder(resolve_file).build(title, note.blocks or [])


def export_study_note(
    note: StudyNote,
    fmt: Literal["pdf", "docx"],
    resolve_file: FileResolver | None = None,
) -> tuple[bytes, str, str]:
    filename = sanitize_export_filename(note.title, fmt)
    if fmt == "pdf":
        return export_note_pdf(note, resolve_file=resolve_file), "application/pdf", filename
    return (
        export_note_docx(note, resolve_file=resolve_file),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename,
    )
