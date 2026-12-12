import { BROWSER_SPEECH_MAX_LENGTH } from "@/features/voice/voice-browser-tts";
import { isEnglishReadingSelection } from "./english-reading";

export function isLocalEnglishVoice(voice: SpeechSynthesisVoice) {
  return voice.localService === true && /^en(?:-|$)/i.test(voice.lang);
}

export function readerPronunciationText(text: string) {
  const value = text.trim();
  // Do not interpret saved selections as SSML or silently strip source text.
  if (!value || value.length > BROWSER_SPEECH_MAX_LENGTH || /[<>&\p{Cc}\p{Cf}]/u.test(value.replace(/[\t\r\n]/g, "")) || !isEnglishReadingSelection(value)) return;
  return value;
}
