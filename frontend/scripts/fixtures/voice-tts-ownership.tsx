import { useEffect, useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Play, Square } from "lucide-react";
import { authStore } from "@/api/auth-store";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { VoiceTTSSettingsPanel } from "@/features/settings/voice-tts-settings-panel";
import { BrowserTTSPlayback } from "@/features/voice/voice-browser-tts";
import { defaultVoiceTTS } from "@/features/voice/voice-tts-settings";
import { Button } from "@/components/ui/button";
import { applyLocale } from "@/lib/i18n";
import "@/index.css";
import "@/features/settings/settings-center.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.has("dark"));
applyLocale(params.has("en") ? "en-US" : "zh-CN");
const settings = { ...defaultVoiceTTS, engine: "browser-native" as const, systemVoice: "authored-local-voice" };
authStore.getSession = () => ({ userId: "speech-preview", workspaceId: "speech-preview", accessToken: "isolated-fixture-token" });
const disabledAction = async () => { throw new Error("This isolated fixture has no account actions"); };
const auth: AuthContextValue = {
  authenticated: true, username: "speech-preview", avatarUrl: null, updateProfile: () => {}, workspaceId: "speech-preview", userId: "speech-preview",
  isSystemAdmin: false, effectivePermissions: [], workspaceName: "Isolated fixture", mustChangePassword: false,
  setWorkspaceId: disabledAction, login: disabledAction, demoLogin: disabledAction, register: disabledAction, changePassword: disabledAction, deleteAccount: disabledAction, logout: disabledAction,
};

class FixtureUtterance {
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}
let active: FixtureUtterance | null = null;
let queue: FixtureUtterance[] = [];
let canceled = 0;
let ownerPhase = "idle";
const change = () => window.dispatchEvent(new Event("tts-ownership-fixture"));
const synth = Object.assign(new EventTarget(), {
  speaking: false, pending: false, paused: false,
  getVoices: () => [{ voiceURI: settings.systemVoice, name: "Authored local fixture", lang: "zh-CN", localService: true, default: true }],
  speak(utterance: FixtureUtterance) {
    if (active) { queue.push(utterance); this.pending = true; }
    else { active = utterance; this.speaking = true; utterance.onstart?.(); }
    change();
  },
  cancel() {
    canceled++;
    const canceledUtterances = [active, ...queue];
    active = null; queue = [];
    this.speaking = this.pending = this.paused = false;
    canceledUtterances.forEach(utterance => utterance?.onerror?.());
    change();
  },
  pause() { this.paused = true; change(); },
  resume() { this.paused = false; change(); },
});
Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synth });
Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, value: FixtureUtterance });
const subscribe = (notify: () => void) => { window.addEventListener("tts-ownership-fixture", notify); return () => window.removeEventListener("tts-ownership-fixture", notify); };
const getSnapshot = () => JSON.stringify({ activeText: active?.text ?? "none", pending: queue.length, canceled, ownerPhase });

export function Preview() {
  const state = JSON.parse(useSyncExternalStore(subscribe, getSnapshot));
  const owner = useRef<BrowserTTSPlayback | null>(null);
  const generation = useRef(0);
  useEffect(() => () => owner.current?.close(), []);
  return <main className="mx-auto max-w-2xl space-y-6 p-4 text-foreground">
    <header className="border-b pb-3 text-xs text-muted-foreground">LearnGraph / Actual TTS settings component / Authored speech queue, no real sound or preference writes</header>
    <section aria-label="Authored existing playback" className="space-y-3 border-b pb-4">
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={ownerPhase === "started"} onClick={() => {
          owner.current?.close();
          owner.current = new BrowserTTSPlayback(settings, ({ phase }) => { ownerPhase = phase; change(); });
          owner.current.accept({ action: "speak", generation_id: ++generation.current, turn_id: "existing", sentence_seq: 1, text: "An existing authored voice reply." });
        }}><Play />Start existing playback</Button>
        <Button type="button" variant="outline" disabled={ownerPhase !== "started"} onClick={() => {
          const utterance = active;
          active = null; synth.speaking = false;
          utterance?.onend?.(); change();
        }}><Square />Finish existing playback</Button>
      </div>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <dt>Existing playback</dt><dd data-tts-owner-phase>{state.ownerPhase}</dd>
        <dt>Active text</dt><dd className="break-words" data-tts-active>{state.activeText}</dd>
        <dt>Queued utterances</dt><dd data-tts-pending>{state.pending}</dd>
        <dt>Global cancels</dt><dd data-tts-canceled>{state.canceled}</dd>
      </dl>
    </section>
    <VoiceTTSSettingsPanel />
  </main>;
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
const root = createRoot(document.getElementById("root")!);
root.render(<QueryClientProvider client={client}><AuthContext.Provider value={auth}><Preview /></AuthContext.Provider></QueryClientProvider>);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
