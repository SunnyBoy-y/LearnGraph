"""Bounded, offline Tesseract fallback for unavailable or failed visual reads."""
from __future__ import annotations

import csv
import io
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass
from typing import Callable

from app.services.document_visual import VisualReadResult, VisualRenderSettings, VisionReadError, VisionUnavailable


OCR_VERSION = "tesseract-tsv-fallback-v2"
MAX_OUTPUT_BYTES = 8 * 1024 * 1024


_SLOTS_LOCK = threading.Lock()
_SLOTS: dict[int, threading.BoundedSemaphore] = {}


def _slots(limit: int) -> threading.BoundedSemaphore:
    with _SLOTS_LOCK:
        if limit not in _SLOTS:
            _SLOTS[limit] = threading.BoundedSemaphore(limit)
        return _SLOTS[limit]


@dataclass(frozen=True)
class OcrStatus:
    available: bool
    reason: str
    executable: str = ""
    version: str = ""
    languages: str = ""
    tessdata: str = ""


def parse_tsv(payload: bytes, locator: str, minimum_confidence: float) -> tuple[VisualReadResult, float | None]:
    rows = csv.DictReader(io.StringIO(payload.decode("utf-8", "replace")), delimiter="\t", quoting=csv.QUOTE_NONE)
    required = {"level", "page_num", "block_num", "par_num", "line_num", "conf", "text"}
    if not rows.fieldnames or not required.issubset(rows.fieldnames):
        raise VisionReadError("本地 OCR 返回了无效的文字数据，请检查 Tesseract 安装。")
    lines: dict[tuple[str, ...], list[str]] = {}
    weighted_confidence = 0.0
    weight = 0
    for row in rows:
        text = (row.get("text") or "").strip()
        if row.get("level") != "5" or not text:
            continue
        try:
            confidence = float(row.get("conf") or "0")
        except ValueError:
            confidence = 0.0
        confidence = max(0, min(100, confidence)) if math.isfinite(confidence) else 0.0
        key = tuple(row.get(name) or "" for name in ("page_num", "block_num", "par_num", "line_num"))
        lines.setdefault(key, []).append(text)
        word_weight = len(text)
        weighted_confidence += confidence * word_weight
        weight += word_weight
    text = "\n".join(" ".join(words) for words in lines.values())
    text = re.sub(r"(?<=[\u3400-\u9fff]) +(?=[\u3400-\u9fff])", "", text)
    confidence = round(weighted_confidence / weight, 2) if weight else None
    low_confidence = confidence is not None and confidence < minimum_confidence
    warnings = (f"{locator}: 本地 OCR 平均置信度 {confidence:.1f}，请核对原页。",) if low_confidence else ()
    # Low-confidence words are preserved rather than silently deleted.
    return VisualReadResult(text, method="ocr", complete=not low_confidence, warnings=warnings), confidence


def _retry_profile(payload: bytes) -> tuple[float, int]:
    rows = csv.DictReader(io.StringIO(payload.decode("utf-8", "replace")), delimiter="\t", quoting=csv.QUOTE_NONE)
    heights: list[int] = []
    lines = set()
    blocks = set()
    for row in rows:
        if row.get("level") != "5" or not (row.get("text") or "").strip():
            continue
        try:
            heights.append(int(row.get("height") or "0"))
        except ValueError:
            pass
        lines.add(tuple(row.get(key) for key in ("block_num", "par_num", "line_num")))
        blocks.add(row.get("block_num"))
    oversized = bool(heights and sorted(heights)[len(heights) // 2] > 60)
    # A single short block can use block segmentation; preserve automatic
    # page segmentation for multi-column/dense pages.
    psm = 6 if oversized and len(blocks) == 1 and len(lines) <= 3 else 3
    return (0.5 if oversized else 1.0), psm


def _rescale(png: bytes, scale: float) -> bytes:
    if scale == 1:
        return png
    from PIL import Image
    with Image.open(io.BytesIO(png)) as source:
        dpi = source.info.get("dpi", (300, 300))
        with source.resize((max(1, round(source.width * scale)), max(1, round(source.height * scale))), Image.Resampling.LANCZOS) as image:
            output = io.BytesIO()
            image.save(output, format="PNG", dpi=(max(72, dpi[0] * scale), max(72, dpi[1] * scale)))
            return output.getvalue()


class TesseractFallback:
    def __init__(self, settings, *, check_current: Callable[[], None] | None = None):
        self.settings = settings
        self.check_current = check_current
        self._status: OcrStatus | None = None
        self.pages: list[dict] = []

    def _setting(self, name, default):
        return getattr(self.settings, "document_ocr_" + name, default)

    @property
    def render_settings(self) -> VisualRenderSettings:
        return VisualRenderSettings(dpi=self._setting("dpi", 300), max_pixels=self._setting("max_pixels", 8_000_000), mask_native=True)

    @property
    def status(self) -> OcrStatus:
        if self._status is None:
            self._status = self._probe()
        return self._status

    @property
    def available(self) -> bool:
        return self.status.available

    def _probe(self) -> OcrStatus:
        if not self._setting("fallback_enabled", True):
            return OcrStatus(False, "本地 OCR 兜底已禁用。")
        executable = shutil.which(self._setting("executable", "tesseract"))
        if not executable:
            return OcrStatus(False, "本地 OCR 不可用：请安装 Tesseract 及所需语言包，或配置多模态模型。")
        tessdata = self._setting("tessdata_dir", "")
        args = [executable, "--list-langs"] + (["--tessdata-dir", tessdata] if tessdata else [])
        options = dict(capture_output=True, timeout=5, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            listed = subprocess.run(args, **options)
            version = subprocess.run([executable, "--version"], **options)
        except (OSError, subprocess.TimeoutExpired):
            return OcrStatus(False, "本地 OCR 能力探测失败或超时，请检查 Tesseract 安装。")
        if listed.returncode or version.returncode:
            return OcrStatus(False, "本地 OCR 语言数据不可用，请检查 Tesseract 安装和数据目录。")
        output = listed.stdout.decode("utf-8", "replace")
        installed = {line.strip() for line in output.splitlines()[1:] if line.strip()}
        languages = self._setting("languages", "chi_sim+eng").strip()
        requested = languages.split("+")
        missing = [name for name in requested if name not in installed or name == "osd"]
        if missing:
            return OcrStatus(False, f"本地 OCR 缺少或无法用于文字识别的语言数据 {'+'.join(missing)}（请求 {languages}）；请安装语言包或修改 document_ocr_languages。")
        if not tessdata:
            match = re.search(r'"([^"]+)"', output.splitlines()[0] if output else "")
            tessdata = match.group(1) if match else ""
        first_version = version.stdout.decode("utf-8", "replace").splitlines()
        version_text = first_version[0] if first_version else "tesseract"
        return OcrStatus(True, f"仅在没有可用多模态/识图模型时使用本地 OCR（{languages}）。", executable, version_text, languages, tessdata)

    @property
    def identity(self) -> str:
        status = self.status
        if not status.available:
            return "ocr-unavailable"
        models = []
        for language in status.languages.split("+"):
            path = Path(status.tessdata) / (language + ".traineddata")
            try:
                info = path.stat()
                models.append([language, info.st_size, info.st_mtime_ns])
            except OSError:
                models.append([language, None, None])
        return json.dumps([OCR_VERSION, status.version, status.languages, models,
            self.render_settings.dpi, self.render_settings.max_pixels, self._setting("min_confidence", 60)])

    @property
    def provenance(self) -> dict:
        if not self.pages:
            return {}
        return {"mode": "ocr_fallback", "engine": "tesseract", "engine_version": self.status.version,
            "languages": self.status.languages, "page_count": len(self.pages), "pages": list(self.pages)}

    def _check(self):
        if self.check_current:
            self.check_current()

    def _recognize(self, png: bytes, *, deadline: float | None = None, languages: str | None = None, psm: int = 3) -> bytes:
        status = self.status
        if not status.available:
            raise VisionUnavailable(status.reason)
        limit = self._setting("max_concurrent", 1)
        slots = _slots(limit)
        if deadline is None:
            deadline = time.monotonic() + self._setting("timeout_seconds", 45)
        acquired = False
        process = None
        try:
            while not acquired:
                self._check()
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise VisionReadError("等待本地 OCR 超时，请稍后重试。")
                acquired = slots.acquire(timeout=min(0.2, remaining))
            self._check()
            args = [status.executable, "stdin", "stdout", "-l", languages or status.languages, "--oem", "1", "--psm", str(psm)]
            if status.tessdata:
                args.extend(["--tessdata-dir", status.tessdata])
            args.append("tsv")
            # Limit only this child process; do not change the host's OpenMP policy.
            env = {**os.environ, "OMP_THREAD_LIMIT": "1"}
            process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            first = True
            while True:
                self._check()
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise VisionReadError("本地 OCR 单页识别超时，请检查原页或降低分辨率后重试。")
                try:
                    output, _stderr = process.communicate(input=png if first else None, timeout=min(0.5, remaining))
                    break
                except subprocess.TimeoutExpired:
                    first = False
            self._check()
            if process.returncode:
                raise VisionReadError("本地 OCR 读取失败，请检查语言数据和原页。")
            if len(output) > MAX_OUTPUT_BYTES:
                raise VisionReadError("本地 OCR 输出超过限制，请缩小页面范围后重试。")
            return output
        except OSError as exc:
            raise VisionReadError("本地 OCR 进程无法启动，请检查安装。") from exc
        finally:
            try:
                if process is not None and process.poll() is None:
                    process.kill()
                    process.communicate()
            finally:
                if acquired:
                    slots.release()

    def read(self, png: bytes, locator: str, native_text: str) -> VisualReadResult:
        deadline = time.monotonic() + self._setting("timeout_seconds", 45)
        minimum = self._setting("min_confidence", 60)
        payload = self._recognize(png, deadline=deadline)
        result, confidence = parse_tsv(payload, locator, minimum)
        attempts = [{"languages": self.status.languages, "scale": 1.0, "psm": 3, "confidence": confidence}]
        selected = 0
        if confidence is not None and confidence < minimum and deadline - time.monotonic() > 1:
            scale, psm = _retry_profile(payload)
            primary = self.status.languages.split("+")[0]
            if primary != self.status.languages or scale != 1 or psm != 3:
                # One quality retry, sharing the original deadline. Reducing
                # oversized glyphs and removing secondary-language competition
                # can recover CJK text; it is not an unlimited retry loop.
                attempt = {"languages": primary, "scale": scale, "psm": psm, "confidence": None}
                attempts.append(attempt)
                try:
                    retried = self._recognize(_rescale(png, scale), deadline=deadline, languages=primary, psm=psm)
                    candidate, score = parse_tsv(retried, locator, minimum)
                    attempt["confidence"] = score
                    if score is not None and score > confidence:
                        result, confidence, selected = candidate, score, 1
                except VisionReadError:
                    # Preserve the original low-confidence text and warning if
                    # an optional enhancement fails. Cancellation still propagates.
                    attempt["status"] = "failed"
        self.pages.append({"locator": locator, "confidence": confidence, "text_complete": result.complete,
            "attempts": attempts, "selected_attempt": selected})
        return result
