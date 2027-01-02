from __future__ import annotations

import io
from concurrent.futures import ThreadPoolExecutor
import subprocess
import threading
import time
from types import SimpleNamespace

import pymupdf
import pytest

from app.services import document_ocr, document_vision
from app.services.document_ocr import OcrStatus, TesseractFallback, parse_tsv
from app.services.document_parsers import parse_document
from app.services.document_visual import VisualReadResult, VisualRenderSettings, VisionReadCancelled, VisionReadError
from test_document_visual import pdf_bytes, reader_runtime, scan_image


def tsv(words, *, height=10):
    header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n'
    rows = [f'5\t1\t1\t1\t1\t{i}\t0\t0\t10\t{height}\t{confidence}\t{text}\n' for i, (confidence, text) in enumerate(words, 1)]
    return (header + ''.join(rows)).encode('utf-8')


def test_low_confidence_words_are_preserved_and_flagged():
    result, confidence = parse_tsv(tsv([(10, '扫描'), (20, '文档')]), 'page:2', 60)
    assert result.text == '扫描文档'
    assert result.method == 'ocr' and result.complete is False
    assert confidence == 15 and 'page:2' in result.warnings[0]
    high, _ = parse_tsv(tsv([(95, 'Original'), (95, 'words')]), 'page:1', 60)
    assert high.text == 'Original words' and high.complete and not high.warnings


def test_invalid_tsv_is_not_claimed_as_text():
    with pytest.raises(VisionReadError, match='无效'):
        parse_tsv(b'not tsv', 'image:1', 60)


def test_successful_multimodal_path_never_probes_or_invokes_ocr(monkeypatch, reader_runtime):
    def forbidden(*_args, **_kwargs):
        pytest.fail('An available multimodal model must take priority without even probing OCR')
    monkeypatch.setattr(document_vision, 'TesseractFallback', forbidden)
    reader = reader_runtime.reader
    assert reader.available and 'model' in reader.identity
    assert reader.render_settings == VisualRenderSettings()
    assert reader.read(scan_image(), 'page:1', '') == '页面文字'


def test_ocr_runs_only_without_a_visual_model_and_has_no_remote_billing(monkeypatch):
    monkeypatch.setattr(document_vision, 'multimodal_provider_for_workspace', lambda *_args: SimpleNamespace(available=False))
    class Local:
        available = True
        identity = 'local-ocr'
        render_settings = VisualRenderSettings(300, 8_000_000, True)
        provenance = {'mode': 'ocr_fallback', 'engine': 'tesseract'}
        def __init__(self, *_args, **_kwargs):
            pass
        def read(self, *_args):
            return VisualReadResult('Offline fallback text', method='ocr')
    monkeypatch.setattr(document_vision, 'TesseractFallback', Local)
    monkeypatch.setattr(document_vision, 'BillingService', lambda *_args: pytest.fail('Local OCR must not create remote model charges'))
    reader = document_vision.DocumentVisionReader(None, 'workspace', 'actor', None)
    parsed = parse_document('scan.pdf', pdf_bytes(scan=True), visual_reader=reader.read, render_settings=reader.render_settings)
    assert reader.identity == 'local-ocr' and reader.render_settings.mask_native
    assert parsed.parser_name == 'pypdf+tesseract'
    assert parsed.metadata['ocr_pages'] == [1] and parsed.metadata['vision_pages'] == []
    assert reader.provenance['mode'] == 'ocr_fallback'


@pytest.mark.parametrize('failure', ['transport', 'incomplete', 'invalid', 'cancel'])
def test_model_page_failure_uses_local_ocr_except_cancellation(reader_runtime, failure):
    from app.providers.ports.model import ProviderStreamEvent
    seen = []
    def local(png, locator, native):
        seen.append(locator)
        return VisualReadResult('Recovered scan', method='ocr')
    reader_runtime.reader._fallback = SimpleNamespace(available=True, read=local, provenance={'page_count': 1})
    def failed(_messages):
        if failure == 'cancel':
            raise VisionReadCancelled()
        if failure == 'transport':
            raise RuntimeError('upstream unavailable')
        text = 'bad' if failure == 'invalid' else '{"text":"discard", "complete":false}'
        yield ProviderStreamEvent('completed', content=text, finish_reason='stop')
    reader_runtime.provider.stream_chat = failed
    if failure == 'cancel':
        with pytest.raises(VisionReadCancelled):
            reader_runtime.reader.read(scan_image(), 'page:1', '')
        assert not seen
        return
    doc = parse_document('mixed.pdf', pdf_bytes(scan=True, native='Original'), visual_reader=reader_runtime.reader.read)
    assert seen == ['page:1'] and len(reader_runtime.billed) == 1
    assert doc.chunks[0].content == 'Original\nRecovered scan'
    assert doc.metadata['ocr_pages'] == [1] and doc.metadata['warnings']
    assert reader_runtime.reader.provenance['ocr_fallback']['page_count'] == 1


def test_probe_reports_exactly_missing_language_data(monkeypatch):
    monkeypatch.setattr(document_ocr.shutil, 'which', lambda _value: '/usr/bin/tesseract')
    def run(args, **_kwargs):
        text = b'List of available languages in "/tmp/tessdata/" (1):\neng\n' if '--list-langs' in args else b'tesseract 5.3.0\n'
        return SimpleNamespace(returncode=0, stdout=text)
    monkeypatch.setattr(document_ocr.subprocess, 'run', run)
    default = TesseractFallback(None)
    assert not default.available and 'chi_sim+eng' in default.status.reason
    english = TesseractFallback(SimpleNamespace(document_ocr_languages='eng'))
    assert english.available and english.status.languages == 'eng'
    disabled = TesseractFallback(SimpleNamespace(document_ocr_fallback_enabled=False))
    assert not disabled.available and '禁用' in disabled.status.reason


def test_cancellation_kills_child_and_releases_capacity(monkeypatch):
    process = SimpleNamespace(returncode=None, killed=False, communicates=0)
    def communicate(**_kwargs):
        process.communicates += 1
        if process.killed:
            process.returncode = -9
            return b'', b''
        raise subprocess.TimeoutExpired('tesseract', 0.5)
    def kill():
        process.killed = True
    process.communicate = communicate
    process.kill = kill
    process.poll = lambda: process.returncode
    monkeypatch.setattr(document_ocr.subprocess, 'Popen', lambda *_args, **_kwargs: process)
    def check():
        if process.communicates:
            raise VisionReadCancelled('cancelled')
    local = TesseractFallback(None, check_current=check)
    local._status = OcrStatus(True, 'ready', '/fake/tesseract', '5', 'eng')
    with pytest.raises(VisionReadCancelled):
        local._recognize(b'png')
    assert process.killed and process.communicates == 2
    slot = document_ocr._slots(1)
    assert slot.acquire(blocking=False)
    slot.release()


def test_timeout_kills_child(monkeypatch):
    process = SimpleNamespace(returncode=None, killed=False)
    def communicate(**_kwargs):
        if process.killed:
            process.returncode = -9
            return b'', b''
        time.sleep(0.015)
        raise subprocess.TimeoutExpired('tesseract', 0.01)
    process.communicate = communicate
    process.kill = lambda: setattr(process, 'killed', True)
    process.poll = lambda: process.returncode
    monkeypatch.setattr(document_ocr.subprocess, 'Popen', lambda *_args, **_kwargs: process)
    local = TesseractFallback(SimpleNamespace(document_ocr_timeout_seconds=0.01))
    local._status = OcrStatus(True, 'ready', '/fake/tesseract', '5', 'eng')
    with pytest.raises(VisionReadError, match='超时'):
        local._recognize(b'png')
    assert process.killed


def test_ocr_concurrency_and_openmp_limit_are_bounded(monkeypatch):
    lock = threading.Lock()
    active, maximum = 0, 0
    class Process:
        returncode = None
        def __init__(self, args, **kwargs):
            nonlocal active, maximum
            assert kwargs['env']['OMP_THREAD_LIMIT'] == '1'
            assert args[-1] == 'tsv' and args[1:3] == ['stdin', 'stdout']
            with lock:
                active += 1
                maximum = max(active, maximum)
        def communicate(self, **_kwargs):
            nonlocal active
            time.sleep(0.03)
            with lock:
                active -= 1
            self.returncode = 0
            return tsv([(99, 'bounded')]), b''
        def poll(self):
            return self.returncode
    monkeypatch.setattr(document_ocr.subprocess, 'Popen', Process)
    def read(_index):
        local = TesseractFallback(SimpleNamespace(document_ocr_max_concurrent=2))
        local._status = OcrStatus(True, 'ready', '/fake/tesseract', '5', 'eng')
        return local.read(b'png', 'page:1', '').text
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert list(pool.map(read, range(4))) == ['bounded'] * 4
    assert maximum == 2


def test_one_quality_retry_shares_deadline_and_records_selected_attempt(monkeypatch):
    from PIL import Image
    local = TesseractFallback(None)
    local._status = OcrStatus(True, 'ready', '/fake/tesseract', '5', 'chi_sim+eng')
    calls = []
    def recognize(png, **kwargs):
        calls.append((png, kwargs))
        return tsv([(20, 'uncertain')], height=100) if len(calls) == 1 else tsv([(92, '正确文字')])
    monkeypatch.setattr(local, '_recognize', recognize)
    result = local.read(scan_image(), 'page:1', '')
    assert result.text == '正确文字' and result.complete and len(calls) == 2
    assert calls[0][1]['deadline'] == calls[1][1]['deadline']
    assert calls[1][1]['languages'] == 'chi_sim' and calls[1][1]['psm'] == 6
    with Image.open(io.BytesIO(calls[0][0])) as first, Image.open(io.BytesIO(calls[1][0])) as second:
        assert second.size == tuple(max(1, round(size * 0.5)) for size in first.size)
    assert local.pages[0]['selected_attempt'] == 1


@pytest.mark.parametrize('cancelled', [False, True])
def test_quality_retry_failure_keeps_warning_but_cancellation_propagates(monkeypatch, cancelled):
    local = TesseractFallback(None)
    local._status = OcrStatus(True, 'ready', '/fake/tesseract', '5', 'chi_sim+eng')
    calls = []
    def recognize(_png, **_kwargs):
        calls.append(1)
        if len(calls) == 1:
            return tsv([(10, 'uncertain')])
        if cancelled:
            raise VisionReadCancelled('cancelled')
        raise VisionReadError('retry timed out')
    monkeypatch.setattr(local, '_recognize', recognize)
    if cancelled:
        with pytest.raises(VisionReadCancelled):
            local.read(scan_image(), 'page:1', '')
    else:
        result = local.read(scan_image(), 'page:1', '')
        assert result.text == 'uncertain' and not result.complete and result.warnings
        assert local.pages[0]['attempts'][1]['status'] == 'failed'
    assert len(calls) == 2


@pytest.fixture
def real_ocr():
    local = TesseractFallback(None)
    if not local.available:
        pytest.skip(local.status.reason)
    return local


def outlined_pdf(text='Vector outline evidence', fontname='helv'):
    with pymupdf.open() as original:
        page = original.new_page(width=500, height=250)
        page.insert_text((30, 90), text, fontsize=24, fontname=fontname)
        svg = page.get_svg_image(text_as_path=True)
    with pymupdf.open(stream=svg.encode(), filetype='svg') as vector:
        return vector.convert_to_pdf()


@pytest.mark.parametrize('kind', ['scan', 'mixed', 'outline', 'chinese'])
def test_real_local_ocr_handles_scans_outlines_and_mixed_pages(real_ocr, kind):
    if kind == 'outline':
        payload, expected = outlined_pdf(), 'Vector outline evidence'
    elif kind == 'chinese':
        payload, expected = outlined_pdf('中文文档内容测试', 'china-s'), '中文文档内容测试'
    else:
        payload = pdf_bytes(scan=True, native='Exact native heading 1.2345' if kind == 'mixed' else '')
        expected = 'Scanned document evidence'
    parsed = parse_document('scan.pdf', payload, visual_reader=real_ocr.read, render_settings=real_ocr.render_settings)
    assert expected in parsed.chunks[0].content
    assert parsed.parser_name == 'pypdf+tesseract' and parsed.metadata['ocr_pages'] == [1]
    if kind == 'mixed':
        assert parsed.chunks[0].content.count('Exact native heading 1.2345') == 1
    assert real_ocr.provenance['mode'] == 'ocr_fallback'
    assert 0 <= real_ocr.provenance['pages'][0]['confidence'] <= 100


@pytest.mark.parametrize('tiff', [False, True])
def test_real_local_image_and_tiff_ocr(real_ocr, tiff):
    from PIL import Image
    payload = scan_image()
    if tiff:
        with Image.open(io.BytesIO(payload)) as image:
            output = io.BytesIO()
            image.save(output, format='TIFF', save_all=True, append_images=[image.copy()])
            payload = output.getvalue()
    parsed = parse_document('scan.tiff' if tiff else 'scan.png', payload,
        visual_reader=real_ocr.read, render_settings=real_ocr.render_settings)
    assert parsed.parser_name == 'tesseract_ocr'
    assert len(parsed.chunks) == (2 if tiff else 1)
    assert parsed.metadata['ocr_images'] == ([1, 2] if tiff else [1])
    assert all('Scanned document evidence' in chunk.content for chunk in parsed.chunks)
