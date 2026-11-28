import { useEffect, useRef, useState } from "react";
import { Check, Minus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiClient } from "@/api/client";
import { useAuth } from "@/features/auth/auth-context-value";
import { useSettingsDirty } from "@/lib/settings-dirty";
import { useUserPreference, type Preference } from "@/lib/user-preferences";
import { BrowserTTSPlayback, warmKokoro } from "@/features/voice/voice-browser-tts";
import { defaultVoiceTTS, systemVoiceSupported, voiceTTSPreferencePath, type VoiceTTSEngine, type VoiceTTSSettings } from "@/features/voice/voice-tts-settings";
import { SettingRow, SettingsSection } from "./settings-primitives";

const sample = "你好，我是 LearnGraph 的语音助手。今天想学习什么？";
const selectClass = "min-w-0 max-w-full rounded-md border bg-background px-2 py-1.5 text-sm";
const description: Record<VoiceTTSEngine, string> = {
  volcengine: "默认的云端高质量流式播报，沿用工作区的火山引擎配置。",
  "browser-native": "无需配置、无需下载模型，也无需 TTS API Key。音色与离线能力取决于当前设备。",
  "browser-kokoro": "Kokoro 中文模型 · WebGPU 优先，WebAssembly 备用。首次需从 Hugging Face 下载约 339 MB 模型权重并由浏览器缓存。",
};

const capabilitiesByEngine: Record<VoiceTTSEngine, Array<{ label: string; supported: boolean; note?: string }>> = {
  volcengine: [
    { label: "连续语音播报", supported: true },
    { label: "主动语音打断", supported: true },
    { label: "实时音量压低", supported: true },
    { label: "PCM 音频访问", supported: true },
    { label: "无需 TTS API Key", supported: false, note: "需云端配置" },
  ],
  "browser-native": [
    { label: "连续语音播报", supported: true, note: "分句播报" },
    { label: "主动语音打断", supported: true },
    { label: "实时音量压低", supported: false, note: "软打断降级为暂停" },
    { label: "PCM 音频访问", supported: false },
    { label: "无需 TTS API Key", supported: true },
  ],
  "browser-kokoro": [
    { label: "连续语音播报", supported: true, note: "分块预合成" },
    { label: "主动语音打断", supported: true },
    { label: "实时音量压低", supported: true },
    { label: "PCM 音频访问", supported: true },
    { label: "无需 TTS API Key", supported: true },
  ],
};

export function VoiceTTSSettingsPanel() {
  const { workspaceId } = useAuth();
  return <VoiceTTSSettingsForm key={workspaceId} workspaceId={workspaceId ?? ""} />;
}

function VoiceTTSSettingsForm({ workspaceId }: { workspaceId: string }) {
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
      setStatus("已保存，下次连接生效。");
    } catch { setStatus("保存失败，请重试。"); }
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
    setStatus(isKokoro ? "正在准备模型…" : "正在等待系统语音…");
    try {
      if (play) {
        const player = new BrowserTTSPlayback(settings, ({ phase }) => {
          if (phase === "started" && current()) setStatus("正在试听…");
          if (phase === "ended") finish("试听完成。");
          if (phase === "failed") finish("无法播放，请检查设备音色或选择其他引擎。");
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
      finish(error instanceof Error ? error.message : "本地语音准备失败。");
    }
  }

  return <SettingsSection title="语音合成" description="仅用于全双工语音。偏好随当前账号和工作区保存，下次连接生效。">
    {!preference.data ? <div role="status">{preference.isError
      ? <><span>无法读取语音设置。</span> <Button type="button" variant="outline" onClick={() => void preference.refetch()}>重试</Button></>
      : preference.scope.enabled ? "正在读取语音设置…" : "登录后可管理语音设置。"}</div> : <>
    <fieldset disabled={saving} className="space-y-3">
    <SettingRow title="语音引擎" description={description[settings.engine]}>
      <select aria-label="语音引擎" className={selectClass} value={settings.engine}
        onChange={(event) => change({ engine: event.target.value as VoiceTTSSettings["engine"] })}>
        <option value="volcengine">火山引擎</option>
        <option value="browser-native">系统语音</option>
        <option value="browser-kokoro">本地 AI 语音</option>
      </select>
    </SettingRow>
    {isBrowser && <>
      <SettingRow title="音色" description={!isKokoro && !voices.some((voice) => voice.lang.startsWith("zh")) ? "浏览器尚未报告中文音色；如不能正常播报，可先安装系统中文语音包。" : undefined}>
        {isKokoro ? <select aria-label="音色" className={selectClass} value={settings.kokoroVoice}
          onChange={(event) => change({ kokoroVoice: event.target.value as VoiceTTSSettings["kokoroVoice"] })}>
          <option value="zf_001">中文女声 1（默认）</option>
          <option value="zf_002">中文女声 2</option>
          <option value="zf_003">中文女声 3</option>
          <option value="zm_009">中文男声 1</option>
          <option value="zm_010">中文男声 2</option>
        </select> : <select aria-label="音色" className={`${selectClass} w-40`} value={settings.systemVoice}
          onChange={(event) => change({ systemVoice: event.target.value })}>
          <option value="">自动选择（本地优先）</option>
          {voices.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name}{voice.localService ? "（本地）" : "（在线）"}</option>)}
        </select>}
      </SettingRow>
      <SettingRow title="语速" description={`${settings.rate.toFixed(2)}×`}>
        <div className="flex w-44 max-w-full flex-col gap-1">
          <input aria-label="语速" type="range" min="0.75" max="1.4" step="0.05" value={settings.rate}
            onChange={(event) => change({ rate: Number(event.target.value) })} />
          <div className="flex justify-between text-[11px] text-muted-foreground">
            <span>慢</span><span>正常</span><span>快</span>
          </div>
        </div>
      </SettingRow>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" disabled={busy || (!isKokoro && !systemVoiceSupported())} onClick={() => void prepare(true)}>试听</Button>
        {isKokoro && <Button type="button" variant="outline" disabled={busy} onClick={() => void prepare(false)}>下载并预热</Button>}
        {busy && <Button type="button" variant="ghost" onClick={() => {
          operation.current++;
          preview.current?.close();
          preview.current = null;
          setBusy(false);
          setStatus("已停止试听或等待；已开始的模型下载可在后台继续缓存。");
        }}>停止</Button>}
      </div>
    </>}
    <div className="rounded-lg border bg-muted/20 p-3">
      <p className="mb-2 text-xs font-medium text-muted-foreground">当前引擎能力</p>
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
    <Button type="button" disabled={!draft || saving || busy} onClick={() => void save()}>{saving ? "正在保存…" : "保存语音设置"}</Button>
    </fieldset>
    </>}
    {status && <p className="text-xs text-muted-foreground" role="status">{status}</p>}
  </SettingsSection>;
}
