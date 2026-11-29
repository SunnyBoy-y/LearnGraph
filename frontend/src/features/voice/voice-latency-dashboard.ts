import { VOICE_LATENCY_HISTORY_LIMIT, type VoiceLatencyStage, type VoiceLatencyState, type VoiceLatencyTurn } from "./voice-latency";

const stages = [
  { id: "asr", label: "ASR 收尾", from: "userDone", to: "asrFinal", color: "var(--chart-2)" },
  { id: "llm", label: "LLM 首 Token", from: "llmStart", to: "llmFirst", color: "var(--chart-3)" },
  { id: "playback", label: "排队 → 播放开始信号", from: "sentenceQueued", to: "botSpeaking", color: "var(--chart-4)" },
] as const;

function interval(turn: VoiceLatencyTurn, from: VoiceLatencyStage, to: VoiceLatencyStage) {
  const start = turn.marks[from];
  const end = turn.marks[to];
  if (start === undefined || end === undefined || !Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end, ms: Math.round(end - start) };
}

function measure(turn: VoiceLatencyTurn) {
  const total = interval(turn, "userDone", "botSpeaking");
  const fallback = !total && turn.kind === "voice" ? interval(turn, "asrFinal", "botSpeaking") : null;
  const stagesForTurn = stages.flatMap((stage) => {
    if (stage.id === "asr" && turn.kind === "text") return [];
    const timing = interval(turn, stage.from, stage.to);
    return timing ? [{ ...stage, ...timing }] : [];
  });
  return { turn, total, fallback, stages: stagesForTurn };
}

export function voiceLatencyDashboard(latency: VoiceLatencyState) {
  const turns = latency.current ? [...latency.history, latency.current] : latency.history;
  const measurements = turns.map(measure);
  const latest = measurements.at(-1);
  const focus = measurements.findLast(({ total, fallback, stages }) => total || fallback || stages.length > 0);
  const trend = measurements.flatMap(({ turn, total }) =>
    turn.kind === "voice" && total ? [{ id: turn.id, ms: total.ms }] : [],
  ).slice(-VOICE_LATENCY_HISTORY_LIMIT);
  return { focus, latestTurn: latest?.turn ?? null, trend };
}
