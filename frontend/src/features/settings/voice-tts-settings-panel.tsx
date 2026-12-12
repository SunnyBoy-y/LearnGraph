import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Check, Minus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { apiClient } from "@/api/client";
import { useAuth } from "@/features/auth/auth-context-value";
import { useSettingsDirty } from "@/lib/settings-dirty";
import { useUserPreference, type Preference } from "@/lib/user-preferences";
import { BrowserTTSPlayback, warmKokoro } from "@/features/voice/voice-browser-tts";
import { defaultVoiceTTS, systemVoiceSupported, voiceTTSPreferencePath, type VoiceTTSEngine, type VoiceTTSSettings } from "@/features/voice/voice-tts-settings";
import { SettingRow, SettingsSection } from "./settings-primitives";

const sample = "你好，我是 LearnGraph 的语音助手。今天想学习什么？";
const description: Record<VoiceTTSEngine, string> = {
  get volcengine() { return translateUi("默认的云端高质量流式播报，沿用工作区的火山引擎配置。", "High-quality cloud streaming using the workspace Volcengine configuration.") },
  get "browser-native"() { return translateUi("无需配置、无需下载模型，也无需 TTS API Key。音色与离线能力取决于当前设备。", "No configuration, model download or TTS API key required. Voices and offline support depend on this device.") },
  get "browser-kokoro"() { return translateUi("Kokoro 中文模型 · WebGPU 优先，WebAssembly 备用。首次需从 Hugging Face 下载约 339 MB 模型权重并由浏览器缓存。", "Kokoro Chinese model · WebGPU preferred, with WebAssembly fallback. Downloads about 339 MB from Hugging Face on first use and caches it in the browser.") },
};

const capabilitiesByEngine: Record<VoiceTTSEngine, Array<{ label: string; supported: boolean; note?: string }>> = {
  volcengine: [
    { get label() { return translateUi("连续语音播报", "Continuous speech") }, supported: true },
    { get label() { return translateUi("主动语音打断", "Voice interruption") }, supported: true },
    { get label() { return translateUi("实时音量压低", "Realtime audio ducking") }, supported: true },
    { get label() { return translateUi("PCM 音频访问", "PCM audio access") }, supported: true },
    { get label() { return translateUi("无需 TTS API Key", "No TTS API key required") }, supported: false, get note() { return translateUi("需云端配置", "Cloud configuration required") } },
  ],
  "browser-native": [
    { get label() { return translateUi("连续语音播报", "Continuous speech") }, supported: true, get note() { return translateUi("分句播报", "Sentence playback") } },
    { get label() { return translateUi("主动语音打断", "Voice interruption") }, supported: true },
    { get label() { return translateUi("实时音量压低", "Realtime audio ducking") }, supported: false, get note() { return translateUi("软打断降级为暂停", "Soft interruption falls back to pause") } },
    { get label() { return translateUi("PCM 音频访问", "PCM audio access") }, supported: false },
    { get label() { return translateUi("无需 TTS API Key", "No TTS API key required") }, supported: true },
  ],
  "browser-kokoro": [
    { get label() { return translateUi("连续语音播报", "Continuous speech") }, supported: true, get note() { return translateUi("分块预合成", "Chunk pre-synthesis") } },
    { get label() { return translateUi("主动语音打断", "Voice interruption") }, supported: true },
    { get label() { return translateUi("实时音量压低", "Realtime audio ducking") }, supported: true },
    { get label() { return translateUi("PCM 音频访问", "PCM audio access") }, supported: true },
    { get label() { return translateUi("无需 TTS API Key", "No TTS API key required") }, supported: true },
  ],
};

export function VoiceTTSSettingsPanel() {
  const { workspaceId } = useAuth();
  return <VoiceTTSSettingsForm key={workspaceId} workspaceId={workspaceId ?? ""} />;
}

function VoiceTTSSettingsForm({ workspaceId }: { workspaceId: string }) {
  useUiLocale();
  const preference = useUserPreference<VoiceTTSSettings>(voiceTTSPreferencePath, workspaceId);
  const [draft, setDraft] = useState<VoiceTTSSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const settings = draft ?? preference.data?.value ?? defaultVoiceTTS;
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const preview = useRef<BrowserTTSPlayback | null>(null);
  const operation = useRef(0);
  const isBrowser = settings.engine !== "volcengine";
  const isKokoro = settings.engine === "browser-kokoro";
  useSettingsDirty("voice-tts", Boolean(draft));

  useEffect(() => {
    const synth = systemVoiceSupported() ? window.speechSynthesis : null;
    const refresh = () => setVoices(synth?.getVoices() ?? []);
    refresh();
    synth?.addEventListener("voiceschanged", refresh);
    return () => {
      synth?.removeEventListener("voiceschanged", refresh);
      operation.current++;
      preview.current?.close();
    };
  }, []);

  function change(patch: Partial<VoiceTTSSettings>) {
    operation.current++;
    preview.current?.close();
    preview.current = null;
    setBusy(false);
    setDraft({ ...settings, ...patch });
    setStatus("");
  }

  async function save() {
    if (!draft || saving || !preference.scope.enabled) return;
    setSaving(true);
    try {
      const result = await apiClient.put<Preference<VoiceTTSSettings>>(voiceTTSPreferencePath, draft, { headers: preference.scope.headers });
      preference.accept(result);
      setDraft(null);
      setStatus(translateUi("已保存，下次连接生效。", "Saved. Applies on the next connection."));
    } catch { setStatus(translateUi("保存失败，请重试。", "Save failed. Please retry.")); }
    finally { setSaving(false); }
  }

  async function prepare(play: boolean) {
    const id = ++operation.current;
    const current = () => operation.current === id;
    const finish = (message: string) => {
      if (!current()) return;
      setStatus(message);
      setBusy(false);
      preview.current?.close();
      preview.current = null;
    };
    setBusy(true);
    setStatus(isKokoro ? translateUi("正在准备模型…", "Preparing model…") : translateUi("正在等待系统语音…", "Waiting for system speech…"));
    try {
      if (play) {
        const player = new BrowserTTSPlayback(settings, ({ phase }) => {
          if (phase === "started" && current()) setStatus(translateUi("正在试听…", "Playing sample…"));
          if (phase === "ended") finish(translateUi("试听完成。", "Sample playback complete."));
          if (phase === "failed") finish(translateUi("无法播放，请检查设备音色或选择其他引擎。", "Unable to play audio. Check device voices or choose another engine."));
        });
        preview.current = player;
        if (isKokoro) await player.resume();
      }
      if (isKokoro) {
        const { backend } = await warmKokoro(settings, ({ backend, progress }) => {
          if (current()) setStatus(`正在准备 ${backend === "webgpu" ? "WebGPU" : "WebAssembly"} 模型${progress === undefined ? "…" : `：${progress}%`}`);
        });
        if (!play) finish(`模型已预热（${backend === "webgpu" ? "WebGPU" : "WebAssembly"}）。`);
      }
      if (play && current()) preview.current?.accept({ action: "speak", generation_id: 0, turn_id: "preview", sentence_seq: 1, text: sample });
    } catch (error) {
      finish(error instanceof Error ? error.message : translateUi("本地语音准备失败。", "Failed to prepare local speech."));
    }
  }

  return <SettingsSection title={translateUi("语音合成", "Text-to-speech")} description={translateUi("仅用于全双工语音。偏好随当前账号和工作区保存，下次连接生效。", "Used for full-duplex voice only. Preferences are saved for this account and workspace and apply on the next connection.")}>
    {!preference.data ? <div role="status">{preference.isError
      ? <><span>{translateUi("无法读取语音设置。", "Unable to load voice settings.")}</span> <Button type="button" variant="outline" onClick={() => void preference.refetch()}>{translateUi("重试", "Retry")}</Button></>
      : preference.scope.enabled ? translateUi("正在读取语音设置…", "Loading voice settings…") : translateUi("登录后可管理语音设置。", "Sign in to manage voice settings.")}</div> : <>
    <fieldset disabled={saving} className="space-y-3">
    <SettingRow title={translateUi("语音引擎", "Speech engine")} description={description[settings.engine]}>
      <Select
        disabled={saving}
        value={settings.engine}
        onValueChange={(value) => change({ engine: value as VoiceTTSSettings["engine"] })}
      >
        <SelectTrigger aria-label={translateUi("语音引擎", "Speech engine")} className="min-w-36">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="volcengine">{translateUi("火山引擎", "Volcengine")}</SelectItem>
          <SelectItem value="browser-native">{translateUi("系统语音", "System speech")}</SelectItem>
          <SelectItem value="browser-kokoro">{translateUi("本地 AI 语音", "Local AI speech")}</SelectItem>
        </SelectContent>
      </Select>
    </SettingRow>
    {workspaceId ? (
      <div className="flex flex-wrap items-center gap-2">
        <Button asChild size="sm" variant="outline">
          <Link to={`/w/${workspaceId}/settings/models?tab=connections&role=tts`}>
            {translateUi("配置语音合成模型", "Configure speech synthesis models")}
          </Link>
        </Button>
      </div>
    ) : null}
    {isBrowser && <>
      <SettingRow title={translateUi("音色", "Voice")} description={!isKokoro && !voices.some((voice) => voice.lang.startsWith("zh")) ? translateUi("浏览器尚未报告中文音色；如不能正常播报，可先安装系统中文语音包。", "The browser has not reported any Chinese voices. Install a system Chinese voice pack if playback is unavailable.") : undefined}>
        {isKokoro ? (
          <Select
            disabled={saving}
            value={settings.kokoroVoice}
            onValueChange={(value) => change({ kokoroVoice: value as VoiceTTSSettings["kokoroVoice"] })}
          >
            <SelectTrigger aria-label={translateUi("音色", "Voice")} className="min-w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="zf_001">{translateUi("中文女声 1（默认）", "Chinese female 1 (default)")}</SelectItem>
              <SelectItem value="zf_002">{translateUi("中文女声 2", "Chinese female 2")}</SelectItem>
              <SelectItem value="zf_003">{translateUi("中文女声 3", "Chinese female 3")}</SelectItem>
              <SelectItem value="zm_009">{translateUi("中文男声 1", "Chinese male 1")}</SelectItem>
              <SelectItem value="zm_010">{translateUi("中文男声 2", "Chinese male 2")}</SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <Select
            disabled={saving}
            value={settings.systemVoice || "__auto__"}
            onValueChange={(value) => change({ systemVoice: value === "__auto__" ? "" : value })}
          >
            <SelectTrigger aria-label={translateUi("音色", "Voice")} className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__auto__">{translateUi("自动选择（本地优先）", "Auto (local preferred)")}</SelectItem>
              {voices.map((voice) => (
                <SelectItem key={voice.voiceURI} value={voice.voiceURI}>
                  {voice.name}{voice.localService ? translateUi("（本地）", "(Local)") : translateUi("（在线）", "(Online)")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </SettingRow>
      <SettingRow title={translateUi("语速", "Speech rate")} description={`${settings.rate.toFixed(2)}×`}>
        <div className="flex w-44 max-w-full flex-col gap-1.5 pt-1">
          <Slider aria-label={translateUi("语速", "Speech rate")} min={0.75} max={1.4} step={0.05} value={[settings.rate]}
            onValueChange={([next]) => { if (next !== undefined) change({ rate: next }); }} />
          <div className="flex justify-between text-[11px] text-muted-foreground">
            <span>{translateUi("慢", "Slow")}</span><span>{translateUi("正常", "Normal")}</span><span>{translateUi("快", "Fast")}</span>
          </div>
        </div>
      </SettingRow>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" disabled={busy || (!isKokoro && !systemVoiceSupported())} onClick={() => void prepare(true)}>{translateUi("试听", "Play sample")}</Button>
        {isKokoro && <Button type="button" variant="outline" disabled={busy} onClick={() => void prepare(false)}>{translateUi("下载并预热", "Download and prepare")}</Button>}
        {busy && <Button type="button" variant="ghost" onClick={() => {
          operation.current++;
          preview.current?.close();
          preview.current = null;
          setBusy(false);
          setStatus(translateUi("已停止试听或等待；已开始的模型下载可在后台继续缓存。", "Playback or waiting stopped. Model downloads already started may continue caching in the background."));
        }}>{translateUi("停止", "Stop")}</Button>}
      </div>
    </>}
    <div className="rounded-lg border bg-muted/20 p-3">
      <p className="mb-2 text-xs font-medium text-muted-foreground">{translateUi("当前引擎能力", "Engine capabilities")}</p>
      <ul className="grid grid-cols-1 gap-1.5 text-xs sm:grid-cols-2">
        {capabilitiesByEngine[settings.engine].map((item) => (
          <li key={item.label} className="flex items-center gap-1.5">
            {item.supported
              ? <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              : <Minus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
            <span className={item.supported ? "text-foreground" : "text-muted-foreground"}>
              {item.label}{item.note ? `（${item.note}）` : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
    <Button type="button" disabled={!draft || saving || busy} onClick={() => void save()}>{saving ? translateUi("正在保存…", "Saving…") : translateUi("保存语音设置", "Save voice settings")}</Button>
    </fieldset>
    </>}
    {status && <p className="text-xs text-muted-foreground" role="status">{status}</p>}
  </SettingsSection>;
}
