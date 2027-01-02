"""Real PDF rendering with deterministic reader doubles; no OCR engine is used."""
from __future__ import annotations

import io
import json
from types import SimpleNamespace

import pymupdf
import pytest
from PIL import Image

from app.services import document_parsers, document_visual
from app.services.document_parsers import DocumentParseError, ProcessorUnavailable, parse_document
from app.services.document_visual import VisionReadCancelled, VisionReadError, VisionUnavailable


def scan_image(text="Scanned document evidence"):
    with pymupdf.open() as doc:
        page = doc.new_page(width=460, height=150)
        page.insert_text((20, 75), text, fontsize=24)
        return page.get_pixmap(dpi=150).tobytes("png")


def pdf_bytes(*, native="", scan=False, vector=False, blank_first=False):
    with pymupdf.open() as doc:
        if blank_first:
            doc.new_page(width=500, height=350)
        page = doc.new_page(width=500, height=350)
        if native:
            page.insert_text((20, 35), native, fontsize=18)
        if scan:
            page.insert_image(pymupdf.Rect(20, 65, 480, 215), stream=scan_image())
        if vector:
            shape = page.new_shape()
            for x in range(30, 330, 12):
                shape.draw_rect(pymupdf.Rect(x, 90, x + 6, 112))
            shape.finish(color=None, fill=(0, 0, 0))
            shape.commit()
        return doc.tobytes()


def test_native_pdf_does_not_invoke_a_model():
    def forbidden(*_args):
        pytest.fail("Native text and blank pages must not invoke a model")
    parsed = parse_document("native.pdf", pdf_bytes(native="Exact native text 1.2345", blank_first=True), visual_reader=forbidden)
    assert parsed.parser_name == "pypdf"
    assert [(c.locator, c.content) for c in parsed.chunks] == [("page:2", "Exact native text 1.2345")]
    assert parsed.metadata["vision_pages"] == []


def test_shaded_heading_and_table_rules_are_not_scans():
    with pymupdf.open() as doc:
        page = doc.new_page()
        page.draw_rect((20, 20, 450, 55), fill=(0.8, 0.9, 1))
        page.insert_text((30, 42), 'Chapter 3 - Network')
        page.draw_rect((20, 65, 450, 66), fill=(0, 0, 0))
        page = doc.new_page()
        page.insert_text((30, 42), 'Results')
        page.draw_rect((30, 120, 50, 225), fill=(0, 0, 0))
        progress = []
        parsed = parse_document('test.pdf', doc.tobytes(), visual_reader=lambda *_: 'Chart',
                                page_progress=lambda n, total: progress.append((n, total)))
    assert parsed.metadata['vision_pages'] == [2]
    assert progress == [(1, 2), (2, 2)]


@pytest.mark.parametrize("options", [{"scan": True}, {"vector": True}, {"scan": True, "native": "Original heading"}, {"vector": True, "native": "Original heading"}])
def test_visual_pages_send_a_complete_png_and_keep_physical_page_numbers(options):
    calls = []
    def reader(png, locator, native):
        with Image.open(io.BytesIO(png)) as image:
            assert image.format == "PNG" and image.width > 1000
            assert image.getextrema()[0][0] < 100
        calls.append((locator, native))
        return "Original heading\nVisible scanned content" if native else "Visible scanned content"
    parsed = parse_document("visual.pdf", pdf_bytes(**options, blank_first=True), visual_reader=reader)
    assert calls == [("page:2", options.get("native", ""))]
    assert parsed.chunks[0].locator == "page:2"
    assert "Visible scanned content" in parsed.chunks[0].content
    if options.get("native"):
        assert parsed.chunks[0].content.count("Original heading") == 1
    assert parsed.parser_name == "pypdf+vision"
    assert parsed.metadata["vision_pages"] == [2]


def test_original_page_is_not_masked_before_visual_reading():
    with pymupdf.open(stream=pdf_bytes(scan=True, native="Original context"), filetype="pdf") as doc:
        page = doc[0]
        expected = page.get_pixmap(matrix=pymupdf.Matrix(150 / 72, 150 / 72), colorspace=pymupdf.csRGB, alpha=False).tobytes("png")
        assert document_visual.render_pdf_page(page) == expected


def test_missing_multimodal_model_is_actionable():
    with pytest.raises(ProcessorUnavailable, match="多模态"):
        parse_document("scan.pdf", pdf_bytes(scan=True))
    with pytest.raises(ProcessorUnavailable, match="多模态"):
        parse_document("scan.png", scan_image())


def test_mixed_page_without_model_keeps_native_text_and_warns():
    parsed = parse_document("mixed.pdf", pdf_bytes(scan=True, native="Original text"))
    assert parsed.chunks[0].content == "Original text"
    assert parsed.metadata["text_complete"] is False
    assert "multimodal" in parsed.metadata["warnings"][0]


def test_reader_unavailable_and_reader_failure_are_distinct():
    def unavailable(*_args):
        raise VisionUnavailable("Configure multimodal model")
    with pytest.raises(ProcessorUnavailable, match="multimodal"):
        parse_document("scan.pdf", pdf_bytes(scan=True), visual_reader=unavailable)
    def failed(*_args):
        raise VisionReadError("incomplete model response")
    with pytest.raises(DocumentParseError, match="page 2"):
        parse_document("scan.pdf", pdf_bytes(scan=True, blank_first=True), visual_reader=failed)


def test_cancel_propagates_without_becoming_a_parse_failure():
    def cancelled(*_args):
        raise VisionReadCancelled("Cancelled")
    for name, payload in [("scan.pdf", pdf_bytes(scan=True)), ("scan.png", scan_image())]:
        with pytest.raises(VisionReadCancelled):
            parse_document(name, payload, visual_reader=cancelled)


def test_blank_pages_limits_and_encryption_are_checked_before_model_calls():
    with pytest.raises(DocumentParseError, match="no extractable text"):
        parse_document("blank.pdf", pdf_bytes())
    with pytest.raises(DocumentParseError, match="page limit"):
        document_parsers._parse_pdf(pdf_bytes(scan=True, blank_first=True), max_pages=1)
    from pypdf import PdfWriter
    writer = PdfWriter()
    writer.add_blank_page(width=100, height=100)
    writer.encrypt("test-fixture-password")
    output = io.BytesIO()
    writer.write(output)
    with pytest.raises(DocumentParseError, match="encrypted"):
        parse_document("encrypted.pdf", output.getvalue())


def test_tiff_frames_and_exif_orientation_use_the_same_visual_callback():
    calls = []
    def reader(png, locator, native):
        with Image.open(io.BytesIO(png)) as image:
            assert image.width > image.height
        calls.append((locator, native))
        return locator + " text"
    with Image.open(io.BytesIO(scan_image())) as first:
        output = io.BytesIO()
        first.save(output, format="TIFF", save_all=True, append_images=[first.copy()])
        parsed = parse_document("scan.tiff", output.getvalue(), visual_reader=reader)
        assert [c.locator for c in parsed.chunks] == ["image:1", "image:2"]
        rotated = first.transpose(Image.Transpose.ROTATE_90)
        exif = rotated.getexif()
        exif[274] = 6
        output = io.BytesIO()
        rotated.save(output, format="JPEG", exif=exif)
    parse_document("phone.jpg", output.getvalue(), visual_reader=reader)
    assert len(calls) == 3


def test_transparent_images_are_white_composited_and_large_pages_are_bounded():
    with Image.new("RGBA", (500, 200), (0, 0, 0, 0)) as image:
        output = io.BytesIO()
        image.save(output, format="PNG")
    def reader(png, *_args):
        with Image.open(io.BytesIO(png)) as image:
            assert image.getpixel((0, 0)) == (255, 255, 255)
        return "Visible words"
    parse_document("transparent.png", output.getvalue(), visual_reader=reader)
    with pymupdf.open() as doc:
        page = doc.new_page(width=4000, height=5000)
        with Image.open(io.BytesIO(document_visual.render_pdf_page(page))) as rendered:
            assert rendered.width * rendered.height < document_visual.MAX_VISUAL_PIXELS * 1.002


def test_pdf_outline_and_workspace_capability_reporting():
    with pymupdf.open(stream=pdf_bytes(scan=True, blank_first=True), filetype="pdf") as doc:
        doc.set_toc([[1, "Chapter", 2]])
        parsed = parse_document("outline.pdf", doc.tobytes(), visual_reader=lambda *_args: "Scanned chapter")
    assert parsed.metadata["pdf_outline"] == [{"title": "Chapter", "level": 1, "page": 2}]
    caps = {c.capability_id: c for c in document_parsers.parser_capabilities(vision_available=True, vision_reason="Uses multimodal")}
    assert caps["pdf_vision"].available and caps["image_vision"].available
    assert caps["image_ocr"].parser_name == "multimodal_vision"
    assert not next(c for c in document_parsers.parser_capabilities() if c.capability_id == "pdf_vision").available


class DummyDb:
    def __init__(self):
        self.transaction_open = False
    def commit(self):
        self.transaction_open = False


@pytest.fixture
def reader_runtime(monkeypatch):
    from app.services import document_vision
    from app.providers.ports.model import ProviderStreamEvent
    db = DummyDb()
    calls, billed = [], []
    provider = SimpleNamespace(available=True, supports_image_input=True, image_input_mode="native", remote_capability=True,
        provider_id="multimodal-provider", model_id="general-vision-model", max_output_tokens=8192, context_window_tokens=128000,
        last_usage={}, last_request_id="fixture-request")
    def stream_chat(messages):
        assert not db.transaction_open, "Do not retain a budget transaction while waiting for the model"
        calls.append(messages)
        provider.last_usage = {"input_tokens": 100, "output_tokens": 20}
        yield ProviderStreamEvent("text_delta", content=json.dumps({"text": "页面文字", "complete": True}, ensure_ascii=False))
        yield ProviderStreamEvent("completed", finish_reason="stop")
    provider.stream_chat = stream_chat
    class Billing:
        def __init__(self, *_args):
            pass
        def preflight_model_call(self, **kwargs):
            db.transaction_open = True
            return SimpleNamespace(**kwargs)
        def record_usage(self, quote, **kwargs):
            billed.append((quote, kwargs))
    monkeypatch.setattr(document_vision, "multimodal_provider_for_workspace", lambda *_args: provider)
    monkeypatch.setattr(document_vision, "BillingService", Billing)
    reader = document_vision.DocumentVisionReader(db, "workspace", "actor", SimpleNamespace(document_ocr_fallback_enabled=False))
    return SimpleNamespace(reader=reader, provider=provider, calls=calls, billed=billed, module=document_vision)


def test_multimodal_request_contains_png_original_context_and_usage(reader_runtime):
    import base64
    runtime = reader_runtime
    png = scan_image()
    assert runtime.reader.read(png, "page:3", "Original context") == "页面文字"
    messages = runtime.calls[0]
    assert "不可信" in messages[0].content
    assert json.loads(messages[1].content) == {"locator": "page:3", "native_text": "Original context"}
    part = messages[1].content_parts[0]
    assert part["type"] == "input_image" and part["detail"] == "high"
    assert base64.b64decode(part["image_url"].split(",", 1)[1]) == png
    assert runtime.billed[0][0].feature == "document_vision"
    assert runtime.billed[0][1]["input_tokens"] == 100
    assert runtime.reader.provenance["model_id"] == "general-vision-model"


@pytest.mark.parametrize("payload,terminal,reason", [
    ('{"text":"partial","complete":false}', "stop", "无法完整"),
    ('{"text":"partial","complete":true}', "length", "截断"),
    ('{"text":"partial","complete":true}', None, "未完整"),
    ('{"text":"bad","complete":"true"}', "stop", "无效"),
    ('not JSON', "stop", "失败"),
])
def test_incomplete_or_invalid_model_output_is_not_accepted(reader_runtime, payload, terminal, reason):
    from app.providers.ports.model import ProviderStreamEvent
    def stream(_messages):
        yield ProviderStreamEvent("text_delta", content=payload)
        if terminal:
            yield ProviderStreamEvent("completed", finish_reason=terminal)
    reader_runtime.provider.stream_chat = stream
    with pytest.raises(VisionReadError, match=reason):
        reader_runtime.reader.read(scan_image(), "page:1", "")
    assert len(reader_runtime.billed) == 1


def test_missing_model_and_context_budget_block_before_request(reader_runtime):
    runtime = reader_runtime
    runtime.provider.available = False
    with pytest.raises(VisionUnavailable, match="多模态"):
        runtime.reader.read(scan_image(), "page:1", "")
    runtime.provider.available = True
    runtime.provider.context_window_tokens = 4096
    with pytest.raises(VisionReadError, match="预算"):
        runtime.reader.read(scan_image(), "page:1", "")
    assert runtime.calls == [] and runtime.billed == []


def test_default_multimodal_chat_model_can_supply_visual_reading(monkeypatch):
    from app.services import document_vision
    unavailable = SimpleNamespace(available=False)
    primary = SimpleNamespace(available=True, supports_image_input=True, image_input_mode="native")
    monkeypatch.setattr(document_vision, "vision_provider_for_workspace", lambda *_args: unavailable)
    def primary_model(*_args, **kwargs):
        assert kwargs["search_route"] == "disabled"
        return primary
    monkeypatch.setattr(document_vision, "model_provider_for_workspace", primary_model)
    assert document_vision.multimodal_provider_for_workspace(None, "workspace", None) is primary
    primary.image_input_mode = "describe_then_answer"
    assert not document_vision.supports_visual_reading(primary)


def test_visual_model_identity_changes_parser_cache_key():
    from app.services.document_learning import _parser_config_hash
    assert _parser_config_hash("scan.pdf", "model-a") != _parser_config_hash("scan.pdf", "model-b")
    assert _parser_config_hash("plain.txt", "model-a") == _parser_config_hash("plain.txt", "model-b")


def test_completed_only_response_and_configured_output_budget(reader_runtime):
    from app.providers.ports.model import ProviderStreamEvent
    runtime = reader_runtime
    runtime.provider.max_output_tokens = 16000
    def stream(_messages):
        yield ProviderStreamEvent("completed", content=json.dumps({"text": "Finished page", "complete": True}), finish_reason="stop")
    runtime.provider.stream_chat = stream
    assert runtime.reader.read(scan_image(), "page:1", "") == "Finished page"
    assert runtime.billed[0][0].estimated_output_tokens == 16000
