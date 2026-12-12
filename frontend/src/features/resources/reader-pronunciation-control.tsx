import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Square, Volume2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLatestCallback } from "@/hooks/use-latest-callback";
import { hasOtherAudioPlayback, subscribeAudioPlayback } from "@/lib/audio-playback-activity";
import { tx, useI18n } from "@/lib/i18n";
import { useAllPreviewsPaused } from "@/lib/preview-pause-controller";
import { BrowserTTSPlayback } from "@/features/voice/voice-browser-tts";
import { defaultVoiceTTS, systemVoiceSupported } from "@/features/voice/voice-tts-settings";
import { isLocalEnglishVoice, readerPronunciationText } from "./reader-pronunciation";

function englishVoices() {
  try { return systemVoiceSupported() ? window.speechSynthesis.getVoices().filter(isLocalEnglishVoice) : []; }
  catch { return []; }
}

function mediaIsPlaying() {
  if (typeof document === "undefined") return false;
  return [...document.querySelectorAll<HTMLMediaElement>("audio,video")].some(media => !media.paused && !media.ended);
}

export function ReaderPronunciation({ text }: { text: string }) {
  useI18n();
  const playback = useRef<BrowserTTSPlayback | null>(null);
  const voiceUsed = useRef("");
  const operation = useRef(0);
  const [voices, setVoices] = useState(englishVoices);
  const [mediaBusy, setMediaBusy] = useState(mediaIsPlaying);
  const [phase, setPhase] = useState<"idle" | "pending" | "speaking">("idle");
  const [notice, setNotice] = useState("");
  const otherAudio = useSyncExternalStore(subscribeAudioPlayback, () => hasOtherAudioPlayback(playback.current ?? undefined), () => true);
  const globalPaused = useAllPreviewsPaused();
  const target = readerPronunciationText(text);
  const dispose = useCallback(() => {
    operation.current++;
    const current = playback.current;
    playback.current = null;
    try { current?.close(); } catch { /* A disappearing native output must not stop another player. */ }
  }, []);
  const stop = useLatestCallback((message: string = "") => { dispose(); setPhase("idle"); setNotice(message); });

  useEffect(() => {
    const synth = systemVoiceSupported() ? window.speechSynthesis : null;
    const refresh = () => {
      const eligible = englishVoices();
      setVoices(eligible);
      if (playback.current && !eligible.some(voice => voice.voiceURI === voiceUsed.current)) stop(tx("本机英语音色已变化，请重新播放", "Local English voices changed. Play again."));
    };
    const onActivity = () => {
      if (playback.current && hasOtherAudioPlayback(playback.current)) stop(tx("其他语音已接管，已停止本机朗读", "Other speech took over. Local reading stopped."));
    };
    const onMedia = () => {
      const active = mediaIsPlaying();
      setMediaBusy(active);
      if (active && playback.current) stop(tx("媒体已开始播放，已停止本机朗读", "Media playback started. Local reading stopped."));
    };
    const onVisibility = () => { if (document.visibilityState === "hidden") stop(); };
    const onPageHide = () => stop();
    const containsMedia = (node: Node) => node instanceof Element && (node.matches("audio,video") || node.querySelector("audio,video"));
    const mediaChanges = new MutationObserver(records => {
      if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(containsMedia))) onMedia();
    });
    mediaChanges.observe(document.body, { childList: true, subtree: true });
    const unsubscribe = subscribeAudioPlayback(onActivity);
    synth?.addEventListener?.("voiceschanged", refresh);
    for (const event of ["play", "pause", "ended"]) document.addEventListener(event, onMedia, true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    refresh(); onMedia(); onActivity();
    return () => {
      unsubscribe();
      synth?.removeEventListener?.("voiceschanged", refresh);
      for (const event of ["play", "pause", "ended"]) document.removeEventListener(event, onMedia, true);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      mediaChanges.disconnect();
      dispose();
    };
  }, [dispose, stop]);
  useEffect(() => { if (globalPaused) stop(); }, [globalPaused, stop]);

  const reason = !target ? tx("此选区暂不支持本机朗读", "Local reading is unavailable for this selection")
    : !systemVoiceSupported() || !voices.length ? tx("当前设备未报告本地英语音色", "No local English voice reported by this device")
      : otherAudio || mediaBusy || globalPaused ? tx("其他语音或媒体正在使用播放通道", "Other speech or media is using playback") : "";
  function play() {
    if (playback.current) { stop(); return; }
    const eligible = englishVoices();
    if (!target || !eligible.length || hasOtherAudioPlayback() || mediaIsPlaying() || globalPaused || document.visibilityState === "hidden") return;
    const synth = window.speechSynthesis;
    if (synth.speaking || synth.pending || synth.paused) { setNotice(tx("系统语音正在使用中，请稍后重试", "System speech is in use. Try again later.")); return; }
    const voice = eligible.find(item => item.lang.toLowerCase() === "en-us") ?? eligible[0];
    const id = ++operation.current;
    voiceUsed.current = voice.voiceURI;
    setPhase("pending");
    setNotice(tx("正在等待本机朗读…", "Waiting for local reading…"));
    const player = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native", systemVoice: voice.voiceURI, rate: 0.9 }, ({ phase: next }) => {
      if (operation.current !== id) return;
      if (next === "started") { setPhase("speaking"); setNotice(tx("正在使用本机英语音色朗读", "Reading with a local English voice")); }
      else stop(next === "ended" ? tx("本机朗读已结束", "Local reading ended") : tx("本机朗读不可用，可稍后重试", "Local reading unavailable. Try again later."));
    }, undefined, isLocalEnglishVoice);
    playback.current = player;
    player.accept({ action: "speak", generation_id: 0, turn_id: "reader-pronunciation", sentence_seq: 1, text: target });
  }

  return <div className="min-w-0 space-y-1.5" data-reader-pronunciation>
    <div className="flex min-w-0 items-start justify-between gap-2">
      <h3 className="max-h-28 min-w-0 flex-1 overflow-y-auto break-words text-xl font-semibold [overflow-wrap:anywhere]">{text}</h3>
      <span title={phase !== "idle" ? tx("停止本机朗读", "Stop local reading") : reason || tx("本机英语合成朗读（非原文录音）", "Local English synthesis, not a source recording")}>
        <Button type="button" size="icon-sm" variant="ghost" aria-label={phase !== "idle" ? tx("停止本机朗读", "Stop local reading") : tx("本机英语朗读", "Read with a local English voice")} disabled={phase === "idle" && Boolean(reason)} onClick={play}>{phase !== "idle" ? <Square /> : <Volume2 />}</Button>
      </span>
    </div>
    {notice ? <p role="status" className="break-words text-xs text-muted-foreground">{notice}</p> : null}
  </div>;
}
