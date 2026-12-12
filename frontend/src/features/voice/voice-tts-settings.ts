import { apiClient } from "@/api/client";
import { preferenceScope, type Preference } from "@/lib/user-preferences";

export type VoiceTTSEngine = "volcengine" | "browser-native" | "browser-kokoro";

export type KokoroVoiceId = "zf_001" | "zf_002" | "zf_003" | "zm_009" | "zm_010";

export interface VoiceTTSSettings {
  engine: VoiceTTSEngine;
  systemVoice: string;
  kokoroVoice: KokoroVoiceId;
  rate: number;
}

export const defaultVoiceTTS: VoiceTTSSettings = {
  engine: "browser-native", systemVoice: "", kokoroVoice: "zf_001", rate: 1,
};

export const voiceTTSPreferencePath = "/voice/tts-preferences";

export async function loadVoiceTTS(workspaceId: string, signal?: AbortSignal): Promise<VoiceTTSSettings> {
  const scope = preferenceScope(workspaceId);
  if (!scope.enabled) return defaultVoiceTTS;
  const preference = await apiClient.get<Preference<VoiceTTSSettings>>(voiceTTSPreferencePath, { headers: scope.headers, signal });
  return preference.value;
}

export function systemVoiceSupported() {
  return typeof window !== "undefined" && Boolean(window.speechSynthesis) && typeof SpeechSynthesisUtterance === "function";
}

export const BROWSER_TTS_MESSAGE = "learngraph-browser-tts";
export const BROWSER_TTS_RECEIPT = "learngraph-browser-tts-receipt";
