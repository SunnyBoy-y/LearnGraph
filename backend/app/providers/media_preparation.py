"""Transparent API media adaptation; originals are never modified.

Audio uses lossless FLAC/PCM, or packet-copy segmentation for an already
compressed accepted format. Video uses constrained VBR (CRF), retaining its
audio packets. Every generated part is measured before it can be submitted.
"""
from __future__ import annotations

from contextlib import contextmanager
import csv
from dataclasses import dataclass
import hashlib
import json
import math
import mimetypes
from pathlib import Path
import shutil
import subprocess
import tempfile


class MediaPreparationError(RuntimeError):
    pass


@dataclass(frozen=True)
class MediaLimits:
    max_bytes: int
    max_seconds: float | None = None
    formats: tuple[str, ...] = ("flac", "wav", "mp3", "m4a", "ogg", "webm", "mp4", "mpeg", "mpga")


@dataclass(frozen=True)
class MediaPart:
    path: Path | None
    filename: str
    mime_type: str
    start: float = 0
    duration: float | None = None
    original: bytes | None = None

    def read(self) -> bytes:
        return self.original if self.original is not None else self.path.read_bytes()


def _run(argv, *, seconds=180):
    try:
        result = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True,
                                timeout=max(180, seconds), check=False,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise MediaPreparationError("Media processing is unavailable or timed out") from exc
    if result.returncode:
        raise MediaPreparationError("Media processing failed: " + result.stderr.decode("utf-8", "replace")[-1200:])
    return result.stdout


def probe(path: Path) -> dict:
    exe = shutil.which("ffprobe")
    if not exe:
        raise MediaPreparationError("ffprobe is required to prepare this media")
    try:
        return json.loads(_run([exe, "-v", "error", "-show_format", "-show_streams", "-of", "json", str(path)]))
    except (ValueError, TypeError) as exc:
        raise MediaPreparationError("The media metadata could not be read") from exc


def _duration(info):
    try:
        value = float(info.get("format", {}).get("duration", 0))
        return value if math.isfinite(value) and value > 0 else None
    except (TypeError, ValueError):
        return None


def _audio_encoding(info, limits):
    audio = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), {})
    fmt = str(audio.get("sample_fmt", ""))
    if fmt.startswith(("flt", "dbl")):
        # FLAC quantizes floating PCM: preserve its representation in WAV.
        if "wav" not in limits.formats:
            raise MediaPreparationError("This API cannot accept the source's lossless floating-point audio")
        return "wav", "pcm_f64le" if fmt.startswith("dbl") else "pcm_f32le"
    bits = int(audio.get("bits_per_raw_sample") or audio.get("bits_per_sample") or 16)
    if bits > 24 and "wav" in limits.formats:
        return "wav", "pcm_s32le"
    if "flac" in limits.formats:
        return "flac", "flac"
    if "wav" in limits.formats:
        bits = int(audio.get("bits_per_raw_sample") or audio.get("bits_per_sample") or 16)
        return "wav", "pcm_s32le" if bits > 24 else "pcm_s24le" if bits > 16 else "pcm_s16le"
    raise MediaPreparationError("The API has no supported lossless audio transfer format")


@contextmanager
def prepare_audio(content: bytes, filename: str, mime_type: str, limits: MediaLimits, *, cache_root=None):
    if limits.max_bytes <= 0:
        raise MediaPreparationError("The audio API byte limit must be positive")
    ext = Path(filename).suffix.lower().lstrip(".")
    # Ordinary requests keep their original format and incur no subprocess.
    if len(content) <= limits.max_bytes and ext in limits.formats and limits.max_seconds is None:
        yield (MediaPart(None, filename, mime_type, original=content),)
        return
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        if len(content) <= limits.max_bytes and ext in limits.formats:
            yield (MediaPart(None, filename, mime_type, original=content),)
            return
        raise MediaPreparationError("ffmpeg is required to prepare this audio")
    parent = Path(cache_root) if cache_root else None
    if parent:
        parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="audio-", dir=parent) as directory:
        root = Path(directory)
        source = root / ("source." + (ext or "bin"))
        source.write_bytes(content)
        try:
            info = probe(source)
        except MediaPreparationError:
            if len(content) <= limits.max_bytes and ext in limits.formats:
                yield (MediaPart(None, filename, mime_type, original=content),)
                return
            raise
        duration = _duration(info)
        if len(content) <= limits.max_bytes and ext in limits.formats and (
                limits.max_seconds is None or duration is not None and duration <= limits.max_seconds):
            yield (MediaPart(source, filename, mime_type, duration=duration),)
            return
        if not duration:
            raise MediaPreparationError("Audio duration is required for lossless segmentation")
        stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), {})
        if ext in limits.formats and not str(stream.get("codec_name", "")).startswith("pcm_"):
            # Avoid expanding hours of compressed audio to a huge temporary
            # PCM file merely to discover that the original is smaller.
            encoded, out_ext = source, ext
        else:
            out_ext, codec = _audio_encoding(info, limits)
            encoded = root / ("lossless." + out_ext)
            cmd = [ffmpeg, "-nostdin", "-v", "error", "-y", "-i", str(source), "-map", "0:a:0", "-vn", "-c:a", codec, "-threads", "2"]
            if codec == "flac":
                cmd += ["-compression_level", "8"]
            _run(cmd + [str(encoded)], seconds=duration * 2 + 60)
        # An accepted lossy original must not be re-encoded with a lossy codec.
        # Copy its packets when that is smaller than lossless PCM/FLAC.
        if ext in limits.formats and source.stat().st_size <= encoded.stat().st_size:
            encoded, out_ext = source, ext
        if encoded.stat().st_size <= limits.max_bytes and (limits.max_seconds is None or duration <= limits.max_seconds):
            yield (MediaPart(encoded, Path(filename).stem + "." + out_ext,
                             mimetypes.guess_type(str(encoded))[0] or "audio/flac", duration=duration),)
            return
        initial = min((limits.max_seconds * .98) if limits.max_seconds else duration,
                      duration * limits.max_bytes / max(1, encoded.stat().st_size) * .85)
        # A single segment muxer pass preserves contiguous packets. Repeated
        # seek/copy calls can skip or duplicate packets at segment boundaries.
        while initial >= .1:
            timeline = root / "segments.csv"
            _run([ffmpeg, "-nostdin", "-v", "error", "-y", "-i", str(encoded), "-map", "0:a:0",
                  "-c:a", "copy", "-f", "segment", "-segment_time", str(initial),
                  "-segment_list", str(timeline), "-segment_list_type", "csv", "-reset_timestamps", "1",
                  str(root / ("part-%06d." + out_ext))], seconds=duration * 2 + 60)
            parts = []
            with timeline.open(encoding="utf-8", newline="") as handle:
                for name, begin, end in csv.reader(handle):
                    output = root / Path(name).name
                    seconds = _duration(probe(output)) or float(end) - float(begin)
                    parts.append(MediaPart(output, output.name,
                                           mimetypes.guess_type(str(output))[0] or "audio/flac",
                                           start=float(begin), duration=seconds))
            if parts and all(p.path.stat().st_size <= limits.max_bytes and (
                    limits.max_seconds is None or p.duration <= limits.max_seconds) for p in parts):
                yield tuple(parts)
                return
            for part in parts:
                part.path.unlink(missing_ok=True)
            initial /= 2
        raise MediaPreparationError("An audio frame cannot fit the API limit without losing content")


@contextmanager
def prepare_video(content: bytes, filename: str, mime_type: str, max_bytes: int, *, cache_root=None):
    if len(content) <= max_bytes:
        yield content, mime_type
        return
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise MediaPreparationError("ffmpeg is required to prepare this video")
    parent = Path(cache_root) if cache_root else None
    if parent:
        parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(content).hexdigest()
    cached = parent / (digest + "-vbr-" + str(max_bytes) + ".mp4") if parent else None
    if cached and cached.is_file() and 0 < cached.stat().st_size <= max_bytes:
        yield cached.read_bytes(), "video/mp4"
        return
    with tempfile.TemporaryDirectory(prefix="video-", dir=parent) as directory:
        root = Path(directory)
        source = root / ("source" + (Path(filename).suffix or ".mp4"))
        source.write_bytes(content)
        duration = _duration(probe(source))
        if not duration:
            raise MediaPreparationError("The video duration could not be read")
        # Constrained VBR, not constant bitrate. Audio packets are preserved.
        target_rate = max(128000, int(max_bytes * 8 / duration * .85))
        for crf in (23, 28, 32):
            output = root / "transfer.mp4"
            _run([ffmpeg, "-nostdin", "-v", "error", "-y", "-i", str(source),
                  "-map", "0:v:0", "-map", "0:a?", "-c:v", "libx264", "-preset", "medium",
                  "-crf", str(crf), "-maxrate", str(target_rate), "-bufsize", str(target_rate * 2),
                  "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", str(output)],
                 seconds=duration * 4 + 120)
            if output.stat().st_size <= max_bytes:
                if cached:
                    temporary = root / "cache.mp4"
                    shutil.copyfile(output, temporary)
                    temporary.replace(cached)
                yield output.read_bytes(), "video/mp4"
                return
        raise MediaPreparationError("The video cannot fit one API request while retaining its audio; use a segmented media task")
