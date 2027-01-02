"""PDF-skill rendering helpers; recognition is supplied by a multimodal reader."""
from __future__ import annotations

import math
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any


RENDER_DPI = 150
MAX_VISUAL_PIXELS = 4_000_000

@dataclass(frozen=True)
class VisualRenderSettings:
    dpi: int = RENDER_DPI
    max_pixels: int = MAX_VISUAL_PIXELS
    mask_native: bool = False


@dataclass(frozen=True)
class VisualReadResult:
    text: str
    method: str = "multimodal"
    complete: bool = True
    warnings: tuple[str, ...] = ()


VisualReader = Callable[[bytes, str, str], str | VisualReadResult]


class VisionUnavailable(RuntimeError):
    pass


class VisionReadError(RuntimeError):
    pass


class VisionReadCancelled(RuntimeError):
    pass


def page_needs_vision(page: Any, native_text: str) -> bool:
    import pymupdf

    unrotated = page.rect * page.derotation_matrix
    paths = False
    text_centers = []
    for kind, bounds, *_rest in page.get_bboxlog():
        rect = pymupdf.Rect(bounds) & unrotated
        if rect.is_empty:
            continue
        if kind == "fill-image" or (not native_text and kind in {"fill-text", "stroke-text"}):
            return True
        if kind in {"fill-text", "stroke-text"}:
            text_centers.append(((rect.x0 + rect.x1) / 2, (rect.y0 + rect.y1) / 2))
        if kind == "fill-path" or (kind == "stroke-path" and rect.width > 1 and rect.height > 1):
            if rect.get_area() < unrotated.get_area() * 0.9:
                paths = True
    if not paths:
        return False
    if not text_centers or not native_text:
        return True
    # Browser PDF exports paint a path for every shaded cell, rule and
    # callout. Only discount text-backed boxes; unlabelled bars, compound
    # paths, connectors and outlined glyphs still need the visual reader.
    drawings = page.get_cdrawings()
    if not drawings or len(drawings) * len(text_centers) > 500_000:
        return True
    for drawing in drawings:
        rect = pymupdf.Rect(drawing["rect"]) & unrotated
        if rect.is_empty or rect.get_area() >= unrotated.get_area() * 0.9:
            continue
        short, long = sorted((rect.width, rect.height))
        if short <= 1.5 or (short <= 2.5 and long >= 10 * short):
            continue
        items = drawing["items"]
        box = len(items) == 1 and items[0][0] == "re"
        if not box and len(items) <= 40:
            # Rounded boxes have four axis-aligned sides joined by Beziers.
            lines = [item for item in items if item[0] == "l"]
            box = (len(lines) == 4 and all(i[0] in {"l", "c"} for i in items)
                   and all(a[0] == b[0] or a[1] == b[1] for _, a, b in lines))
        if not box or not any(rect.x0 <= x <= rect.x1 and rect.y0 <= y <= rect.y1 for x, y in text_centers):
            return True
    return False


def render_pdf_page(page: Any, *, settings: VisualRenderSettings | None = None, native_text: str = "") -> bytes:
    """Match pdf-processing/pdf_to_png: render the complete original page."""
    import pymupdf

    area = page.rect.get_area()
    if not math.isfinite(area) or area <= 0:
        raise ValueError("Invalid PDF page dimensions for visual reading")
    settings = settings or VisualRenderSettings()
    scale = min(settings.dpi / 72, math.sqrt(settings.max_pixels / area))
    matrix = pymupdf.Matrix(scale, scale)
    pixmap = page.get_pixmap(matrix=matrix, colorspace=pymupdf.csRGB, alpha=False)
    if settings.mask_native:
        dpi = max(72, round(scale * 72))
        pixmap.set_dpi(dpi, dpi)
    if settings.mask_native and native_text:
        # OCRmyPDF's mixed-page approach: avoid re-recognizing reliable native
        # words. Multimodal readers still receive the unmodified full page.
        for word in page.get_text("words"):
            rect = pymupdf.Rect(word[:4]) * page.rotation_matrix * matrix
            rect -= (pixmap.x, pixmap.y, pixmap.x, pixmap.y)
            pixmap.set_rect(rect.irect, (255, 255, 255))
    return pixmap.tobytes("png")


def additional_visual_text(native_text: str, recognized_text: str) -> str:
    """Keep native text exact even if a model repeats it in its response."""
    def key(value: str) -> str:
        return re.sub(r"\W+", "", value, flags=re.UNICODE).casefold()

    native = key(native_text)
    lines: list[str] = []
    for line in recognized_text.splitlines():
        normalized = key(line)
        if normalized and native and normalized in native:
            continue
        lines.append(line)
    return "\n".join(lines).strip()
