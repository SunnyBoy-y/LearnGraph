import type {
  VoiceModelPin,
  VoiceSessionState,
  VoiceTransportState,
} from "./voice-session-controller";
import { tx } from "@/lib/i18n";

/**
 * The one human-readable sentence describing what a live call is doing.
 *
 * Kept out of `voice-orb.tsx` so that file stays component-only (fast refresh)
 * and so the same wording is used everywhere the call state is shown — the
 * composer button and the status line above it must never disagree.
 */
export function voiceStatusText(
  transport: VoiceTransportState,
  state: VoiceSessionState,
  error?: string | null,
  compact = false,
): string {
  if (compact) {
    if (transport === "connecting") return tx("连接中…", "Connecting…");
    if (transport === "reconnecting") return tx("正在重连…", "Reconnecting…");
    if (transport === "error") return error || tx("语音连接失败", "Voice connection failed");
    if (state === "speaking") return tx("回答中", "Speaking");
    if (state === "thinking") return tx("思考中", "Thinking");
    if (state === "listening") return tx("聆听中", "Listening");
    return transport === "connected" ? tx("已连接", "Connected") : tx("未连接", "Disconnected");
  }
  if (transport === "connecting") return "正在接通语音导师…";
  if (transport === "reconnecting") return "语音连接中断，正在重连…";
  if (transport === "error") return error || "语音连接失败";
  if (state === "speaking") return "导师正在回答，你随时可以插话";
  if (state === "thinking") return "导师正在思考，你随时可以插话";
  if (state === "listening") return "正在聆听，请直接说话";
  if (transport === "connected") return "语音导师已连接，请直接说话";
  return "语音导师未连接";
}

/**
 * The model-pin clause of the voice status line, or "" when no switch is in play.
 *
 * A pin only exists between "the user asked for a different model" and "the
 * running pipeline confirmed it", and the two states must never be worded as
 * each other. A request whose target cannot be named is described as a request
 * rather than with a placeholder model name: a literal 「新模型」 reads to the
 * user as a model that is actually called that (it was rendered on every call
 * creation while a context snapshot was mistaken for a switch).
 */
export function voiceModelPinText(pin: VoiceModelPin | null): string {
  if (!pin) return "";
  if (pin.repointed) {
    const live = pin.effectiveModelId ?? pin.requestedModelId;
    return live ? ` · 已切换到「${live}」，下一轮生效` : " · 已切换模型，下一轮生效";
  }
  const pending = pin.requestedModelId
    ? `，「${pin.requestedModelId}」将在下次接通后生效`
    : "，将在下次接通后生效";
  return ` · 本次通话仍在使用「${pin.effectiveModelId ?? "当前模型"}」${pending}`;
}
