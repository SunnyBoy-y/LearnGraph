from __future__ import annotations

import io
import importlib.util
import re
import threading
import zipfile
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

from app.services.document_visual import VisualReader, VisualReadResult, VisualRenderSettings, VisionReadCancelled, VisionReadError, VisionUnavailable

PageProgress = Callable[[int, int], None]
_pdf_lock = threading.Lock()


@contextmanager
def _render_source(payload: bytes):
    import pymupdf

    # Serialize MuPDF access, never the remote model call or database writes.
    with _pdf_lock:
        document = pymupdf.open(stream=payload, filetype="pdf")
    try:
        yield document
    finally:
        with _pdf_lock:
            document.close()


class DocumentParseError(RuntimeError):
    pass


class ProcessorUnavailable(DocumentParseError):
    pass


def selected_pdf_images(payload: bytes, pages: list[int], *, max_pixels: int) -> list[bytes]:
    from app.services.document_visual import render_pdf_page

    settings = VisualRenderSettings(dpi=144, max_pixels=max_pixels)
    with _render_source(payload) as document, _pdf_lock:
        if document.needs_pass or any(not 1 <= page <= len(document) for page in pages):
            raise DocumentParseError("PDF is locked or the requested page is out of range")
        return [render_pdf_page(document[page - 1], settings=settings) for page in pages]


@dataclass(frozen=True)
class ParsedChunk:
    locator: str
    content: str


@dataclass(frozen=True)
class ParsedDocument:
    parser_name: str
    parser_version: str
    chunks: list[ParsedChunk]
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ParserCapability:
    capability_id: str
    mode: str
    extensions: list[str]
    available: bool
    parser_name: str | None
    reason: str


IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff"]
LOCAL_TEXT_EXTENSIONS = {
    ".txt",
    ".md",
    ".markdown",
    ".html",
    ".htm",
    ".csv",
    ".log",
    ".ini",
    ".cfg",
    ".conf",
    ".toml",
    ".yaml",
    ".yml",
    ".json",
    ".xml",
    ".css",
    ".scss",
    ".less",
    ".py",
    ".pyi",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".java",
    ".go",
    ".rs",
    ".c",
    ".cc",
    ".cpp",
    ".h",
    ".hpp",
    ".cs",
    ".rb",
    ".php",
    ".swift",
    ".kt",
    ".kts",
    ".scala",
    ".sql",
    ".sh",
    ".bash",
    ".zsh",
    ".ps1",
    ".r",
    ".vue",
    ".svelte",
    ".dart",
    ".lua",
    ".pl",
    ".pm",
}
BUILT_IN_DOCUMENT_EXTENSIONS = {".pdf", ".docx", ".pptx", ".xls", ".xlsx"}
ISOLATED_DOCUMENT_EXTENSIONS = {".doc"}


def parser_capabilities(
    *,
    legacy_doc_available: bool = False,
    legacy_doc_reason: str | None = None,
    vision_available: bool = False,
    vision_reason: str | None = None,
    ocr_available: bool = False,
    ocr_reason: str | None = None,
) -> list[ParserCapability]:
    pdf_available = importlib.util.find_spec("pypdf") is not None
    pillow_available = importlib.util.find_spec("PIL") is not None
    renderer_available = importlib.util.find_spec("pymupdf") is not None
    visual_reason = vision_reason or "Configure an image-capable multimodal model to read rendered pages and images."
    return [
        ParserCapability(
            capability_id="plain_text",
            mode="built_in",
            extensions=sorted(LOCAL_TEXT_EXTENSIONS),
            available=True,
            parser_name="local_text",
            reason="UTF-8 text and source code are parsed locally with stable line locators.",
        ),
        ParserCapability(
            capability_id="ooxml",
            mode="built_in",
            extensions=[".docx", ".pptx", ".xlsx"],
            available=True,
            parser_name="ooxml",
            reason="OOXML archives are read as inert XML; macros and embedded objects are not executed.",
        ),
        ParserCapability(
            capability_id="pdf_text",
            mode="built_in",
            extensions=[".pdf"],
            available=pdf_available,
            parser_name="pypdf" if pdf_available else None,
            reason=(
                "pypdf is installed for local page-level text extraction."
                if pdf_available
                else "The required pypdf package is not installed."
            ),
        ),
        ParserCapability(
            capability_id="pdf_vision",
            mode="optional",
            extensions=[".pdf"],
            available=pdf_available and renderer_available and vision_available,
            parser_name="pypdf+vision" if pdf_available and renderer_available and vision_available else None,
            reason=visual_reason if renderer_available else "PDF visual reading requires PyMuPDF.",
        ),
        ParserCapability(
            capability_id="pdf_ocr_fallback",
            mode="optional",
            extensions=[".pdf"],
            available=pdf_available and renderer_available and ocr_available,
            parser_name="pypdf+tesseract" if pdf_available and renderer_available and ocr_available else None,
            reason=ocr_reason or "Local OCR is a last resort only when no image-capable model is available.",
        ),
        ParserCapability(
            capability_id="image_ocr",
            mode="optional",
            extensions=list(IMAGE_EXTENSIONS),
            available=(vision_available or ocr_available) and pillow_available,
            parser_name=("multimodal_vision" if vision_available else "tesseract_ocr") if pillow_available and (vision_available or ocr_available) else None,
            reason=(visual_reason if vision_available else ocr_reason or visual_reason) if pillow_available else "Image reading requires Pillow.",
        ),
        ParserCapability(
            capability_id="image_vision",
            mode="optional",
            extensions=list(IMAGE_EXTENSIONS),
            available=vision_available and pillow_available,
            parser_name="multimodal_vision" if vision_available and pillow_available else None,
            reason=visual_reason if pillow_available else "Image visual reading also requires Pillow.",
        ),
        ParserCapability(
            capability_id="legacy_xls",
            mode="built_in",
            extensions=[".xls"],
            available=importlib.util.find_spec("xlrd") is not None,
            parser_name="xlrd" if importlib.util.find_spec("xlrd") is not None else None,
            reason=(
                "xlrd is installed for inert legacy Excel cell extraction."
                if importlib.util.find_spec("xlrd") is not None
                else "The required xlrd package is not installed."
            ),
        ),
        ParserCapability(
            capability_id="legacy_doc",
            mode="isolated",
            extensions=[".doc"],
            available=legacy_doc_available,
            parser_name="antiword" if legacy_doc_available else None,
            reason=(
                "Legacy Word text is extracted by antiword in the isolated, network-disabled sandbox."
                if legacy_doc_available
                else legacy_doc_reason
                or "The isolated antiword sandbox converter is unavailable."
            ),
        ),
        ParserCapability(
            capability_id="legacy_ppt",
            mode="isolated",
            extensions=[".ppt"],
            available=False,
            parser_name=None,
            reason="Legacy PowerPoint requires an isolated converter and is not supported.",
        ),
    ]


def parse_document(original_name: str, payload: bytes, *, visual_reader: VisualReader | None = None, render_settings: VisualRenderSettings | None = None, page_progress: PageProgress | None = None) -> ParsedDocument:
    extension = Path(original_name).suffix.casefold()
    if extension in LOCAL_TEXT_EXTENSIONS:
        return _parse_text(payload)
    if extension == ".docx":
        return _parse_docx(payload)
    if extension == ".pptx":
        return _parse_pptx(payload)
    if extension == ".xlsx":
        return _parse_xlsx(payload)
    if extension == ".xls":
        return _parse_xls(payload)
    if extension == ".pdf":
        return _parse_pdf(payload, visual_reader=visual_reader, render_settings=render_settings, page_progress=page_progress)
    if extension in IMAGE_EXTENSIONS:
        return _parse_image_vision(payload, visual_reader=visual_reader, render_settings=render_settings)
    if extension == ".doc":
        raise ProcessorUnavailable(
            "Legacy Word parsing must run through the isolated antiword sandbox"
        )
    if extension == ".ppt":
        raise ProcessorUnavailable(
            "Legacy PowerPoint requires an isolated converter and is not supported"
        )
    raise ProcessorUnavailable("No parser is available for this file type")


def _parse_text(payload: bytes) -> ParsedDocument:
    try:
        text = payload.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DocumentParseError("Text parser requires UTF-8") from exc
    chunks: list[ParsedChunk] = []
    block: list[str] = []
    block_start = 0
    lines = text.splitlines()
    for line_number, line in enumerate(lines, start=1):
        if line.strip():
            if not block:
                block_start = line_number
            block.append(line)
        elif block:
            chunks.append(
                ParsedChunk(
                    f"lines:{block_start}-{line_number - 1}",
                    "\n".join(block),
                )
            )
            block = []
    if block:
        chunks.append(
            ParsedChunk(
                f"lines:{block_start}-{len(lines)}",
                "\n".join(block),
            )
        )
    return _document("local_text", chunks)


def _docx_heading_level(paragraph: ElementTree.Element) -> int | None:
    for element in paragraph.iter():
        if element.tag.endswith("}pStyle"):
            val = ""
            for attr_key, attr_val in element.attrib.items():
                if attr_key.endswith("}val") or attr_key == "val":
                    val = str(attr_val or "").strip()
                    break
            if not val:
                continue
            lowered = val.casefold()
            if lowered == "title":
                return 1
            match = re.match(r"^(?:heading|标题)\s*([1-6])$", lowered)
            if match:
                return int(match.group(1))
    return None


def _docx_paragraph_text(paragraph: ElementTree.Element) -> str:
    return "".join(
        item.text or ""
        for item in paragraph.iter()
        if item.tag.endswith("}t")
    ).strip()


def _docx_table_markdown(table: ElementTree.Element) -> str:
    rows: list[list[str]] = []
    for row in table:
        if not row.tag.endswith("}tr"):
            continue
        cells: list[str] = []
        for cell in row:
            if not cell.tag.endswith("}tc"):
                continue
            parts = [
                _docx_paragraph_text(p)
                for p in cell.iter()
                if p.tag.endswith("}p")
            ]
            cell_text = " ".join(part for part in parts if part).replace("|", "\\|").strip()
            cells.append(cell_text)
        if any(cells):
            rows.append(cells)
    if not rows:
        return ""
    col_count = max(len(r) for r in rows)
    normalized = [r + [""] * (col_count - len(r)) for r in rows]
    header = "| " + " | ".join(normalized[0]) + " |"
    divider = "| " + " | ".join(["---"] * col_count) + " |"
    body = ["| " + " | ".join(r) + " |" for r in normalized[1:]]
    return "\n".join([header, divider, *body])


def _parse_docx(payload: bytes) -> ParsedDocument:
    archive = _open_office_archive(payload)
    try:
        root = _read_xml(archive, "word/document.xml")
        body = next((el for el in root if el.tag.endswith("}body")), None)
        paragraphs: list[ParsedChunk] = []
        paragraph_index = 0
        table_index = 0
        children = list(body) if body is not None else [el for el in root.iter() if el.tag.endswith("}p")]
        for child in children:
            if child.tag.endswith("}p"):
                paragraph_index += 1
                text = _docx_paragraph_text(child)
                if text:
                    level = _docx_heading_level(child)
                    if level is not None and not text.startswith("#"):
                        text = f"{'#' * level} {text}"
                    paragraphs.append(ParsedChunk(f"paragraph:{paragraph_index}", text))
            elif child.tag.endswith("}tbl"):
                md_table = _docx_table_markdown(child)
                if md_table:
                    table_index += 1
                    paragraphs.append(ParsedChunk(f"table:{table_index}", md_table))
        media_count = sum(
            1
            for name in archive.namelist()
            if name.startswith("word/media/") and not name.endswith("/")
        )
        return _document(
            "ooxml_docx",
            paragraphs,
            metadata={"table_count": table_index, "image_count": media_count},
        )
    finally:
        archive.close()


def _parse_pptx(payload: bytes) -> ParsedDocument:
    archive = _open_office_archive(payload)
    try:
        slide_names = sorted(
            (
                (int(match.group(1)), name)
                for name in archive.namelist()
                if (match := re.fullmatch(r"ppt/slides/slide(\d+)\.xml", name))
            ),
            key=lambda item: item[0],
        )
        # Moving a slide changes presentation order but not slideN.xml.
        if {"ppt/presentation.xml", "ppt/_rels/presentation.xml.rels"} <= set(archive.namelist()):
            deck = _read_xml(archive, "ppt/presentation.xml")
            relations = _read_xml(archive, "ppt/_rels/presentation.xml.rels")
            targets = {rel.get("Id"): rel.get("Target", "").removeprefix("/ppt/")
                       for rel in relations if rel.get("TargetMode") != "External"}
            ordered = []
            for item in deck.findall("./{*}sldIdLst/{*}sldId"):
                rid = next((v for k, v in item.attrib.items() if k.endswith("}id")), None)
                name = targets.get(rid, "")
                if not re.fullmatch(r"slides/slide\d+\.xml", name):
                    raise DocumentParseError("Invalid slide reference")
                ordered.append("ppt/" + name)
            if ordered:
                if len(ordered) != len(set(ordered)):
                    raise DocumentParseError("Duplicate slide reference")
                slide_names = list(enumerate(ordered, 1))
        chunks: list[ParsedChunk] = []
        for slide_number, name in slide_names:
            root = _read_xml(archive, name)
            text = "\n".join(
                item.text.strip()
                for item in root.iter()
                if item.tag.endswith("}t") and item.text and item.text.strip()
            )
            if text:
                chunks.append(ParsedChunk(f"slide:{slide_number}", text))
        return _document("ooxml_pptx", chunks, metadata={"page_count": len(slide_names)})
    finally:
        archive.close()


def _parse_xlsx(payload: bytes) -> ParsedDocument:
    archive = _open_office_archive(payload)
    try:
        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared_root = _read_xml(archive, "xl/sharedStrings.xml")
            for item in shared_root.iter():
                if item.tag.endswith("}si"):
                    shared_strings.append(
                        "".join(part.text or "" for part in item.iter() if part.tag.endswith("}t"))
                    )
        sheet_names = sorted(
            (
                (int(match.group(1)), name)
                for name in archive.namelist()
                if (match := re.fullmatch(r"xl/worksheets/sheet(\d+)\.xml", name))
            ),
            key=lambda item: item[0],
        )
        chunks: list[ParsedChunk] = []
        for sheet_index, name in sheet_names:
            root = _read_xml(archive, name)
            for row in (element for element in root.iter() if element.tag.endswith("}row")):
                values: list[str] = []
                for cell in (element for element in row if element.tag.endswith("}c")):
                    value = next((item.text for item in cell.iter() if item.tag.endswith("}v")), None)
                    cell_type = cell.attrib.get("t")
                    if cell_type == "s" and value is not None:
                        try:
                            value = shared_strings[int(value)]
                        except (ValueError, IndexError):
                            value = ""
                    elif cell_type == "inlineStr":
                        value = "".join(item.text or "" for item in cell.iter() if item.tag.endswith("}t"))
                    values.append((value or "").strip())
                if any(values):
                    row_number = row.attrib.get("r") or str(len(chunks) + 1)
                    chunks.append(
                        ParsedChunk(
                            f"sheet:{sheet_index}!row:{row_number}",
                            "\t".join(values),
                        )
                    )
        return _document("ooxml_xlsx", chunks)
    finally:
        archive.close()


def _parse_xls(payload: bytes) -> ParsedDocument:
    try:
        import xlrd
    except ImportError as exc:
        raise ProcessorUnavailable("Legacy Excel parsing requires xlrd") from exc
    workbook = None
    try:
        workbook = xlrd.open_workbook(file_contents=payload, on_demand=True)
        chunks: list[ParsedChunk] = []
        for sheet_index, sheet in enumerate(workbook.sheets(), start=1):
            for row_index in range(sheet.nrows):
                values = [str(value).strip() for value in sheet.row_values(row_index)]
                if any(values):
                    chunks.append(
                        ParsedChunk(
                            f"sheet:{sheet_index}!row:{row_index + 1}",
                            "\t".join(values),
                        )
                    )
    except Exception as exc:
        raise DocumentParseError("Legacy Excel parser could not extract cells") from exc
    finally:
        if workbook is not None:
            workbook.release_resources()
    return _document("xlrd", chunks, parser_version=str(xlrd.__version__))


def isolated_text_document(
    text: str,
    *,
    parser_name: str,
    parser_version: str,
) -> ParsedDocument:
    return _document(
        parser_name,
        [ParsedChunk("document", text)],
        parser_version=parser_version,
    )


def _parse_pdf(payload: bytes, *, max_pages: int | None = None, visual_reader: VisualReader | None = None, render_settings: VisualRenderSettings | None = None, page_progress: PageProgress | None = None) -> ParsedDocument:
    try:
        import pypdf
        from pypdf import PdfReader
    except ImportError as exc:
        raise ProcessorUnavailable("PDF parsing requires the optional pypdf processor") from exc
    try:
        reader = PdfReader(io.BytesIO(payload), strict=False)
        if reader.is_encrypted:
            raise DocumentParseError("PDF is encrypted; provide an unlocked copy before parsing")
        page_count = len(reader.pages)
        if max_pages is not None and page_count > max_pages:
            raise DocumentParseError("PDF exceeds this reader's page limit")
        pdf_outline: list[dict[str, Any]] = []
        try:
            raw_outline = getattr(reader, "outline", None) or []

            def _walk_outline(items: Any, level: int = 1) -> None:
                if not isinstance(items, list):
                    return
                for entry in items:
                    if isinstance(entry, list):
                        _walk_outline(entry, level=min(6, level + 1))
                        continue
                    title = getattr(entry, "title", None)
                    if not isinstance(title, str) or not title.strip():
                        continue
                    page_num: int | None = None
                    try:
                        page_num = int(reader.get_destination_page_number(entry)) + 1
                    except Exception:
                        page_num = None
                    pdf_outline.append(
                        {
                            "title": title.strip()[:160],
                            "level": level,
                            "page": page_num,
                        }
                    )
                    if len(pdf_outline) >= 500:
                        return

            _walk_outline(raw_outline)
        except Exception:
            pdf_outline = []
        chunks, visual_metadata = _pdf_chunks(reader, payload, visual_reader, render_settings, page_progress)
    except (DocumentParseError, VisionReadCancelled):
        raise
    except Exception as exc:
        raise DocumentParseError("PDF parser could not extract text") from exc
    return _document(
        "pypdf+vision" if visual_metadata["vision_pages"] else "pypdf+tesseract" if visual_metadata["ocr_pages"] else "pypdf",
        chunks,
        parser_version=str(pypdf.__version__),
        metadata={"page_count": page_count, "pdf_outline": pdf_outline, **visual_metadata},
    )


def _pdf_chunks(reader: Any, payload: bytes, visual_reader: VisualReader | None, render_settings: VisualRenderSettings | None, page_progress: PageProgress | None = None) -> tuple[list[ParsedChunk], dict[str, Any]]:
    from app.services.document_visual import additional_visual_text, page_needs_vision, render_pdf_page

    chunks: list[ParsedChunk] = []
    vision_pages: list[int] = []
    ocr_pages: list[int] = []
    warnings: list[str] = []
    complete = True
    with _render_source(payload) as document:
        for number, source_page in enumerate(reader.pages, start=1):
            try:
                native_text = (source_page.extract_text() or "").strip()
            except Exception:
                # Broken font encodings can make extraction fail on a page
                # whose rendered appearance is still perfectly readable.
                native_text = ""
            text = native_text
            with _pdf_lock:
                page = document[number - 1]
                needs_vision = page_needs_vision(page, native_text)
                image = render_pdf_page(page, settings=render_settings, native_text=native_text) if needs_vision and visual_reader is not None else None
                del page
            if needs_vision:
                try:
                    if visual_reader is None or image is None:
                        raise VisionUnavailable("请配置支持图片输入的多模态模型后重新解析。")
                    recognized = visual_reader(image, f"page:{number}", native_text)
                    result = recognized if isinstance(recognized, VisualReadResult) else VisualReadResult(recognized)
                    extra = additional_visual_text(native_text, result.text)
                    text = "\n".join(part for part in (native_text, extra) if part)
                    (ocr_pages if result.method == "ocr" else vision_pages).append(number)
                    complete = complete and result.complete
                    warnings.extend(result.warnings)
                except VisionReadCancelled:
                    raise
                except VisionUnavailable as exc:
                    if not native_text:
                        raise ProcessorUnavailable(f"PDF page {number}: {exc}") from exc
                    warnings.append(f"PDF page {number}: multimodal visual reading unavailable. {exc}")
                    complete = False
                except VisionReadError as exc:
                    raise DocumentParseError(f"PDF page {number}: {exc}") from exc
                except Exception as exc:
                    raise DocumentParseError(f"PDF visual reading failed on page {number}") from exc
            if text:
                chunks.append(ParsedChunk(f"page:{number}", text))
            if page_progress is not None:
                page_progress(number, len(reader.pages))
    return chunks, {
        "vision_pages": vision_pages,
        "ocr_pages": ocr_pages,
        "warnings": warnings,
        "text_complete": complete,
    }


def _parse_image_vision(payload: bytes, *, visual_reader: VisualReader | None, render_settings: VisualRenderSettings | None = None) -> ParsedDocument:
    if visual_reader is None:
        raise ProcessorUnavailable("请配置支持图片输入的多模态模型后重新解析。")
    try:
        from PIL import Image, ImageOps, ImageSequence
    except ImportError as exc:
        raise ProcessorUnavailable("Image visual reading requires Pillow") from exc
    chunks: list[ParsedChunk] = []
    ocr_images: list[int] = []
    warnings: list[str] = []
    complete = True
    render_settings = render_settings or VisualRenderSettings()
    try:
        with Image.open(io.BytesIO(payload)) as image:
            for number, frame in enumerate(ImageSequence.Iterator(image), start=1):
                with ImageOps.exif_transpose(frame).convert("RGBA") as rgba:
                    if rgba.width * rgba.height > render_settings.max_pixels:
                        scale = (render_settings.max_pixels / (rgba.width * rgba.height)) ** 0.5
                        rgba.thumbnail((max(1, int(rgba.width * scale)), max(1, int(rgba.height * scale))))
                    # Composite transparency onto white rather than turning
                    # transparent backgrounds black when converting to RGB.
                    with Image.new("RGB", rgba.size, "white") as rgb:
                        rgb.paste(rgba, mask=rgba.getchannel("A"))
                        buffer = io.BytesIO()
                        rgb.save(buffer, format="PNG", dpi=(render_settings.dpi, render_settings.dpi))
                recognized = visual_reader(buffer.getvalue(), f"image:{number}", "")
                result = recognized if isinstance(recognized, VisualReadResult) else VisualReadResult(recognized)
                if result.method == "ocr":
                    ocr_images.append(number)
                complete = complete and result.complete
                warnings.extend(result.warnings)
                chunks.append(ParsedChunk(f"image:{number}", result.text))
    except (DocumentParseError, VisionReadCancelled):
        raise
    except VisionUnavailable as exc:
        raise ProcessorUnavailable(str(exc)) from exc
    except VisionReadError as exc:
        raise DocumentParseError(str(exc)) from exc
    except Exception as exc:
        raise DocumentParseError("Image multimodal visual reading failed") from exc
    return _document(
        "tesseract_ocr" if ocr_images else "multimodal_vision", chunks, parser_version="1",
        metadata={"image_count": len(chunks), "ocr_images": ocr_images, "text_complete": complete, "warnings": warnings},
    )


def _open_office_archive(payload: bytes) -> zipfile.ZipFile:
    try:
        archive = zipfile.ZipFile(io.BytesIO(payload))
    except zipfile.BadZipFile as exc:
        raise DocumentParseError("Office file is not a valid OOXML archive") from exc
    infos = archive.infolist()
    if len(infos) > 2_000 or sum(info.file_size for info in infos) > 100 * 1024 * 1024:
        archive.close()
        raise DocumentParseError("Office archive exceeds parser safety limits")
    return archive


def _read_xml(archive: zipfile.ZipFile, name: str) -> ElementTree.Element:
    try:
        return ElementTree.fromstring(archive.read(name))
    except (KeyError, ElementTree.ParseError) as exc:
        raise DocumentParseError("Office document contains invalid XML") from exc


def _document(
    parser_name: str,
    chunks: list[ParsedChunk],
    *,
    parser_version: str = "1.0.0",
    metadata: dict[str, Any] | None = None,
) -> ParsedDocument:
    normalized = [
        ParsedChunk(chunk.locator, chunk.content.strip())
        for chunk in chunks
        if chunk.content and chunk.content.strip()
    ]
    if not normalized:
        raise DocumentParseError("The document contains no extractable text")
    return ParsedDocument(
        parser_name=parser_name,
        parser_version=parser_version,
        chunks=normalized,
        metadata=dict(metadata or {}),
    )
