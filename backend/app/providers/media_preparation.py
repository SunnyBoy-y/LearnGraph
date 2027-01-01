"""Transparent API media adaptation; originals are never modified.

ASR uses lossless FLAC/PCM or packet-copy segmentation. A single chat request
can instead require an MP3 or a size-targeted, two-pass VBR video copy.
"""
from __future__ import annotations

from contextlib import contextmanager
import csv
from dataclasses import dataclass
from fractions import Fraction
import json
import math
import mimetypes
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
from uuid import uuid4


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
                                timeout=seconds, check=False,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise MediaPreparationError("Media processing is unavailable or timed out") from exc
    if result.returncode:
        raise MediaPreparationError("Media processing failed: " + result.stderr.decode("utf-8", "replace")[-1200:])
    return result.stdout


_LOCAL_MEDIA = ["-protocol_whitelist", "file", "-format_whitelist",
                "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,asf,mpeg,mpegts,ogg,mp3,flac,wav,aac,amr,aiff,caf,ac3"]


def probe(path: Path) -> dict:
    exe = shutil.which("ffprobe")
    if not exe:
        raise MediaPreparationError("ffprobe is required to prepare this media")
    try:
        return json.loads(_run([exe, "-v", "error", *_LOCAL_MEDIA, "-show_format", "-show_streams",
                                "-of", "json", str(path)], seconds=30))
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


_CHAT_ENCODERS = threading.BoundedSemaphore(2)


def _stage_source(source: Path, chunks, expected_size: int) -> None:
    with source.open('xb') as output:
        for chunk in chunks:
            if output.tell() + len(chunk) > expected_size:
                raise MediaPreparationError('Source size changed')
            output.write(chunk)
        if output.tell() != expected_size:
            raise MediaPreparationError('Incomplete source')


def sample_video_frames(content, *, count: int, max_bytes: int, expected_size: int | None = None) -> list[bytes]:
    """Bounded visual fallback for image-capable transports without video input."""
    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg or not 1 <= count <= 12 or max_bytes <= 0:
        raise MediaPreparationError('Video sampling is unavailable')
    with _CHAT_ENCODERS, tempfile.TemporaryDirectory(prefix='lg-video-') as directory:
        root = Path(directory)
        source = root / 'source'
        if isinstance(content, bytes):
            _stage_source(source, [content], len(content))
        else:
            _stage_source(source, content, expected_size or 0)
        info = probe(source)
        duration = _duration(info)
        tracks = _tracks(info, 'video')
        if (not duration or duration > 3600 or len(tracks) != 1 or
                int(tracks[0].get('width') or 0) * int(tracks[0].get('height') or 0) > 40_000_000):
            raise MediaPreparationError('Cannot sample this video within the decoder budget')
        # Take at most two frames per second and cover the whole timeline.
        rate = min(2, count / duration)
        _run([ffmpeg, '-nostdin', '-v', 'error', '-xerror', '-threads', '2', '-filter_threads', '2',
              *_LOCAL_MEDIA, '-i', str(source), '-map', '0:V:0', '-an', '-sn', '-dn',
              '-vf', f'fps={rate:.10f}:round=up,scale=768:768:force_original_aspect_ratio=decrease',
              '-frames:v', str(count), '-q:v', '4', str(root / 'frame-%02d.jpg')], seconds=60)
        files = sorted(root.glob('frame-*.jpg'))
        if not files or sum(frame.stat().st_size for frame in files) > max_bytes:
            raise MediaPreparationError('No frames fit the model input budget')
        return [frame.read_bytes() for frame in files]


def _tracks(info, kind):
    return [s for s in info.get("streams", []) if s.get("codec_type") == kind
            and not s.get("disposition", {}).get("attached_pic")]


def _frame_rate(track) -> Fraction | None:
    for key in ('avg_frame_rate', 'r_frame_rate'):
        try:
            rate = Fraction(track.get(key))
        except (ValueError, TypeError, ZeroDivisionError, OverflowError):
            continue
        if rate > 0:
            return rate
    return None


def _fits(output: Path, maximum: int, duration: float, video: bool, audio_count: int) -> bool:
    if not output.is_file() or not 0 < output.stat().st_size <= maximum:
        return False
    result = probe(output)
    actual = _duration(result)
    return bool(actual and abs(actual - duration) <= max(.25, min(1, duration * .01))
                and bool(_tracks(result, 'video')) == video and len(_tracks(result, 'audio')) == audio_count)


def _encode_chat(source: Path, max_bytes: int, *, video: bool) -> bytes:
    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg:
        raise MediaPreparationError('ffmpeg is unavailable')
    info = probe(source)
    duration = _duration(info)
    audio = _tracks(info, 'audio')
    videos = _tracks(info, 'video')
    if (not duration or duration > 24 * 3600 or len(audio) > 8 or len(videos) != int(video)
            or (not video and len(audio) != 1)):
        raise MediaPreparationError('Cannot prepare all tracks with a reliable duration')
    if video and int(videos[0].get('width', 0)) * int(videos[0].get('height', 0)) > 40_000_000:
        raise MediaPreparationError('Video frame exceeds decoder budget')
    command = [ffmpeg, '-nostdin', '-v', 'error', '-xerror', '-y', '-threads', '2', '-filter_threads', '2',
               *_LOCAL_MEDIA, '-i', str(source), '-map_metadata', '-1', '-map_chapters', '-1']
    output = source.parent / ('transfer.mp4' if video else 'transfer.mp3')
    deadline = time.monotonic() + min(900, 120 + duration * 4)

    def run(args):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise MediaPreparationError('Transcoding timed out')
        _run(command + args, seconds=remaining)

    # The fuse is above the actual byte ceiling. Never return a file stopped by -fs.
    finish = ['-fs', str(max_bytes + 1024 * 1024), str(output)]
    for attempt, margin in enumerate((.90, .73)):
        rate = int(max_bytes * 8 * margin / duration)
        if not video:
            if rate < 16000:
                break
            bitrate = min(192, rate // 1000)
            run(['-map', '0:a:0', '-vn', '-c:a', 'libmp3lame', '-abr', '1', '-b:a', f'{bitrate}k',
                 '-ac', '1' if bitrate < 64 or audio[0].get('channels') == 1 else '2',
                 '-ar', '16000' if bitrate < 48 else '44100', *finish])
        else:
            # Budget audio first. Keep compatible AAC packets byte-for-byte when possible.
            rates = [int(s.get('bit_rate') or 0) for s in audio]
            copy = (not attempt and all(s.get('codec_name') == 'aac' for s in audio)
                    and all(r > 0 for r in rates) and sum(rates) <= rate * .4)
            per_track = min(128000, max(24000, rate // (5 * max(1, len(audio)))))
            audio_rate = sum(rates) if copy else per_track * len(audio)
            budget = min(8_000_000, rate - audio_rate)
            if budget < 48000:
                break
            edge = 1920 if budget >= 2_000_000 else 1280 if budget >= 700000 else 854 if budget >= 240000 else 480
            fps = 30 if budget >= 700000 else 20 if budget >= 240000 else 12
            scale = (f"scale=w='min(iw,{edge})':h='min(ih,{edge})':"
                     'force_original_aspect_ratio=decrease:force_divisible_by=2')
            frame_rate = _frame_rate(videos[0])
            if frame_rate is not None and frame_rate > fps:
                scale = f'fps={fps},' + scale
            vbr = ['-map', '0:V:0', '-vf', scale, '-c:v', 'libx264', '-threads', '2',
                   '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-b:v', str(budget),
                   '-maxrate', str(2 * budget), '-bufsize', str(4 * budget),
                   '-passlogfile', str(source.parent / 'video-pass')]
            sound = ['-c:a', 'copy'] if copy else ['-c:a', 'aac', '-b:a', str(per_track), '-ac', '1' if per_track < 64000 else '2']
            run([*vbr, '-pass', '1', '-an', '-f', 'null', '-'])
            run([*vbr, '-pass', '2', '-map', '0:a?', *sound, '-movflags', '+faststart', *finish])
        if _fits(output, max_bytes, duration, video, len(audio)):
            return output.read_bytes()
    raise MediaPreparationError('The complete media cannot fit this request')


def prepare_chat_media(chunks, *, expected_size: int, max_bytes: int, video: bool, cache_root: Path | None) -> bytes:
    """Stream a stored original to a private job directory; retain no derivatives."""
    if expected_size <= 0 or max_bytes <= 0:
        raise MediaPreparationError('Empty media or no transfer budget')
    if not _CHAT_ENCODERS.acquire(timeout=60):
        raise MediaPreparationError('Media encoders are busy')
    try:
        if cache_root:
            cache_root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='av-' + uuid4().hex + '-', dir=cache_root) as folder:
            source = Path(folder) / 'source.bin'
            _stage_source(source, chunks, expected_size)
            return _encode_chat(source, max_bytes, video=video)
    except (OSError, ValueError, OverflowError) as exc:
        raise MediaPreparationError('Cannot prepare media') from exc
    finally:
        _CHAT_ENCODERS.release()


@contextmanager
def prepare_video(content: bytes, filename: str, mime_type: str, max_bytes: int, *, cache_root=None):
    if len(content) <= max_bytes:
        yield content, mime_type
        return
    yield prepare_chat_media([content], expected_size=len(content), max_bytes=max_bytes, video=True,
                             cache_root=Path(cache_root) if cache_root else None), 'video/mp4'
