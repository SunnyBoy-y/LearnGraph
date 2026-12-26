"""PDF-skill rendering helpers; recognition is supplied by a multimodal reader."""
from __future__ import annotations

import math
import re
from collections.abc import Callable
from typing import Any


RENDER_DPI = 150
MAX_VISUAL_PIXELS = 4_000_000
VisualReader = Callable[[bytes, str, str], str]


class VisionUnavailable(RuntimeError):
    pass


class VisionReadError(RuntimeError):
    pass


class VisionReadCancelled(RuntimeError):
    pass


def page_needs_vision(page: Any, native_text: str) -> bool:
    import pymupdf

    unrotated = page.rect * page.derotation_matrix
    for kind, bounds, *_rest in page.get_bboxlog():
        rect = pymupdf.Rect(bounds) & unrotated
        if rect.is_empty:
            continue
        if kind == "fill-image" or (not native_text and kind in {"fill-text", "stroke-text"}):
            return True
        if kind == "fill-path" or (kind == "stroke-path" and rect.width > 1 and rect.height > 1):
            if rect.get_area() < unrotated.get_area() * 0.9:
                return True
    return False


def render_pdf_page(page: Any) -> bytes:
    """Match pdf-processing/pdf_to_png: render the complete original page."""
    import pymupdf

    area = page.rect.get_area()
    if not math.isfinite(area) or area <= 0:
        raise ValueError("Invalid PDF page dimensions for visual reading")
    scale = min(RENDER_DPI / 72, math.sqrt(MAX_VISUAL_PIXELS / area))
    pixmap = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csRGB, alpha=False)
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
