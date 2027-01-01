import type { RefObject, SetStateAction } from "react";
import { cleanupDictation } from "@/api";
import { tx as translateUi } from "@/lib/i18n";
import { toast } from "@/lib/notifications";
import {
  DICTATION_CLEANUP_CONTEXT_CHARS,
  DICTATION_CLEANUP_MAX_CHUNK_CHARS,
  DICTATION_CLEANUP_MAX_FAILURES,
  dictationCleanupActive,
  type DictationCleanupSession,
} from "./chat-dictation";

/** Operates on one captured composer scope, never a newer microphone session. */
export function createDictationCleanup(
  sessionRef: RefObject<DictationCleanupSession | null>,
  setComposerText: (update: SetStateAction<string>) => void,
  setPhase: (phase: "polishing" | null) => void,
) {
  function apply(session: DictationCleanupSession) {
    if (sessionRef.current !== session) return;
    const transcript = (session.cleaned + session.active + session.pending + session.interim).trim();
    const next = [session.prefix, transcript].filter(Boolean).join(session.prefix ? " " : "");
    setComposerText(text => {
      if (session.recognitionEnded && text !== session.lastRendered) return text;
      session.lastRendered = next;
      return next;
    });
  }

  function keepPending(session: DictationCleanupSession) {
    if (!session.pending) return;
    session.cleaned += session.pending;
    session.pending = "";
    apply(session);
  }

  async function flush(session: DictationCleanupSession): Promise<void> {
    if (session.inFlight) return;
    if (!dictationCleanupActive(session) || !session.pending.trim()) {
      keepPending(session);
      if (sessionRef.current === session) setPhase(null);
      return;
    }
    const chunk = session.pending.slice(0, DICTATION_CLEANUP_MAX_CHUNK_CHARS);
    session.pending = session.pending.slice(chunk.length);
    session.active = chunk;
    session.inFlight = true;
    const context = ((session.prefix ? `${session.prefix} ` : "") + session.cleaned).slice(-DICTATION_CLEANUP_CONTEXT_CHARS);
    try {
      const result = await cleanupDictation({
        text: chunk, context, provider_id: session.providerId, model_id: session.modelId,
      });
      session.failures = 0;
      // An empty result is valid. Skip discards the late result, not the raw speech.
      session.cleaned += session.degraded ? chunk : result.text;
    } catch {
      session.cleaned += chunk;
      session.failures += 1;
      if (session.failures >= DICTATION_CLEANUP_MAX_FAILURES && !session.degraded) {
        session.degraded = true;
        toast.message(translateUi("语音智能整理暂不可用", "Dictation cleanup is unavailable"), {
          description: translateUi("本次听写将保留原始转写。", "The original transcription will be kept."),
        });
      }
    } finally {
      session.active = "";
      session.inFlight = false;
    }
    apply(session);
    if (session.pending) void flush(session);
    else if (sessionRef.current === session) setPhase(null);
  }

  function includeInterim(session: DictationCleanupSession) {
    session.pending += session.interim;
    session.interim = "";
  }

  function finish(session: DictationCleanupSession) {
    if (sessionRef.current !== session) return;
    session.recognitionEnded = true;
    includeInterim(session);
    if (dictationCleanupActive(session) && session.pending.trim()) {
      setPhase("polishing");
      void flush(session);
    } else {
      keepPending(session);
      setPhase(null);
    }
  }

  function skip() {
    setPhase(null);
    const session = sessionRef.current;
    if (!session) return;
    session.degraded = true;
    includeInterim(session);
    if (!session.inFlight) keepPending(session);
  }

  return { apply, finish, skip };
}
