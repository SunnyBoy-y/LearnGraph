import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useMemo, useRef, useState } from "react";
import { ListEnd, ListStart, Pause, Play, Repeat2, RotateCcw, Volume2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { stopPreviewMedia, usePreviewPause } from "@/lib/preview-pause-controller";
import { useLatestCallback } from "@/hooks/use-latest-callback";
import { AUDIO_REPEAT_MIN_SECONDS as MIN_LOOP_SECONDS, audioSegmentFits } from "@/lib/audio-timeline";
import { useAudioStudy, type AudioSegmentCommand } from "./audio-study-context";

function clock(value: number) {
  if (!Number.isFinite(value)) return "0:00";
  const seconds = Math.max(0, Math.floor(value));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function markerClock(value: number | null) {
  if (value === null) return "--:--.-";
  const tenths = Math.floor(value * 10);
  return `${clock(tenths / 10)}.${tenths % 10}`;
}

export function AudioLearningPlayer({ blob, url, filename }: { blob?: Blob; url?: string; filename: string }) {
  useUiLocale();
  const playerRef = useRef<HTMLElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const repeatOwner = useRef<string | undefined>(undefined);
  const playbackRequest = useRef<{ source: string; stopped: boolean } | undefined>(undefined);
  const [source, setSource] = useState("");
  const [peaks, setPeaks] = useState<number[]>([]);
  const [decodeError, setDecodeError] = useState("");
  const [playbackError, setPlaybackError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const [loopStart, setLoopStart] = useState<number | null>(null);
  const [loopEnd, setLoopEnd] = useState<number | null>(null);
  const [loopEnabled, setLoopEnabled] = useState(false);
  const { paused: systemPaused, toggle: toggleSystemPause } = usePreviewPause(playerRef);
  const study = useAudioStudy();
  const registerStudy = study?.register;
  const publishStudy = study?.publish;

  function clearLoop() {
    repeatOwner.current = undefined;
    setLoopEnabled(false);
    setLoopStart(null);
    setLoopEnd(null);
  }

  useEffect(() => {
    if (playbackRequest.current) playbackRequest.current.stopped = true;
    setPlaybackError("");
    setPlaying(false);
    setDuration(0);
    setCurrentTime(0);
    clearLoop();
    if (url) { setSource(url); return; }
    if (!blob) { setSource(""); return; }
    const objectUrl = URL.createObjectURL(blob);
    setSource(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob, url]);

  useEffect(() => {
    const audio = audioRef.current;
    return () => {
      if (playbackRequest.current) playbackRequest.current.stopped = true;
      if (audio) stopPreviewMedia(audio);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setPeaks([]);
    setDecodeError("");
    if (!blob || blob.size > 4 * 1024 * 1024 || !duration || duration > 180) return;
    void blob.arrayBuffer().then(async (data) => {
      const context = new AudioContext();
      try {
        const buffer = await context.decodeAudioData(data.slice(0));
        if (cancelled) return;
        const channel = buffer.getChannelData(0);
        const count = 180;
        const block = Math.max(1, Math.floor(channel.length / count));
        const next = Array.from({ length: count }, (_, index) => {
          let max = 0;
          const end = Math.min(channel.length, (index + 1) * block);
          for (let offset = index * block; offset < end; offset += 1) {
            max = Math.max(max, Math.abs(channel[offset] ?? 0));
          }
          return max;
        });
        const largest = Math.max(...next, 0.01);
        setPeaks(next.map((value) => value / largest));
      } catch {
        if (!cancelled) setDecodeError("当前浏览器无法解码波形，仍可使用原生时间轴播放。");
      } finally {
        void context.close();
      }
    });
    return () => { cancelled = true; };
  }, [blob, duration]);

  // Native timeupdate is too coarse for short clips at higher playback rates.
  useEffect(() => {
    if (!playing || !loopEnabled || systemPaused || loopStart === null || loopEnd === null) return;
    let frame: number;
    const tick = () => {
      const audio = audioRef.current;
      if (audio && !audio.paused && (audio.currentTime >= loopEnd || audio.currentTime < loopStart)) {
        audio.currentTime = loopStart;
        setCurrentTime(loopStart);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, loopEnabled, loopStart, loopEnd, systemPaused]);

  const progress = duration ? currentTime / duration : 0;
  const activeBars = useMemo(() => Math.floor(progress * peaks.length), [peaks.length, progress]);

  function syncDuration(media: HTMLAudioElement) {
    const next = media.duration;
    const valid = Number.isFinite(next) && next > 0;
    setDuration(valid ? next : 0);
    if (!valid || (loopStart !== null && loopStart > next - MIN_LOOP_SECONDS) || (loopEnd !== null && loopEnd > next)) {
      clearLoop();
    }
  }

  function seek(ratio: number, ownerId?: string) {
    const audio = audioRef.current;
    if (!audio || !duration) return;
    if (!ownerId || ownerId !== repeatOwner.current) repeatOwner.current = undefined;
    audio.currentTime = Math.min(duration, Math.max(0, ratio * duration));
    if (loopStart !== null && loopEnd !== null && (audio.currentTime < loopStart || audio.currentTime >= loopEnd)) {
      setLoopEnabled(false);
    }
    setCurrentTime(audio.currentTime);
  }

  function requestPlayback(audio: HTMLAudioElement) {
    const attempt = { source, stopped: false };
    playbackRequest.current = attempt;
    void audio.play().then(() => {
      if (playbackRequest.current === attempt && attempt.stopped) stopPreviewMedia(audio);
    }).catch(() => {
      if (playbackRequest.current === attempt && !attempt.stopped && audio.getAttribute("src") === attempt.source) setPlaybackError(translateUi("音频播放失败，请检查文件格式或重试。", "Audio playback failed. Check the file format or try again."));
    });
  }

  function playAudio(audio: HTMLAudioElement) {
    setPlaybackError("");
    if (audio.error) audio.load();
    if (loopEnabled && loopStart !== null && loopEnd !== null && (audio.currentTime < loopStart || audio.currentTime >= loopEnd)) {
      audio.currentTime = loopStart;
      setCurrentTime(loopStart);
    }
    requestPlayback(audio);
  }

  const handleSegment = useLatestCallback((command: AudioSegmentCommand) => {
    const audio = audioRef.current;
    if (!audio || !source || audio.getAttribute("src") !== source || !audioSegmentFits(command, duration)) return false;
    if (systemPaused && command.action !== "stop-repeat") return false;
    try {
      if (command.action === "stop-repeat") {
        if (!command.ownerId || command.ownerId !== repeatOwner.current || !loopEnabled || loopStart !== command.start || loopEnd !== command.end) return false;
        if (playbackRequest.current) playbackRequest.current.stopped = true;
        stopPreviewMedia(audio);
        repeatOwner.current = undefined;
        setLoopEnabled(false);
        setPlaying(false);
        return true;
      }
      if (command.action === "locate") { seek(command.start / duration, command.ownerId); return true; }
      if (command.action !== "repeat" || command.end - command.start < MIN_LOOP_SECONDS) return false;
      repeatOwner.current = command.ownerId;
      audio.currentTime = command.start;
      setCurrentTime(command.start);
      setLoopStart(command.start);
      setLoopEnd(command.end);
      setLoopEnabled(true);
      setPlaybackError("");
      requestPlayback(audio);
      return true;
    } catch {
      setPlaybackError(translateUi("音频暂时无法定位，请稍后重试。", "The audio cannot seek yet. Please try again."));
      return false;
    }
  });
  useEffect(() => registerStudy?.(handleSegment), [registerStudy, handleSegment]);
  useEffect(() => {
    publishStudy?.({ ready: Boolean(source && duration), duration, currentTime, suspended: systemPaused, loopStart, loopEnd, loopEnabled });
  }, [publishStudy, source, duration, currentTime, systemPaused, loopStart, loopEnd, loopEnabled]);

  const canMarkStart = duration >= MIN_LOOP_SECONDS && currentTime <= duration - MIN_LOOP_SECONDS;
  const canMarkEnd = loopStart !== null && currentTime >= loopStart + MIN_LOOP_SECONDS && currentTime <= duration;

  return (
    <section className="audio-learning-player" aria-label={`音频播放器 ${filename}`} ref={playerRef}>
      <audio
        onCanPlay={() => setPlaybackError("")}
        onError={() => setPlaybackError("当前浏览器无法解码此音频，请下载后使用本地播放器查看。")}
        onDurationChange={(event) => syncDuration(event.currentTarget)}
        onEnded={(event) => {
          setPlaying(false);
          if (loopEnabled && !systemPaused && loopStart !== null) {
            event.currentTarget.currentTime = loopStart;
            setCurrentTime(loopStart);
            playAudio(event.currentTarget);
          }
        }}
        onLoadedMetadata={(event) => {
          setPlaybackError("");
          syncDuration(event.currentTarget);
          event.currentTarget.playbackRate = rate;
          event.currentTarget.volume = volume;
        }}
        onPause={() => setPlaying(false)}
        onPlay={() => {
          setPlaybackError("");
          setPlaying(true);
        }}
        onTimeUpdate={(event) => {
          const audio = event.currentTarget;
          if (loopEnabled && !systemPaused && !audio.paused && loopStart !== null && loopEnd !== null && (audio.currentTime >= loopEnd || audio.currentTime < loopStart)) {
            audio.currentTime = loopStart;
          }
          setCurrentTime(audio.currentTime);
        }}
        preload="metadata"
        ref={audioRef}
        src={source || undefined}
      />
      <div className="audio-learning-player__heading">
        <div>
          <p>{translateUi("音频资料", "Audio source")}</p>
          <strong>{filename}</strong>
        </div>
        <span>{clock(currentTime)} / {clock(duration)}</span>
      </div>
      <button
        aria-label={translateUi("音频波形时间轴", "Audio waveform timeline")}
        className="audio-waveform"
        disabled={!peaks.length}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          seek((event.clientX - rect.left) / rect.width);
        }}
        type="button"
      >
        {peaks.length ? peaks.map((peak, index) => (
          <i
            className={cn(index <= activeBars && "is-played")}
            key={index}
            style={{ height: `${Math.max(8, peak * 82)}%` }}
          />
        )) : <span className="text-xs text-muted-foreground">{translateUi("使用时间轴播放", "Play using timeline")}</span>}
      </button>
      {!peaks.length ? (
        <Slider
          aria-label={translateUi("音频播放位置", "Audio playback position")}
          className="audio-learning-player__timeline"
          disabled={!duration}
          max={Math.max(1, duration)}
          onValueChange={([value]) => seek(value / Math.max(1, duration))}
          step={0.1}
          value={[currentTime]}
        />
      ) : null}
      {decodeError ? <p className="audio-learning-player__notice">{decodeError}</p> : null}
      {playbackError ? <p className="audio-learning-player__notice" role="alert">{playbackError}</p> : null}
      <div className="audio-learning-player__controls">
        <Button
          className="audio-learning-player__play"
          aria-label={playing ? translateUi("暂停", "Pause") : translateUi("播放", "Play")}
          onClick={() => {
            const audio = audioRef.current;
            if (!audio) return;
            if (systemPaused) {
              toggleSystemPause();
            } else if (audio.paused) {
              playAudio(audio);
            } else {
              if (playbackRequest.current) playbackRequest.current.stopped = true;
              audio.pause();
            }
          }}
          size="icon"
        >
          {playing ? <Pause /> : <Play />}
        </Button>
        <Button aria-label={translateUi("回到开头", "Back to start")} onClick={() => seek(0)} size="icon-sm" variant="ghost">
          <RotateCcw />
        </Button>
        <Volume2 className="size-4 text-muted-foreground" />
        <Slider
          aria-label={translateUi("音量", "Volume")}
          className="max-w-28"
          max={1}
          onValueChange={([value]) => {
            setVolume(value);
            if (audioRef.current) audioRef.current.volume = value;
          }}
          step={0.05}
          value={[volume]}
        />
        <label>
          <span className="sr-only">{translateUi("播放速度", "Playback speed")}</span>
          <Select
            onValueChange={(raw) => {
              const value = Number(raw);
              setRate(value);
              if (audioRef.current) audioRef.current.playbackRate = value;
            }}
            value={String(rate)}
          >
            <SelectTrigger aria-label={translateUi("播放速度", "Playback speed")} className="h-8 w-[76px] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {[0.75, 1, 1.25, 1.5, 2].map((value) => (
                <SelectItem key={value} value={String(value)}>
                  {value}x
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      </div>
      <div aria-label={translateUi("区间复听", "Segment repeat")} className="audio-learning-player__loop" role="group">
        <Button
          aria-label={translateUi("设为起点 A", "Set start A")}
          className="audio-learning-player__loop-mark"
          disabled={!canMarkStart}
          onClick={() => {
            const time = audioRef.current?.currentTime;
            if (time === undefined || !Number.isFinite(time) || time < 0 || time > duration - MIN_LOOP_SECONDS) return;
            repeatOwner.current = undefined;
            setLoopStart(time);
            setLoopEnd(null);
            setLoopEnabled(false);
          }}
          size="sm"
          title={translateUi("将当前位置设为复听起点 A", "Mark the current position as repeat start A")}
          variant="outline"
        >
          <ListStart /> A <span>{markerClock(loopStart)}</span>
        </Button>
        <Button
          aria-label={translateUi("设为终点 B", "Set end B")}
          className="audio-learning-player__loop-mark"
          disabled={!canMarkEnd}
          onClick={() => {
            const audio = audioRef.current;
            if (!audio || loopStart === null || !Number.isFinite(audio.currentTime) || audio.currentTime < loopStart + MIN_LOOP_SECONDS || audio.currentTime > duration) return;
            repeatOwner.current = undefined;
            setLoopEnd(audio.currentTime);
            setLoopEnabled(true);
            audio.currentTime = loopStart;
            setCurrentTime(loopStart);
          }}
          size="sm"
          title={translateUi("将当前位置设为终点 B（至少间隔 0.5 秒）", "Mark repeat end B (at least 0.5 seconds after A)")}
          variant="outline"
        >
          <ListEnd /> B <span>{markerClock(loopEnd)}</span>
        </Button>
        <Button
          aria-label={translateUi("区间循环", "Repeat segment")}
          aria-pressed={loopEnabled}
          disabled={loopStart === null || loopEnd === null}
          onClick={() => {
            const audio = audioRef.current;
            repeatOwner.current = undefined;
            if (!loopEnabled && audio && loopStart !== null && loopEnd !== null && (audio.currentTime < loopStart || audio.currentTime >= loopEnd)) {
              audio.currentTime = loopStart;
              setCurrentTime(loopStart);
            }
            setLoopEnabled(!loopEnabled);
          }}
          size="icon-sm"
          title={loopEnabled ? translateUi("关闭区间循环", "Turn segment repeat off") : translateUi("开启区间循环", "Turn segment repeat on")}
          variant={loopEnabled ? "secondary" : "ghost"}
        >
          <Repeat2 />
        </Button>
        <Button
          aria-label={translateUi("清除复听区间", "Clear repeat segment")}
          disabled={loopStart === null}
          onClick={clearLoop}
          size="icon-sm"
          title={translateUi("清除复听区间", "Clear repeat segment")}
          variant="ghost"
        >
          <X />
        </Button>
        <span aria-live="polite" className="sr-only">
          {loopEnabled ? translateUi(`正在循环 ${markerClock(loopStart)} 至 ${markerClock(loopEnd)}`, `Repeating ${markerClock(loopStart)} to ${markerClock(loopEnd)}`) : translateUi("区间循环已关闭", "Segment repeat off")}
        </span>
      </div>
    </section>
  );
}
