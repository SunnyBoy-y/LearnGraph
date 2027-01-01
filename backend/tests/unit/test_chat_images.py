import base64
from io import BytesIO
from types import SimpleNamespace as NS

import pillow_heif
import pytest
from PIL import Image, ImageFile

from app.core.errors import AppError
from app.providers.ports.model import ProviderChatMessage
from app.providers.remote.openai import ProviderHTTPError
from app.services import chat_images
from app.services.chat import ChatService
from app.services.chat_provider_errors import _is_native_image_input_unsupported, is_image_payload_rejection


def photo(name="scan.JPG", mime="image/jpeg"):
    return NS(id="f1", original_name=name, mime_type=mime, storage_status="stored", object_key="photo", size_bytes=100)


def encode(image, fmt="PNG", **opts):
    buf = BytesIO()
    if fmt == "HEIF":
        pillow_heif.from_pillow(image).save(buf, quality=95)
    else:
        image.save(buf, fmt, **opts)
    return buf.getvalue()


@pytest.mark.parametrize("fmt,ext", [
    ("BMP", "BMP"), ("ICO", "ico"), ("TIFF", "TiF"), ("HEIF", "HEIC"),
    ("HEIF", "heif"), ("AVIF", "avif"), ("JPEG", "jfif"), ("PNG", "apng"),
])
def test_raster_compatibility_even_when_browser_sends_octet_stream(fmt, ext):
    file = photo(f"photo.{ext}", "application/octet-stream")
    assert ChatService._is_multimodal_image(file)
    original = encode(Image.new("RGB", (64, 64), (32, 162, 76)), fmt)
    mime, data = ChatService._prepare_multimodal_image(file, original)
    assert mime in {"image/jpeg", "image/png"}
    with Image.open(BytesIO(data)) as picture:
        assert Image.MIME[picture.format] == mime
        assert picture.size == (64, 64)
        assert picture.convert("RGB").getpixel((20, 30)) == pytest.approx((32, 162, 76), abs=5)


@pytest.mark.parametrize("fmt,mime", [("JPEG", " IMAGE/JPEG; q=1"), ("PNG", "image/png"), ("WEBP", "image/webp"), ("GIF", "image/gif")])
def test_compact_native_image_keeps_original_bytes(fmt, mime):
    raw = encode(Image.new("RGB", (20, 16)), fmt)
    assert ChatService._prepare_multimodal_image(photo("snapshot", mime), raw) == (mime.partition(";")[0].strip().lower(), raw)


def test_orientation_cmyk_and_exif_are_normalized_once():
    exif = Image.Exif()
    exif[274] = 6
    raw = encode(Image.new("CMYK", (96, 32), (0, 255, 255, 0)), "JPEG", exif=exif)
    mime, data = ChatService._prepare_multimodal_image(photo(), raw)
    assert mime == "image/jpeg"
    with Image.open(BytesIO(data)) as picture:
        assert picture.size == (32, 96) and picture.mode == "RGB"
        assert picture.getexif().get(274, 1) == 1
        assert picture.getpixel((10, 10)) == pytest.approx((255, 0, 0), abs=3)


def test_alpha_preserved_or_composited_on_white_for_compatible_jpeg():
    raw = encode(Image.new("RGBA", (32, 24), (0, 0, 0, 0)))
    result = chat_images.prepare_image(photo(), raw, max_pixels=10000)
    assert Image.open(BytesIO(result.content)).getpixel((0, 0)) == (0, 0, 0, 0)
    image = {"type": "input_image", "image_url": result.data_url()}
    audio = {"type": "input_audio", "input_audio": {"data": "QUJD", "format": "wav"}}
    history = ProviderChatMessage("user", "history", content_parts=[image])
    current = ProviderChatMessage("user", "current", content_parts=[image, audio, image])
    fallback = chat_images.compatible_messages([history, current], count=1, max_encoded_bytes=8192)
    assert fallback[0] == history and fallback[1].content_parts[:2] == [image, audio]
    assert current.content_parts[-1]["image_url"] == result.data_url()
    header, encoded = fallback[1].content_parts[-1]["image_url"].split(";base64,", 1)
    assert header == "data:" + "image/jpeg"
    assert Image.open(BytesIO(base64.b64decode(encoded))).getpixel((0, 0)) == (255, 255, 255)


@pytest.mark.parametrize("status,reason,repack,unsupported", [
    (400, "invalid_image_format", True, False), (422, "不支持图片格式", True, False),
    (400, "model does not support images", False, True), (400, "unsupported modality", False, True),
    (401, "invalid image", False, False), (429, "invalid image", False, False),
    (503, "invalid image", False, False), (400, "invalid model_id", False, False),
])
def test_model_capability_and_image_rejections_are_distinct(status, reason, repack, unsupported):
    error = ProviderHTTPError(reason, status_code=status)
    assert is_image_payload_rejection(error) is repack
    assert _is_native_image_input_unsupported(error) is unsupported


def test_high_depth_scan_does_not_clip_midtones():
    raw = encode(Image.new("I;16", (32, 24), 32768))
    mime, data = ChatService._prepare_multimodal_image(photo(), raw)
    assert mime == "image/png"
    assert Image.open(BytesIO(data)).getpixel((0, 0)) == pytest.approx((128, 128, 128), abs=1)


@pytest.mark.parametrize("fmt", ["GIF", "TIFF", "PNG", "WEBP"])
def test_multiple_frames_are_bounded_and_in_reading_order(fmt):
    frames = [Image.new("RGB", (64, 64), color) for color in ("red", "blue", "yellow", "black", "white")]
    raw = encode(frames[0], fmt, save_all=True, append_images=frames[1:], duration=100)
    preview = chat_images.prepare_image(photo(), raw, max_pixels=100_000)
    assert preview.preview_frames == 4
    with Image.open(BytesIO(preview.content)) as sheet:
        assert sheet.size == (128, 128)
        for frame, point in zip(frames, [(20, 20), (84, 20), (20, 84), (84, 84)]):
            assert sheet.getpixel(point) == pytest.approx(frame.getpixel((0, 0)), abs=6)


def test_only_missing_png_terminator_is_recoverable():
    raw = encode(Image.new("RGB", (64, 32), "red"))
    assert ChatService._prepare_multimodal_image(photo(), raw[:-12]) == ("image/png", raw)
    for broken in [raw[:-20], raw[:50] + bytes([raw[50] ^ 1]) + raw[51:], b"", b"<svg/>", b"\xff\xd8\xff", b"%PDF-1.7"]:
        with pytest.raises(AppError) as exc:
            ChatService._prepare_multimodal_image(photo(), broken)
        assert exc.value.code == "invalid_image_attachment"
    assert not ImageFile.LOAD_TRUNCATED_IMAGES


def test_reduces_incompressible_image_to_fit_payload():
    original = encode(Image.effect_noise((640, 480), 60).convert("RGB"))
    result = chat_images.prepare_image(photo(), original, max_bytes=16_384, max_pixels=400_000)
    assert len(result.content) <= 16_384 and result.mime == "image/jpeg"
    with Image.open(BytesIO(result.content)) as decoded:
        decoded.load()
        assert decoded.width / decoded.height == pytest.approx(4 / 3, abs=0.02)
        assert decoded.getextrema()[0][1] - decoded.getextrema()[0][0] > 25


def test_no_decode_above_source_or_pixel_limit(monkeypatch):
    file = photo()
    raw = encode(Image.new("RGB", (40, 40)))
    with pytest.raises(AppError) as exc:
        chat_images.prepare_image(file, raw, max_pixels=1599)
    assert exc.value.code == "image_attachment_too_large"
    monkeypatch.setattr(chat_images, "SOURCE_LIMIT", len(raw) - 1)
    file.size_bytes = len(raw)
    with pytest.raises(AppError) as exc:
        chat_images.read_original(None, file)
    assert exc.value.code == "image_attachment_too_large"
    with pytest.raises(AppError) as exc:
        chat_images.prepare_image(file, raw, max_pixels=10000)
    assert exc.value.code == "image_attachment_too_large"
