import { useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play, RotateCcw, Volume2 } from "lucide-react";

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
import { usePreviewPause } from "@/lib/preview-pause-controller";

function clock(value: number) {
  if (!Number.isFinite(value)) return "0:00";
  const seconds = Math.max(0, Math.floor(value));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function AudioLearningPlayer({ blob, url, filename }: { blob?: Blob; url?: string; filename: string }) {
  const playerRef = useRef<HTMLElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [source, setSource] = useState("");
  const [peaks, setPeaks] = useState<number[]>([]);
  const [decodeError, setDecodeError] = useState("");
  const [playbackError, setPlaybackError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const { paused: systemPaused, toggle: toggleSystemPause } = usePreviewPause(playerRef);

  useEffect(() => {
    setPlaybackError("");
    setPlaying(false);
    setDuration(0);
    setCurrentTime(0);
    if (url) { setSource(url); return; }
    if (!blob) return;
    const objectUrl = URL.createObjectURL(blob);
    setSource(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob, url]);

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

  const progress = duration ? currentTime / duration : 0;
  const activeBars = useMemo(() => Math.floor(progress * peaks.length), [peaks.length, progress]);

  function syncDuration(media: HTMLAudioElement) {
    const next = media.duration;
    setDuration(Number.isFinite(next) && next > 0 ? next : 0);
  }

  function seek(ratio: number) {
    const audio = audioRef.current;
    if (!audio || !duration) return;
    audio.currentTime = Math.min(duration, Math.max(0, ratio * duration));
    setCurrentTime(audio.currentTime);
  }

  return (
    <section className="audio-learning-player" aria-label={`音频播放器 ${filename}`} ref={playerRef}>
      <audio
        onCanPlay={() => setPlaybackError("")}
        onError={() => setPlaybackError("当前浏览器无法解码此音频，请下载后使用本地播放器查看。")}
        onDurationChange={(event) => syncDuration(event.currentTarget)}
        onEnded={() => setPlaying(false)}
        onLoadedMetadata={(event) => {
          setPlaybackError("");
          syncDuration(event.currentTarget);
        }}
        onPause={() => setPlaying(false)}
        onPlay={() => {
          setPlaybackError("");
          setPlaying(true);
        }}
        onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
        preload="metadata"
        ref={audioRef}
        src={source || undefined}
      />
      <div className="audio-learning-player__heading">
        <div>
          <p>音频资料</p>
          <strong>{filename}</strong>
        </div>
        <span>{clock(currentTime)} / {clock(duration)}</span>
      </div>
      <button
        aria-label="音频波形时间轴"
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
        )) : <span className="text-xs text-muted-foreground">使用时间轴播放</span>}
      </button>
      {!peaks.length ? (
        <Slider
          aria-label="音频播放位置"
          className="audio-learning-player__timeline"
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
          aria-label={playing ? "暂停" : "播放"}
          onClick={() => {
            const audio = audioRef.current;
            if (!audio) return;
            if (systemPaused) {
              toggleSystemPause();
            } else if (audio.paused) {
              setPlaybackError("");
              if (audio.error) {
                audio.load();
              }
              void audio.play().catch(() => setPlaybackError("音频播放失败，请检查文件格式或重试。"));
            } else {
              audio.pause();
            }
          }}
          size="icon"
        >
          {playing ? <Pause /> : <Play />}
        </Button>
        <Button aria-label="回到开头" onClick={() => seek(0)} size="icon-sm" variant="ghost">
          <RotateCcw />
        </Button>
        <Volume2 className="size-4 text-muted-foreground" />
        <Slider
          aria-label="音量"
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
          <span className="sr-only">播放速度</span>
          <Select
            onValueChange={(raw) => {
              const value = Number(raw);
              setRate(value);
              if (audioRef.current) audioRef.current.playbackRate = value;
            }}
            value={String(rate)}
          >
            <SelectTrigger aria-label="播放速度" className="h-8 w-[76px] text-xs">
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
    </section>
  );
}
