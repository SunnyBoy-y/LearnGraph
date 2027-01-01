"""Decode a bounded raster attachment and prepare a separate copy for vision models."""

from __future__ import annotations

import base64
import struct
from dataclasses import dataclass, replace
from io import BytesIO

from PIL import Image, ImageOps

from app.core.errors import AppError
from app.providers.ports.model import ProviderChatMessage


DIRECT_FORMATS = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif"}
RASTER_FORMATS = (*DIRECT_FORMATS, "BMP", "TIFF", "ICO", "AVIF")
SOURCE_LIMIT = 96 * 1024 * 1024
PROVIDER_LIMIT = 4 * 1024 * 1024
_PNG_END = b"\x00\x00\x00\x00IEND\xaeB`\x82"


@dataclass(frozen=True)
class PreparedImage:
    mime: str
    content: bytes
    preview_frames: int = 0

    def data_url(self) -> str:
        return f"data:{self.mime};base64,{base64.b64encode(self.content).decode('ascii')}"


def read_original(storage, file) -> bytes:
    if file.size_bytes > SOURCE_LIMIT:
        raise AppError(
            413, "image_attachment_too_large",
            f"「{file.original_name}」超过系统可安全读取的 {SOURCE_LIMIT // 1024**2} MiB，无法生成预览。可以发送局部截图。",
            {"file_id": file.id, "max_bytes": SOURCE_LIMIT},
        )
    if file.storage_status == "stored":
        try:
            return storage.read_bytes(file.object_key, limit_bytes=SOURCE_LIMIT)
        except (AppError, OSError) as exc:
            if isinstance(exc, AppError) and exc.status_code in {401, 403}:
                raise
    raise AppError(
        409, "image_attachment_unavailable",
        f"系统暂时无法从文件库读取「{file.original_name}」，请稍后重试。", {"file_id": file.id},
    )


def input_report(parts: list[dict], total: int) -> dict:
    """Only include image positions, never file content or untrusted names."""
    positions = {part.get("image_index", index) for index, part in enumerate(parts, 1)}
    missing = [i for i in range(1, total + 1) if i not in positions]
    report: dict = {"image_count": len(parts)}
    notes = []
    if missing:
        report["unread_image_indices"] = missing
        notes.append(f"第 {'、'.join(map(str, missing))} 张图片未能读取，本次仅分析其余图片。")
    for part in parts:
        if frames := part.get("preview_frames"):
            notes.append(f"第 {part['image_index']} 张使用前 {frames} 帧或页面的静态预览。")
    if notes:
        report["image_notice"] = "".join(notes)
    return report


def compatible_messages(
    messages: list[ProviderChatMessage], *, count: int, max_encoded_bytes: int,
) -> list[ProviderChatMessage] | None:
    """Repack only the trailing images we added to this turn; never read URLs."""
    index = next((i for i in reversed(range(len(messages))) if messages[i].role == "user"), None)
    if index is None or count < 1:
        return None
    message = messages[index]
    parts = list(message.content_parts or [])
    slots = [i for i, part in enumerate(parts) if part.get("type") == "input_image"][-count:]
    if len(slots) != count:
        return None
    for slot, part in enumerate(parts):
        if slot not in slots:
            max_encoded_bytes -= len(
                part.get("video_url") or part.get("image_url") or (part.get("input_audio") or {}).get("data") or ""
            )
    limit = min(1536 * 1024, (max_encoded_bytes // count - 32) // 4 * 3)
    if limit < 1:
        return None
    for slot in slots:
        url = parts[slot].get("image_url") or ""
        if not isinstance(url, str) or len(url) > 2 * PROVIDER_LIMIT:
            return None
        header, delimiter, payload = url.partition(";base64,")
        if not delimiter or not header.startswith("data:") or header[5:] not in DIRECT_FORMATS.values():
            return None
        try:
            with _open(base64.b64decode(payload, validate=True)) as image:
                _check_pixels(image, 4096 * 4096)
                rgb = _rgb(_pixels(image, 2048))
                compact = _encode(rgb, limit, prefer_png=False, retry=True)
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
            return None
        parts[slot] = {**parts[slot], "image_url": compact.data_url()}
    if parts == message.content_parts:
        return None
    return [*messages[:index], replace(message, content_parts=parts), *messages[index + 1:]]


def _open(content: bytes) -> Image.Image:
    if content[4:8] == b"ftyp" and content[8:12] not in {b"avif", b"avis"}:
        # Do not register additional decoders globally for unrelated upload paths.
        from pillow_heif import HeifImageFile, is_supported

        if is_supported(content):
            return HeifImageFile(BytesIO(content))
    return Image.open(BytesIO(content), formats=RASTER_FORMATS)


def _check_pixels(image: Image.Image, max_pixels: int) -> None:
    if min(image.size) < 1:
        raise ValueError("empty image")
    if image.width * image.height > max_pixels:
        raise Image.DecompressionBombError("Image cannot be reduced safely")


def _pixels(image: Image.Image, max_edge: int) -> Image.Image:
    image.load()
    image.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
    ImageOps.exif_transpose(image, in_place=True)
    if image.mode.startswith("I;16"):
        # A direct conversion to 8-bit clips most of a 16-bit scan to white.
        image = image.point(lambda value: value * (1 / 257)).convert("L")
    alpha = "A" in image.getbands() or "transparency" in image.info
    mode = "RGBA" if alpha else "RGB"
    result = image.convert(mode) if image.mode != mode else image
    result.info.clear()
    return result


def _rgb(image: Image.Image) -> Image.Image:
    if image.mode == "RGB":
        return image
    background = Image.new("RGB", image.size, "white")
    background.paste(image, mask=image.getchannel("A"))
    return background


def _frame_preview(image: Image.Image, max_pixels: int) -> tuple[Image.Image, int]:
    # Seeking n_frames can walk an entire untrusted animation. Read a bounded
    # prefix, without modifying the decoder's canvas between frames.
    frames = []
    remaining = max_pixels
    for index in range(4):
        try:
            image.seek(index)
        except EOFError:
            break
        if image.width * image.height > remaining:
            break
        remaining -= image.width * image.height
        frames.append(_rgb(_pixels(image.copy(), 1536)))
    width = max(frame.width for frame in frames)
    height = max(frame.height for frame in frames)
    sheet = Image.new("RGB", (min(2, len(frames)) * width, ((len(frames) + 1) // 2) * height), "white")
    for index, frame in enumerate(frames):
        sheet.paste(frame, ((index % 2) * width, (index // 2) * height))
    return sheet, len(frames)


def _encode(image: Image.Image, limit: int, *, prefer_png: bool, frames: int = 0, retry: bool = False) -> PreparedImage:
    if prefer_png:
        buffer = BytesIO()
        image.save(buffer, "PNG")
        if buffer.tell() <= limit:
            return PreparedImage("image/png", buffer.getvalue(), frames)
    rgb = _rgb(image)
    for quality in ((82, 75, 70) if retry else (92, 84, 78, 74)):
        buffer = BytesIO()
        rgb.save(buffer, "JPEG", quality=quality)
        if buffer.tell() <= limit:
            return PreparedImage("image/jpeg", buffer.getvalue(), frames)
        # Bound both the number of attempts and the output of noisy photographs.
        scale = min(0.85, (limit / buffer.tell()) ** 0.5)
        rgb.thumbnail((max(1, int(rgb.width * scale)), max(1, int(rgb.height * scale))), Image.Resampling.LANCZOS)
    raise Image.DecompressionBombError("No preview fits the model request")


def prepare_image(
    file, content: bytes, *, max_pixels: int, max_bytes: int = PROVIDER_LIMIT,
    reencode_bytes: int = 2 * 1024 * 1024,
) -> PreparedImage:
    """Trust decoded pixels, not filename or MIME. Never enable truncated-image loading."""
    try:
        if len(content) > SOURCE_LIMIT or max_bytes < 1:
            raise Image.DecompressionBombError("Image exceeds the input budget")
        declared = (file.mime_type or "").partition(";")[0].strip().casefold()
        # A missing PNG end marker can be restored without inventing pixels.
        # All preceding chunk CRCs and the full raster must still validate.
        repaired = False
        if content.startswith(b"\x89PNG\r\n\x1a\n"):
            if _PNG_END not in content:
                content += _PNG_END
                repaired = True
            with Image.open(BytesIO(content), formats=("PNG",)) as probe:
                _check_pixels(probe, max_pixels)
                probe.verify()
        with _open(content) as image:
            fmt = image.format or ""
            detected = DIRECT_FORMATS.get(fmt)
            reduced = image.width * image.height > max_pixels
            if reduced and fmt == "JPEG":
                image.draft("RGB", (max(1, image.width // 4), max(1, image.height // 4)))
            _check_pixels(image, max_pixels)
            if fmt in {"GIF", "WEBP", "PNG", "TIFF", "AVIF"} and getattr(image, "is_animated", False):
                preview, frames = _frame_preview(image, max_pixels)
                return _encode(preview, max_bytes, prefer_png=True, frames=frames)
            image.load()
            if (
                detected and detected == declared and not (repaired or reduced)
                and len(content) <= min(max_bytes, reencode_bytes)
                and max(image.size) <= 4096 and image.mode not in {"CMYK", "I", "F"}
                and not image.mode.startswith("I;16") and image.getexif().get(274, 1) == 1
            ):
                return PreparedImage(detected, content)
            raster = _pixels(image, 4096)
            prefer_png = raster.mode == "RGBA" or fmt not in {"JPEG", "HEIF", "AVIF"}
            return _encode(raster, max_bytes, prefer_png=prefer_png)
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise AppError(
            413, "image_attachment_too_large",
            f"系统无法在安全内存或传输范围内生成「{file.original_name}」的预览。可尝试发送需要分析的局部截图。",
            {"file_id": file.id, "max_pixels": max_pixels, "max_bytes": max_bytes},
        ) from exc
    except (OSError, ValueError, SyntaxError, EOFError, struct.error, OverflowError) as exc:
        raise AppError(
            415, "invalid_image_attachment",
            f"系统未能从「{file.original_name}」读取完整画面，无法可靠分析。可以发送原图或截图。",
            {"file_id": file.id},
        ) from exc
