import { initialVoiceEnvironment, resolveVoiceEnvironment } from "./voice-client-environment";
import { setAudioPlaybackActive } from "@/lib/audio-playback-activity";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { apiClient, ApiError } from "@/api/client";
import { getLocale, useI18n } from "@/lib/i18n";
import { createUuid } from "@/lib/uuid";
import { loadIceServers } from "./voice-ice";
import { authStore } from "@/api/auth-store";
import { VoiceSocketError, VoiceSocketTransport } from "./voice-wss";
import { voiceSceneExplanation } from "./voice-scene-explanation";
import {
  cancelVoiceTask as requestVoiceTaskCancel,
  approveVoiceTask as requestVoiceTaskApproval,
  deliverVoiceResult as requestVoiceResultDelivery,
  getVoiceCapabilities,
  reviseVoiceTask as requestVoiceTaskRevision,
  getVoiceSession as requestVoiceSession,
  getVoiceTask as requestVoiceTask,
  startVoiceTask as requestVoiceTaskStart,
  acknowledgeVoiceScene,
  setVoiceTaskDelivery,
  controlVoiceTaskExecution,
  type VoiceCapabilityWire,
} from "@/api/voice";
import { clearVoiceSessionResumable, markVoiceSessionResumable, setVoiceSessionActive } from "./voice-session-markers";
import {
  degradedNotice,
  deriveDegradedStages,
  deriveModelPin,
  emptyTranscriptState,
  requiresTextFallback,
  orderedEntries,
  reduceVoiceEvent,
  seedFromServerTurns,
  userEntryId,
  type TranscriptEntry,
  type TranscriptState,
  type VoiceEventLike,
} from "./voice-transcript";
import {
  emptyVoiceTaskState,
  mergeVoiceTaskPatches,
  mergeVoiceTaskSnapshots,
  mergeVoiceTaskResults,
  mergeVoiceScenePresentation,
  reduceVoiceTaskEvent,
  voiceTaskIsActive,
  type VoiceTask,
  type VoiceTaskActivity,
  type VoiceTaskPatch,
  type VoiceTaskState,
} from "./voice-tasks";
import {
  applyBotOutput,
  captionText,
  type VoiceBotOutputPart,
} from "./voice-bot-output";
import { markVoiceLatency, resetVoiceLatency } from "./voice-latency-store";
import { VoicePlaybackTranscript } from "./voice-playback";
import { VoiceUserTranscript } from "./voice-user-transcript";
import { createVoiceNoiseInput, type VoiceNoiseInput } from "./rnnoise/input";
import { resetVoiceNoiseStatus, setVoiceNoiseStatus } from "./voice-noise-store";
import { fastBargeInEnabled, VoiceBargeIn } from './voice-barge-in';
import { BrowserTTSPlayback, warmKokoro, type BrowserSpeechReceipt } from "./voice-browser-tts";
import { BROWSER_TTS_MESSAGE, BROWSER_TTS_RECEIPT, loadVoiceTTS, systemVoiceSupported, type VoiceTTSEngine, type VoiceTTSSettings } from "./voice-tts-settings";

let browserTTS: BrowserTTSPlayback | null = null;

export type VoiceTransportState = "idle" | "connecting" | "connected" | "reconnecting" | "error";
export type VoiceSessionState = "closed" | "ready" | "listening" | "thinking" | "speaking" | "error";
export type ThinkingLimit = "off" | "low" | "medium" | "high" | "xhigh" | "max";
export type VoiceTranscriptRole = TranscriptEntry["role"];
export type VoiceAudioSource = "idle" | "user" | "assistant";
export type VoiceTranscript = TranscriptEntry;
export type VoiceTaskEvent = VoiceTaskPatch;

/**
 * 字幕段落类型与它的状态机都在 `./voice-bot-output`：数据源是**官方**的
 * `bot-output`（协议 2.x 句级路径），前端不再自己排期、也不算任何时钟。
 */
export type { VoiceBotOutputPart, VoiceCaptionMode } from "./voice-bot-output";

export interface VoiceRenderUpdate extends Omit<Partial<TranscriptEntry>, "role"> {
  id: string;
  role: "user" | "assistant";
  text: string;
  final: boolean;
  createdAt: string;
  /**
   * Row ids this update retires from the conversation.
   *
   * A user turn is rendered as one bubble per ASR segment while it is still
   * open (the pauses are visible) and collapses into the single authoritative
   * bubble the server persisted for that turn. Nothing in the canvas can retire
   * a row on its own, so the collapse has to be stated explicitly here.
   */
  removes?: string[];
  /**
   * Turn whose ephemeral per-segment user rows must go.
   *
   * `removes` is a snapshot of the rows this client happens to remember, which
   * makes the collapse depend on the *next* turn boundary arriving at all: a
   * `user.final` re-delivered after a flush (the RTVI push channel and the HTTP
   * event catch-up both feed the same handler) allocates a fresh row key nobody
   * has on their retire list, and that row then sat next to the authoritative one
   * for as long as the turn stayed open. Stating the *turn* instead lets the
   * canvas resolve ownership itself -- every per-segment row of that turn is
   * retired, whenever it was created and in whatever order the events arrived.
   */
  retireTurnSegments?: string;
  /**
   * 该上屏的段落（已点亮的 + 已经开始播放的当前句），顺序与官方通道宣布的一致。
   *
   * 每一段带自己的"已读游标"：`new`/`in-progress` 的段整段未读（灰），`completed` 的段
   * 整段已读。未读部分只活在这份内存里——刷新或被打断后就撤下，账本与转录永远只认真的
   * 播过的句子。这里已经裁过一刀（见 `revealedParts`）：预读句在真实播放 marker 到达前
   * 不会出现在画布上。
   */
  captionParts?: VoiceBotOutputPart[];
  /** Marks an ephemeral per-segment user row (see `removes`). */
  voiceSegment?: boolean;
}
/**
 * What the call is actually using, versus what the user asked for.
 *
 * A model switch is pinned as "next turn takes effect", so between the request
 * and the next turn (or the next connection) the two genuinely differ. Keeping
 * both lets the UI state which one is in force instead of showing the requested
 * model as if it were live.
 */
export interface VoiceModelPin {
  requestedModelId: string | null;
  /** The model this call is using right now. */
  effectiveModelId: string | null;
  /** True once the running pipeline confirmed it re-pointed its LLM service. */
  repointed: boolean;
  /** "repointed": next turn uses it. "next_connection": only a reconnect does. */
  certainty: "repointed" | "next_connection";
  epoch: number;
  at: string;
}

export interface VoiceEventEnvelope { event_id: string; session_id: string; session_epoch: number; turn_id?: string | null; event_seq: number; request_id?: string | null; phase: string; causality?: Record<string, unknown>; timestamp?: string | null; audio_cursor_ms?: number | null; type?: string; payload: Record<string, unknown> }
/** 与 Pipecat `SmallWebRTCPatchRequest.candidates[].IceCandidate` 一一对应（snake_case）。 */
export interface VoiceIceCandidate { candidate: string; sdp_mid: string; sdp_mline_index: number }
/**
 * Real-time delivery health for the playback ledger.
 *
 * This deliberately counts only `assistant.sentence.queued/ended`. LLM draft
 * deltas are not part of the caption path: the canvas remains authorized by
 * playback ledger events only.
 */
export interface VoiceRealtimeDeliveryStats {
  received: number;
  accepted: number;
  replayed: number;
  duplicates: number;
  dropped: number;
  queued: number;
  ended: number;
  lastSeenType: string | null;
  lastSeenAt: string | null;
  lastAcceptedType: string | null;
  lastAcceptedAt: string | null;
  lastDropReason: string | null;
  lastDropAt: string | null;
}
export interface VoiceSessionSnapshot {
  /** Display-only lifecycle flag for the latency dashboard. */
  latencyCallEnded?: boolean;
  lowLatencyMode?: boolean;
  lowLatencySaving?: boolean;
  conversationPolicy?: { quiet: boolean; background_muted: boolean; wait_for_scene: boolean; mode: string };
  workspaceId: string; sessionId: string; transport: VoiceTransportState; state: VoiceSessionState;
  foregroundActivity: "idle" | "thinking" | "delegating";
  activityTurnId: string | null;
  thinkingLimit: ThinkingLimit; transcript: VoiceTranscript[]; tasks: VoiceTask[]; error: string | null;
  modelId: string | null; providerId: string | null;
  sessionIdRemote: string | null;
  signalingUrl: string | null;
  /** Local-only mute: the mic track is disabled without telling the pipeline. */
  muted: boolean;
  /**
   * Live caption state fed by the pipeline's RTVI channel: the in-flight user
   * hypothesis plus the assistant text as it is generated. Both are cleared when
   * their turn finalizes into `transcript`.
   */
  interimUserText: string;
  streamingAssistantText: string;
  audioLevel: number;
  audioSource: VoiceAudioSource;
  lastEventSeq: number;
  sessionEpoch: number;
  /** Live `assistant.sentence.*` delivery counters for the voice debug panel. */
  realtimeDelivery: VoiceRealtimeDeliveryStats;
  /** The model this call is actually using (differs from modelId while a switch is pending). */
  effectiveModelId: string | null;
  /** Null until the user changes the model during a live call. */
  modelPin: VoiceModelPin | null;
  /**
   * Pipeline stages that exhausted their retry budget. Non-empty means the call
   * is running in a reduced mode; `asr` in particular means the user can no
   * longer be understood by speaking and text input must be allowed.
   */
  degradedStages: string[];
  /** Human-readable explanation for the degraded banner. */
  degradedNotice: string | null;
  /**
   * 最近一条**需要用户知道代价**的 pipeline 提示（durable `processor.notice`）。
   *
   * 它不是降级：通话照常、不强制文字输入、麦克风不静音。目前唯一来源是"前台实时
   * 回合要求关闭思考，但这个模型/方言表达不出来"——那种情况下模型会按厂商默认继续
   * 思考，每轮首字明显变慢。用户不知道就会以为服务坏了，所以必须说出来。
   *
   * 只认白名单里的 code：ASR 自适应重连、VAD 兜底之类的 notice 是排障信息，留在
   * durable 事件里即可，不该占用界面。
   */
  pipelineNotice: string | null;
  /** True when ordinary text chat must be allowed even though voice mode is on. */
  textFallback: boolean;
  /**
   * The ICE path this call settled on, as reported by the server once the
   * candidate pair is nominated. Null until that event arrives.
   */
  icePath: VoiceIcePath | null;
  /**
   * True when the browser refused to start playback of the tutor's audio (the
   * autoplay policy blocks sound until the page has been interacted with).
   *
   * The call itself is healthy in every other respect -- the pipeline is
   * talking, the captions advance, the mic still works -- so this is not an
   * `error`: it needs its own flag plus a one-click fix (a gesture-triggered
   * `play()`), otherwise the page looks connected and stays silent.
   */
  playbackBlocked: boolean;
  /** Server-owned Agent capability availability; empty until the first load. */
  agentCapabilities: VoiceCapabilityWire[];
  capabilitiesLoaded: boolean;
  capabilitiesError: string | null;
  voiceProviderReady: boolean | null;
  voiceProviderReason: string | null;
  /** IDs with an in-flight approval/rejection/revision request. */
  busyTaskIds: string[];
}

/** Which ICE candidate pair a live call is using (from the ``session.ice`` event). */
export interface VoiceIcePath {
  /** Local and remote candidate types, e.g. "host↔prflx" or "relay↔relay". */
  label: string;
  /** True when either end of the pair is a TURN relay (i.e. it costs relay traffic). */
  relayed: boolean;
  protocol: string;
}

const STORAGE_KEY = "learngraph.voice.preferences.v1";
const REMOTE_SESSION_STORAGE_KEY = "learngraph.voice.remote-sessions.v1";

/**
 * `processor.notice` 里唯一会被提到界面上的 code：前台实时回合要求关闭思考，但当前
 * 模型/方言表达不出关闭字段（服务端仍照常服务，模型会按厂商默认继续思考）——这条
 * 提示的价值就是告诉用户"每轮首字变慢是已知原因，不是服务坏了"。
 */
const THINKING_OFF_UNAVAILABLE_NOTICE_CODE = "thinking_off_unavailable";

function readPersistedRemoteSession(workspaceId: string, sessionId: string): string | null {
  if (!workspaceId || !sessionId || typeof window === "undefined") return null;
  try {
    const raw = JSON.parse(window.localStorage.getItem(REMOTE_SESSION_STORAGE_KEY) || "{}");
    const value = raw?.[`${workspaceId}:${sessionId}`];
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}

function persistRemoteSession(workspaceId: string, sessionId: string, remoteId: string) {
  if (!workspaceId || !sessionId || !remoteId || typeof window === "undefined") return;
  try {
    const stored = JSON.parse(window.localStorage.getItem(REMOTE_SESSION_STORAGE_KEY) || "{}");
    const next = stored && typeof stored === "object" && !Array.isArray(stored) ? { ...stored } : {};
    next[`${workspaceId}:${sessionId}`] = remoteId;
    window.localStorage.setItem(REMOTE_SESSION_STORAGE_KEY, JSON.stringify(next));
  } catch { /* storage is optional */ }
}

function forgetRemoteSession(workspaceId: string, sessionId: string) {
  if (!workspaceId || !sessionId || typeof window === "undefined") return;
  try {
    const stored = JSON.parse(window.localStorage.getItem(REMOTE_SESSION_STORAGE_KEY) || "{}");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
    delete stored[`${workspaceId}:${sessionId}`];
    window.localStorage.setItem(REMOTE_SESSION_STORAGE_KEY, JSON.stringify(stored));
  } catch { /* storage is optional */ }
}
const defaultRealtimeDelivery: VoiceRealtimeDeliveryStats = {
  received: 0,
  accepted: 0,
  replayed: 0,
  duplicates: 0,
  dropped: 0,
  queued: 0,
  ended: 0,
  lastSeenType: null,
  lastSeenAt: null,
  lastAcceptedType: null,
  lastAcceptedAt: null,
  lastDropReason: null,
  lastDropAt: null,
};
const defaultSnapshot: VoiceSessionSnapshot = { foregroundActivity: "idle", activityTurnId: null, workspaceId: "", sessionId: "", transport: "idle", state: "closed", thinkingLimit: "high", transcript: [], tasks: [], error: null, modelId: null, providerId: null, sessionIdRemote: null, signalingUrl: null, muted: false, interimUserText: "", streamingAssistantText: "", audioLevel: 0, audioSource: "idle", lastEventSeq: 0, sessionEpoch: 0, realtimeDelivery: defaultRealtimeDelivery, effectiveModelId: null, modelPin: null, degradedStages: [], degradedNotice: null, pipelineNotice: null, textFallback: false, icePath: null, playbackBlocked: false, agentCapabilities: [], capabilitiesLoaded: false, capabilitiesError: null, voiceProviderReady: null, voiceProviderReason: null, busyTaskIds: [] };
let snapshot: VoiceSessionSnapshot = { ...defaultSnapshot };
const voicePlaybackActivity = {};
const sessionCache = new Map<string, VoiceSessionSnapshot>();
const listeners = new Set<() => void>();
let abortController: AbortController | null = null;
let peerConnection: RTCPeerConnection | null = null;
let voiceSocket: VoiceSocketTransport | null = null;
let localStream: MediaStream | null = null;
let localNoiseInput: VoiceNoiseInput | null = null;
let rawMicrophoneStream: MediaStream | null = null;
let dataChannel: RTCDataChannel | null = null;
// Every async continuation belongs to one connection, not the mutable singleton.
let connectionGeneration = 0;
let eventPollGeneration = 0;
let taskPollGeneration = 0;
let capabilitiesGeneration = 0;
let iceRecoveryTimer: number | null = null;
let connectingRemoteId: string | null = null;
let connectingRemoteCloser: (() => void) | null = null;

type RealtimeDeliveryStatus = "received" | "accepted" | "replayed" | "duplicate" | "dropped";

function isPlaybackSentenceEvent(type: string): type is "assistant.sentence.queued" | "assistant.sentence.ended" {
  return type === "assistant.sentence.queued" || type === "assistant.sentence.ended";
}

function noteRealtimeDelivery(
  type: string,
  status: RealtimeDeliveryStatus,
  turnId?: string,
  reason?: string,
) {
  if (!isPlaybackSentenceEvent(type)) return;
  const now = new Date().toISOString();
  const current = snapshot.realtimeDelivery;
  const next: VoiceRealtimeDeliveryStats = { ...current };
  if (status === "received") {
    next.received += 1;
    next.lastSeenType = type;
    next.lastSeenAt = now;
  } else if (status === "accepted") {
    next.accepted += 1;
    if (type === "assistant.sentence.queued") next.queued += 1;
    if (type === "assistant.sentence.ended") next.ended += 1;
    next.lastAcceptedType = type;
    next.lastAcceptedAt = now;
  } else if (status === "replayed") {
    next.replayed += 1;
  } else if (status === "duplicate") {
    next.duplicates += 1;
  } else {
    next.dropped += 1;
    next.lastDropReason = reason || "unrecognized";
    next.lastDropAt = now;
  }
  // Keep the turn id out of the persisted snapshot: the counters are a small
  // transport monitor, while the authoritative turn identity lives in the
  // playback transcript and journal. The optional argument is retained at the
  // call sites to make the diagnostic boundary explicit.
  void turnId;
  update({ realtimeDelivery: next });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function isVoicePlaybackEventType(type: unknown): boolean {
  return typeof type === "string" && (
    type.startsWith("assistant.") ||
    type.startsWith("user.") ||
    type === "turn.finalized" ||
    type === "turn.interrupted"
  );
}

/** Find a voice event through the server-message/data wrappers used by RTVI. */
function findVoiceEventCandidate(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 4) return null;
  const record = asRecord(value);
  if (!record) return null;
  if (isVoicePlaybackEventType(record.type)
    || ((record.event_id || record.eventId)
      && (record.event_seq !== undefined || record.eventSeq !== undefined))) return record;
  for (const key of ["event", "payload", "data"]) {
    const nested = findVoiceEventCandidate(record[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function captureVoiceOwner() {
  const generation = connectionGeneration;
  const { workspaceId, sessionId, sessionIdRemote } = snapshot;
  return () => generation === connectionGeneration
    && workspaceId === snapshot.workspaceId && sessionId === snapshot.sessionId
    && sessionIdRemote === snapshot.sessionIdRemote;
}

function invalidateVoiceConnection() {
  connectionGeneration += 1;
  capabilitiesGeneration += 1;
  capabilitiesRequest = null;
  abortController?.abort();
  abortController = null;
  cancellingTaskIds.clear();
  busyTaskIds.clear();
  update({ busyTaskIds: [] });
  eventCatchUpInFlight = false;
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (iceRecoveryTimer !== null) window.clearTimeout(iceRecoveryTimer);
  iceRecoveryTimer = null;
}

/** Pipecat's RTVI wire constants (label is fixed by the protocol). */
const RTVI_LABEL = "rtvi-ai";
const RTVI_VERSION = "2.1.0";
/** Custom client message the embedded pipeline turns into a barge-in. */
export const VOICE_INTERRUPT_MESSAGE = "learngraph-interrupt";
/**
 * Custom client message announcing a typed turn's idempotency key.
 *
 * `send-text` cannot carry it (Pipecat's payload has only content/options, and
 * the append frame it produces only holds role/content), yet the worker needs it
 * to attach to the turn the control plane already created instead of opening a
 * second one. Sent on the same ordered data channel immediately before
 * `send-text`, and consumed by the journal (`expect_typed_turn`).
 */
export const VOICE_TYPED_TURN_MESSAGE = "learngraph-typed-turn";

function sendRtvi(message: { type: string; data?: unknown }): boolean {
  if (voiceSocket?.isOpen) return voiceSocket.send(JSON.stringify({ label: RTVI_LABEL, id: createUuid(), ...message }));
  if (dataChannel?.readyState !== "open") return false;
  dataChannel.send(JSON.stringify({ label: RTVI_LABEL, id: createUuid(), ...message }));
  return true;
}

function dispatchVoiceRender(update: VoiceRenderUpdate) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("learngraph:voice-render", { detail: update }));
  }
}

let pendingUserFinal = "";
let activeUserTurnId = "";
const playbackTranscript = new VoicePlaybackTranscript();
const userTranscript = new VoiceUserTranscript();
let reconnectTimer: number | null = null;
let reconnectAttempt = 0;
let iceRestartAttempted = false;
const seenEventIds = new Set<string>();
const renderedLiveEventIds = new Set<string>();
const pendingTyped = new Map<string, { text: string; turnId?: string }>();
const turnAudioCursors = new Map<string, number>();
// RTVI `bot-output` is the text path used by providers that do not emit the
// durable sentence ledger. Keep it per turn so a live text update can be
// rendered immediately and later playback markers can reuse the same row.
const botOutputParts = new Map<string, VoiceBotOutputPart[]>();
const playbackCaptionTurns = new Set<string>();
let lastPlaybackCaptionTurnId: string | null = null;

/**
 * Authoritative + speculative transcript state, reduced from durable events.
 *
 * `snapshot.transcript` is a projection of this state, so ordering and
 * de-duplication are decided by `event_id` / `turn_id` / `sentence_seq` rather
 * than by whichever RTVI channel happened to deliver last.
 */
let transcriptState: TranscriptState = emptyTranscriptState();
let taskState: VoiceTaskState = emptyVoiceTaskState();
const sceneReceipts = new Map<string, Promise<unknown>>();
let taskPollTimer: number | null = null;
let taskPollDelayMs = 2000;
const cancellingTaskIds = new Set<string>();
const busyTaskIds = new Set<string>();
let capabilitiesRequest: Promise<void> | null = null;
/** Catch-up polling for the durable cursor (keeps `lastEventSeq` advancing). */
let eventPollTimer: number | null = null;
let eventPollDelayMs = 1500;
/** Retained remote audio element so it can be torn down deterministically. */
let remoteAudio: HTMLAudioElement | null = null;
/** Mirrors `snapshot.playbackBlocked` so the `ontrack` closure can compare. */
let remoteAudioBlocked = false;
let localBargeIn: VoiceBargeIn | null = null;
let localBargeTimer: number | null = null;
/** Idempotency guard: DELETE runs at most once per remote session. */
let closedRemoteSession: string | null = null;
/** Pending typed bubbles awaiting their `turn.accepted` echo. */
const typedAcceptTimers = new Map<string, number>();

function syncTranscriptFromState() {
  update({ transcript: orderedEntries(transcriptState).slice(-50) });
}

function resetTaskState() {
  taskState = emptyVoiceTaskState();
  cancellingTaskIds.clear();
  busyTaskIds.clear();
  update({ busyTaskIds: [] });
}

function loadVoiceCapabilities(force = false, ttsEngine?: VoiceTTSEngine): Promise<void> {
  if (capabilitiesRequest && !force) return capabilitiesRequest;
  const generation = ++capabilitiesGeneration;
  const workspaceId = snapshot.workspaceId;
  const sessionId = snapshot.sessionId;
  const current = () => generation === capabilitiesGeneration
    && workspaceId === snapshot.workspaceId && sessionId === snapshot.sessionId;
  capabilitiesRequest = (ttsEngine ? Promise.resolve(ttsEngine) : loadVoiceTTS(workspaceId).then((settings) => settings.engine))
    .then((engine) => engine === "volcengine" ? getVoiceCapabilities() : getVoiceCapabilities(engine))
    .then((result) => {
      if (!current()) return;
      update({
        agentCapabilities: Array.isArray(result?.agent_capabilities) ? result.agent_capabilities : [],
        capabilitiesLoaded: true,
        capabilitiesError: null,
        voiceProviderReady: typeof result?.voice_provider_ready === "boolean" ? result.voice_provider_ready : null,
        voiceProviderReason: result?.voice_provider_reason || null,
      });
    })
    .catch((error) => {
      if (!current()) return;
      // Discovery is advisory.  Leave the call usable when the endpoint is
      // missing on an older backend; known capability blocking starts only
      // after a successful load.
      update({
        capabilitiesLoaded: false,
        capabilitiesError: error instanceof Error ? error.message : "语音 Agent 能力暂时无法读取",
        voiceProviderReady: null,
        voiceProviderReason: null,
      });
    })
    .finally(() => {
      if (current()) capabilitiesRequest = null;
    });
  return capabilitiesRequest;
}

function capabilityAvailability(capabilityId: string | undefined): VoiceCapabilityWire | undefined {
  if (!capabilityId || !snapshot.capabilitiesLoaded) return undefined;
  return snapshot.agentCapabilities.find((item) => item.id === capabilityId);
}

function setTaskBusy(taskId: string, busy: boolean) {
  if (!taskId) return;
  if (busy) busyTaskIds.add(taskId);
  else busyTaskIds.delete(taskId);
  update({ busyTaskIds: Array.from(busyTaskIds) });
}

function syncTaskState() {
  // Keep insertion order stable. Sorting by updatedAt made every progress event
  // move a card to the top of the canvas, so the user's open card visibly jumped.
  const tasks = taskState.tasks.slice(0, 20);
  update({ tasks });
}

function appendTaskActivity(activity: VoiceTaskActivity) {
  const activityKey =
    activity.eventId ??
    `${activity.taskId}:${activity.eventSeq ?? activity.createdAt}:${activity.text}`;
  transcriptState = reduceVoiceEvent(transcriptState, {
    event_id: `task-activity:${activityKey}`,
    event_seq: activity.eventSeq,
    type: "task.activity",
    payload: { text: activity.text, task_id: activity.taskId },
  });
  syncTranscriptFromState();
}

function applyTaskEvent(raw: Record<string, unknown>, fallbackTaskId?: string): boolean {
  const reduction = reduceVoiceTaskEvent(taskState, raw, fallbackTaskId);
  if (!reduction.changed && !reduction.activity) return false;
  taskState = reduction.state;
  syncTaskState();
  if (reduction.activity) appendTaskActivity(reduction.activity);
  return reduction.changed || Boolean(reduction.activity);
}

function resetTranscriptState() {
  finishedActivityTurns.clear();
  transcriptState = emptyTranscriptState();
  seenEventIds.clear();
  renderedLiveEventIds.clear();
  turnAudioCursors.clear();
  botOutputParts.clear();
  playbackCaptionTurns.clear();
  lastPlaybackCaptionTurnId = null;
}

/** Fold a durable event into the transcript projection. */
function applyDurableEvent(event: VoiceEventLike) {
  durableEventCount += 1;
  transcriptState = reduceVoiceEvent(transcriptState, event);
  syncTranscriptFromState();
}

/** How many durable events this page has folded in (0 = journal unavailable). */
let durableEventCount = 0;

/**
 * Ask the control plane to open the durable turn for a typed utterance.
 *
 * 应答里的 `turn_id` 就是这一轮的**权威身份**，必须用上：控制面写的
 * `user.final` / `turn.accepted` 只能靠 1.5s 轮询补投，而数据通道上的输出侧事件
 * （worker 写的 `assistant.*`）会先把游标推到它们前面 —— 游标只前进不回补，那两个
 * 事件就永远不会再被取回。真机证据：本机日志的轮询游标 `… 27 → 32`，而这一轮的
 * `user.final`/`turn.accepted` 正是 29/30；同一通话里 4 条打字回合的身份全都没到。
 * 拿不到身份，延迟面板就只能把这一轮的 LLM/TTS 信号按"无主"计数（面板：只有两行
 * 实时通道 + 未测得 + 永远"进行中"）。
 *
 * 身份对不上也没关系：这一轮在服务端可能由 worker 先建（那时应答给回的就是 worker
 * 那个 id）—— 这里用的始终是服务端应答里的真值，不是客户端猜的 id。
 */
function persistAcceptedTurn(userText: string, clientMessageId: string) {
  const current = captureVoiceOwner();
  const remote = snapshot.sessionIdRemote;
  if (!remote || !userText.trim()) return;
  void apiClient
    .post<{ turn_id?: string; turnId?: string }>(`/voice/sessions/${remote}/turns/accept`, {
      text: userText.trim(),
      client_message_id: clientMessageId,
    })
    .then((accepted) => {
      if (!current()) return;
      const confirmed = String(accepted?.turn_id ?? accepted?.turnId ?? "").trim();
      if (!confirmed) return;
      // 认领身份：这一轮随后的账本记号（含已经先到的）都会归到它自己名下。
      markVoiceLatency({ stage: "turnAccepted", source: "typed", turnId: confirmed });
    })
    .catch(() => undefined);
}

/**
 * Bound the wait for a `turn.accepted` echo.
 *
 * A typed message is shown as pending until the server confirms the idempotency
 * key. Without a bound, a dropped channel would leave a bubble that looks sent
 * forever; after the window it is marked failed so the UI can offer a retry
 * that reuses the same `client_message_id`.
 */
function armTypedAcceptTimer(clientMessageId: string) {
  clearTypedAcceptTimer(clientMessageId);
  const handle = window.setTimeout(() => {
    typedAcceptTimers.delete(clientMessageId);
    if (!pendingTyped.has(clientMessageId)) return;
    const pending = pendingTyped.get(clientMessageId)!;
    dispatchVoiceRender({
      id: userEntryId(undefined, clientMessageId), role: "user", text: pending.text,
      final: false, pending: true, deliveryStatus: "failed",
      clientMessageId, createdAt: new Date().toISOString(),
    });
  }, 12_000);
  typedAcceptTimers.set(clientMessageId, handle);
}

function clearTypedAcceptTimer(clientMessageId: string) {
  const handle = typedAcceptTimers.get(clientMessageId);
  if (handle !== undefined) {
    window.clearTimeout(handle);
    typedAcceptTimers.delete(clientMessageId);
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== null || !snapshot.sessionId || snapshot.transport === "idle") return;
  if (typeof window !== "undefined" && window.navigator.onLine === false) {
    update({ transport: "reconnecting", state: "ready", error: "网络已断开，恢复后将自动重连语音…" });
    const onOnline = () => {
      window.removeEventListener("online", onOnline);
      if (snapshot.sessionId && snapshot.transport === "reconnecting") {
        void voiceSessionController.connect();
      }
    };
    window.addEventListener("online", onOnline, { once: true });
    return;
  }
  reconnectAttempt += 1;
  if (reconnectAttempt > 5) {    update({ transport: "error", state: "error", error: "语音连接无法恢复，已降级为文字模式。请重试或退出语音模式。" });
    return;
  }
  const base = Math.min(30_000, 500 * 2 ** Math.min(reconnectAttempt - 1, 6));
  const delay = Math.round(base * (0.7 + Math.random() * 0.6));
  update({ transport: "reconnecting", state: "ready", error: "语音连接中断，正在重连…" });
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    void voiceSessionController.connect();
  }, delay);
}

/**
 * 数据通道上的账本事件该怎么推进轮询游标（纯函数，单测覆盖）。
 *
 * 数据通道**只带 worker 写的事件**：`journal._emit → _publish` 才下发。控制面（API
 * 进程）写的那些根本不在上面 —— 打字回合的 `user.final` / `turn.accepted`（`accept_turn`
 * 只写库）、HTTP 触发的 `turn.interrupted`、`session.closed`、部分 `context.updated`。
 * 所以"事件序号不连续"是**常态**，不是异常。
 *
 * 正因为如此，按序号直接推进游标是错的：轮询是 `after_event_seq=<游标>`，游标一旦被
 * 数据通道推过那些没送达的序号，它们就**再也取不回来**。真机证据：会话
 * `vs_c03d8b92…` 的访问日志游标 `…27 → 32`，而那条打字回合的身份事件正是 29/30 ——
 * 客户端因此永远认领不到这一轮，转录里的打字气泡也永远等不到「回合受理」（12s 后
 * 被判发送失败），延迟面板则把这一轮的 LLM/TTS 信号全当"无主"。
 *
 * 规则：只在 `seq == 游标 + 1` 时推进（游标为 0 = 本次连接还没有游标，允许直接采纳，
 * 否则一个中途加入的客户端永远等不到开头）；发现缺口就**不动游标**并要求补投一轮轮询，
 * 由它把缺口补齐、并把游标推进到页内最大值（页内序号是连续的）。
 */
export function advanceDurableCursor(
  cursor: number,
  seq: number,
): { cursor: number; backfill: boolean } {
  if (!Number.isFinite(seq) || seq <= cursor) return { cursor, backfill: false };
  if (cursor === 0 || seq === cursor + 1) return { cursor: seq, backfill: false };
  return { cursor, backfill: true };
}

/**
 * 发现缺口后立刻补一轮轮询（不等定时器）。
 *
 * 与定时轮询并发也无害：`pollVoiceEvents` 按 `event_id` 去重、游标单调前进，两条
 * 请求最多各取一次同一页。
 */
let eventCatchUpInFlight = false;
function requestEventCatchUp() {
  if (eventCatchUpInFlight || !snapshot.sessionIdRemote) return;
  const current = captureVoiceOwner();
  eventCatchUpInFlight = true;
  void pollVoiceEvents().finally(() => {
    if (current()) eventCatchUpInFlight = false;
  });
}

/** Fetch and fold durable events newer than the local cursor. */
async function pollVoiceEvents(): Promise<boolean> {
  const remote = snapshot.sessionIdRemote;
  const current = captureVoiceOwner();
  if (!remote) return false;
  try {
    const replay = await apiClient.get<{ events?: Array<Record<string, unknown>> }>(
      `/voice/sessions/${remote}/events?after_event_seq=${snapshot.lastEventSeq}`,
    );
    if (!current()) return false;
    for (const rawEvent of replay.events ?? []) {
      if (!current()) return false;
      const eventSession = rawEvent.session_id ?? rawEvent.sessionId;
      if (eventSession && String(eventSession) !== remote) continue;
      const normalized = normalizeVoiceEvent({
        ...rawEvent,
        event_seq: rawEvent.event_seq ?? rawEvent.seq,
        type: rawEvent.type ?? rawEvent.event_type,
        payload: rawEvent.payload ?? {},
      });
      if (!normalized || seenEventIds.has(normalized.event_id)) continue;
      seenEventIds.add(normalized.event_id);
      // 轮询页里的序号是连续的，所以这里照旧按最大值推进游标（它同时也是"补投完成"的
      // 收口：页内的缺口由这一页填上了）。
      if (normalized.event_seq > snapshot.lastEventSeq) {
        update({ lastEventSeq: normalized.event_seq, sessionEpoch: normalized.session_epoch });
      }
      processVoiceEvent(normalized);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep the durable cursor alive while the call is up.
 *
 * The RTVI data channel carries live events, but a dropped frame, a suspended
 * tab or a reconnect would otherwise freeze `lastEventSeq` and leave the client
 * permanently behind. Polling with backoff is the catch-up path; it is cheap
 * (an empty page when nothing happened) and idempotent thanks to `seenEventIds`.
 */
function startEventPolling() {
  stopEventPolling();
  const generation = eventPollGeneration;
  const owner = captureVoiceOwner();
  const current = () => generation === eventPollGeneration && owner();
  const tick = async () => {
    if (!current()) return;
    eventPollTimer = null;
    if (snapshot.transport !== "connected" || !snapshot.sessionIdRemote) return;
    const ok = await pollVoiceEvents();
    if (!current()) return;
    eventPollDelayMs = ok ? 1500 : Math.min(15_000, Math.round(eventPollDelayMs * 1.8));
    if (snapshot.transport === "connected" && snapshot.sessionIdRemote) {
      eventPollTimer = window.setTimeout(() => { void tick(); }, eventPollDelayMs);
    }
  };
  eventPollTimer = window.setTimeout(() => { void tick(); }, eventPollDelayMs);
}

function stopEventPolling() {
  eventPollGeneration += 1;
  if (eventPollTimer !== null) window.clearTimeout(eventPollTimer);
  eventPollTimer = null;
  eventPollDelayMs = 1500;
}

/**
 * Rebuild the visible conversation and background task shelf after a refresh or
 * reconnect. This only restores UI state: it never replays old task audio.
 */
async function recoverVoiceSessionState(): Promise<void> {
  const current = captureVoiceOwner();
  const remote = snapshot.sessionIdRemote;
  if (!remote) return;
  const [transcriptResult, sessionResult] = await Promise.all([
    apiClient
      .get<{
        turns?: Array<{ turn_id: string; user_text?: string; assistant_text?: string; client_message_id?: string | null; finalized_at?: string | null; status?: string; failure_reason?: string | null }>;
      }>(`/voice/sessions/${remote}/transcript?limit=50`)
      .catch(() => null),
    requestVoiceSession(remote).catch(() => null),
  ]);
  if (!current()) return;
  if (transcriptResult?.turns?.length) {
    transcriptState = seedFromServerTurns(transcriptState, transcriptResult.turns);
    syncTranscriptFromState();
  }
  const tasks = sessionResult?.tasks;
  if (Array.isArray(tasks)) {
    taskState = mergeVoiceTaskSnapshots(
      taskState,
      tasks.filter((task): task is Record<string, unknown> => Boolean(task && typeof task === "object")),
    );
    syncTaskState();
  }
  if (Array.isArray(sessionResult?.results)) {
    taskState = mergeVoiceTaskResults(
      taskState,
      sessionResult.results.filter(
        (result): result is Record<string, unknown> => Boolean(result && typeof result === "object"),
      ),
    );
    syncTaskState();
  }
  if (sessionResult && "scene_presentation" in sessionResult) {
    taskState = mergeVoiceScenePresentation(taskState, sessionResult.scene_presentation);
    syncTaskState();
  }
}

async function pollVoiceTasks(): Promise<boolean> {
  const current = captureVoiceOwner();
  const remote = snapshot.sessionIdRemote;
  if (!remote) return false;
  const activeTasks = taskState.tasks.filter((task) => voiceTaskIsActive(task) || task.status === "paused");
  if (!activeTasks.length) return true;
  const results = await Promise.all(
    activeTasks.map(async (task) => {
      try {
        return {
          taskId: task.taskId,
          snapshot: await requestVoiceTask(
            remote,
            task.taskId,
            taskState.cursorByTask[task.taskId] ?? 0,
          ),
        };
      } catch {
        return null;
      }
    }),
  );
  if (!current()) return false;
  let allSucceeded = true;
  for (const result of results) {
    if (!current()) return false;
    if (!result) {
      allSucceeded = false;
      continue;
    }
    taskState = mergeVoiceTaskSnapshots(taskState, [result.snapshot]);
    if (Array.isArray(result.snapshot.results)) {
      taskState = mergeVoiceTaskResults(
        taskState,
        result.snapshot.results.filter(
          (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
        ),
      );
    }
    const events = Array.isArray(result.snapshot.events) ? result.snapshot.events : [];
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      applyTaskEvent(event as Record<string, unknown>, result.taskId);
    }
  }
  syncTaskState();
  return allSucceeded;
}

function startTaskPolling() {
  stopTaskPolling();
  const generation = taskPollGeneration;
  const owner = captureVoiceOwner();
  const current = () => generation === taskPollGeneration && owner();
  const tick = async () => {
    if (!current()) return;
    taskPollTimer = null;
    if (snapshot.transport !== "connected" || !snapshot.sessionIdRemote) return;
    const ok = await pollVoiceTasks();
    if (!current()) return;
    taskPollDelayMs = ok ? 1800 : Math.min(12_000, Math.round(taskPollDelayMs * 1.8));
    if (snapshot.transport === "connected" && snapshot.sessionIdRemote) {
      taskPollTimer = window.setTimeout(() => { void tick(); }, taskPollDelayMs);
    }
  };
  taskPollTimer = window.setTimeout(() => { void tick(); }, 800);
}

function stopTaskPolling() {
  taskPollGeneration += 1;
  if (taskPollTimer !== null) window.clearTimeout(taskPollTimer);
  taskPollTimer = null;
  taskPollDelayMs = 2000;
}

function ensureUserTurnId() {
  if (!activeUserTurnId) activeUserTurnId = createUuid();
  try { localStorage.setItem(`learngraph.voice.turn.${snapshot.sessionId}`, activeUserTurnId); } catch { /* optional */ }
  return activeUserTurnId;
}

function renderAuthoritativeUserTurn(
  turnId: string, text: string,
  options: { clientMessageId?: string; createdAt?: string } = {},
) {
  const rendered = userTranscript.final(turnId, text, options.clientMessageId);
  if (rendered) dispatchVoiceRender(rendered);
}

function flushPendingUserFinal() {
  if (pendingUserFinal.trim()) {
    renderAuthoritativeUserTurn(ensureUserTurnId(), pendingUserFinal);
    pendingUserFinal = "";
  }
}

function renderPlaybackEvent(event: Parameters<VoicePlaybackTranscript["apply"]>[0]) {
  const effectiveTurnId = event.turn_id || activeUserTurnId || "live";
  const rendered = playbackTranscript.apply({ ...event, turn_id: effectiveTurnId });
  if (!rendered) return;
  playbackCaptionTurns.add(effectiveTurnId);
  lastPlaybackCaptionTurnId = effectiveTurnId;
  if (!rendered.final) {
    if (rendered.captionParts?.length === 1 && rendered.captionParts[0].status !== "completed") {
      userTranscript.answerStarted();
    }
    update({ streamingAssistantText: rendered.text });
  } else {
    update({ streamingAssistantText: "" });
  }
  const removes = [...(rendered.removes ?? [])];
  if (botOutputParts.has(effectiveTurnId)) removes.push(`assistant-live-${effectiveTurnId}`);
  if (botOutputParts.has("live") && (!activeUserTurnId || activeUserTurnId === effectiveTurnId)) {
    removes.push("assistant-live-live");
  }
  dispatchVoiceRender({
    ...rendered,
    ...(removes.length ? { removes } : {}),
  });
}

function renderBotOutput(data: Record<string, unknown>) {
  const payload = asRecord(data.data) ?? data;
  const text = String(
    payload.text ?? payload.aggregated_text ?? payload.aggregatedText ??
      payload.content ?? payload.transcript ?? "",
  ).trim();
  if (!text) return;
  const serverTurnId = String(
    payload.turn_id ?? payload.turnId ?? data.turn_id ?? data.turnId ?? "",
  ).trim();
  const turnId = serverTurnId || activeUserTurnId || lastPlaybackCaptionTurnId || "live";
  const parts = applyBotOutput(botOutputParts.get(turnId) ?? [], {
    text,
    aggregatedBy: typeof payload.aggregated_by === "string" ? payload.aggregated_by : undefined,
    spokenStatus: typeof payload.spoken_status === "string"
      ? payload.spoken_status
      : typeof payload.spokenStatus === "string" ? payload.spokenStatus : undefined,
    willBeSpoken: payload.will_be_spoken !== false && payload.willBeSpoken !== false,
    accumulatedText: typeof payload.spoken_progress === "object" && payload.spoken_progress
      ? String((payload.spoken_progress as Record<string, unknown>).accumulated_text ?? "")
      : typeof payload.accumulated_text === "string" ? payload.accumulated_text : undefined,
    remainingText: typeof payload.spoken_progress === "object" && payload.spoken_progress
      ? String((payload.spoken_progress as Record<string, unknown>).remaining_text ?? "")
      : typeof payload.remaining_text === "string" ? payload.remaining_text : undefined,
    segmentId: Number.isFinite(Number(payload.segment_id)) ? Number(payload.segment_id) : null,
  });
  botOutputParts.set(turnId, parts);
  // Once this turn has playback evidence, the ledger owns visible text and
  // progress. Urgent provider updates can run well ahead of audible output.
  if (playbackCaptionTurns.has(turnId)) return;
  dispatchVoiceRender({
    id: `assistant-live-${turnId}`,
    role: "assistant",
    turnId,
    text: captionText(parts),
    captionParts: parts,
    final: false,
    createdAt: new Date().toISOString(),
  });
  update({ streamingAssistantText: captionText(parts) });
}

function normalizeVoiceEvent(input: Record<string, unknown>): VoiceEventEnvelope | null {
  const eventId = String(input.event_id ?? input.eventId ?? "");
  const seq = Number(input.event_seq ?? input.eventSeq ?? 0);
  if (!eventId || !Number.isFinite(seq)) return null;
  const payload = asRecord(input.payload) ?? input;
  return {
    event_id: eventId,
    session_id: String(input.session_id ?? input.sessionId ?? snapshot.sessionIdRemote ?? ""),
    session_epoch: Number(input.session_epoch ?? input.sessionEpoch ?? snapshot.sessionEpoch ?? 0),
    turn_id: input.turn_id == null ? (input.turnId as string | undefined) : String(input.turn_id),
    event_seq: seq,
    request_id: input.request_id == null ? undefined : String(input.request_id),
    phase: String(input.phase ?? input.type ?? ""),
    causality: (input.causality as Record<string, unknown>) ?? {},
    timestamp: input.timestamp == null ? null : String(input.timestamp),
    audio_cursor_ms: input.audio_cursor_ms == null ? null : Number(input.audio_cursor_ms),
    type: String(input.type ?? input.event_type ?? input.phase ?? ""),
    payload,
  };
}

function isVoiceTaskEventType(type: string): boolean {
  return (
    type.startsWith("task.") ||
    type.startsWith("result.") ||
    type.startsWith("speech.") ||
    type.startsWith("artifact.") ||
    type.startsWith("scene.") ||
    type.startsWith("requirement.")
  );
}

const finishedActivityTurns = new Set<string>();
function finishForegroundActivity(turnId?: string | null) {
  if (turnId) {
    finishedActivityTurns.add(turnId);
    if (finishedActivityTurns.size > 256) finishedActivityTurns.delete(finishedActivityTurns.values().next().value!);
  }
  if (!turnId || snapshot.activityTurnId === turnId) update({ foregroundActivity: "idle", activityTurnId: null });
}

function processVoiceEvent(event: VoiceEventEnvelope, live = false) {
  const payload = event.payload ?? {};
  const type = event.type || event.phase;
  if (type === "conversation.policy") {
    const conversationPolicy = {
      quiet: payload.quiet === true, background_muted: payload.background_muted === true,
      wait_for_scene: payload.wait_for_scene === true, mode: String(payload.mode || "answer"),
    };
    update({ conversationPolicy });
    if (conversationPolicy.mode !== "display") {
      taskState = { ...taskState, tasks: taskState.tasks.map(task => task.presentationMode === "display"
        ? { ...task, focusId: undefined, focusAnchor: undefined, focusTurnId: undefined, presentationMode: undefined }
        : task) };
      syncTaskState();
    }
    const mutedByPolicy = conversationPolicy.quiet || conversationPolicy.mode === "display";
    browserTTS?.setMuted(mutedByPolicy);
    if (remoteAudio) remoteAudio.muted = mutedByPolicy || (localBargeIn?.muted ?? false);
  }
  const turnId = event.turn_id || String(payload.turn_id ?? payload.turnId ?? "") || undefined;
  const text = String(payload.text ?? payload.content ?? payload.delta ?? "");
  const endingPresentation = type === "user.started" || type === "session.closed" || (type === "session.reconnecting" && snapshot.transport !== "connected")
    || ((type === "turn.finalized" || type === "turn.interrupted") && payload.role !== "user");
  if (endingPresentation) {
    taskState = { ...taskState, tasks: taskState.tasks.map(task => {
      if (task.presentationMode === "display" && (type === "turn.finalized" || type === "turn.interrupted")) return task;
      if (!task.focusId || (!["user.started", "session.closed", "session.reconnecting"].includes(type) && task.focusTurnId && task.focusTurnId !== turnId)) return task;
      return { ...task, focusId: undefined, focusAnchor: undefined, focusTurnId: undefined, presentationMode: undefined };
    }) };
    syncTaskState();
  }
  // Single ordering authority: every durable event is folded into the pure
  // reducer, which decides identity and monotonicity from server ids.
  if (!live) applyDurableEvent({
    event_id: event.event_id,
    event_seq: event.event_seq,
    type,
    phase: event.phase,
    turn_id: turnId ?? null,
    audio_cursor_ms: event.audio_cursor_ms,
    causality: event.causality,
    payload,
  });
  const liveId = String(payload.live_event_id || "");
  const playbackSentence = isPlaybackSentenceEvent(type);
  const hadLivePlayback = !live && playbackSentence && liveId
    ? renderedLiveEventIds.has(liveId)
    : false;
  if (live && playbackSentence) {
    // The live envelope normally carries `payload.live_event_id`. Fall back to
    // the normalized event id for older workers so a repeated data-channel
    // frame cannot duplicate a caption row.
    const dedupeId = liveId || `event:${event.event_id}`;
    if (renderedLiveEventIds.has(dedupeId)) {
      noteRealtimeDelivery(type, "duplicate", turnId);
      return;
    }
    renderedLiveEventIds.add(dedupeId);
    if (renderedLiveEventIds.size > 2000) renderedLiveEventIds.delete(renderedLiveEventIds.values().next().value!);
    noteRealtimeDelivery(type, "accepted", turnId);
  } else if (liveId) {
    if (renderedLiveEventIds.has(liveId)) return;
    renderedLiveEventIds.add(liveId);
    if (renderedLiveEventIds.size > 2000) renderedLiveEventIds.delete(renderedLiveEventIds.values().next().value!);
  }
  if (!live && playbackSentence && liveId && !hadLivePlayback) {
    // The durable copy is the bounded recovery path when a live frame was
    // lost. It still represents already-played audio, so it is safe to render
    // under the same strict played-only policy.
    noteRealtimeDelivery(type, "replayed", turnId);
  }
  if (isVoiceTaskEventType(type)) {
    if (type === "scene.focus" && payload.presentation_mode === "display" && snapshot.conversationPolicy?.mode !== "display") return;
    if (type === "scene.focus" && turnId && finishedActivityTurns.has(turnId) && payload.presentation_mode !== "display") return;
    const previousTaskId = String(payload.previous_task_id ?? payload.previousTaskId ?? "");
    const currentTaskId = String(payload.task_id ?? payload.taskId ?? payload.subagent_id ?? payload.subagentId ?? "");
    if (previousTaskId && currentTaskId && previousTaskId !== currentTaskId) {
      applyTaskEvent({
        task_id: previousTaskId,
        status: "cancelled",
        event_id: `${event.event_id}:previous`,
        type: "task.cancelled",
      }, previousTaskId);
    }
    // ``event.event_seq`` belongs to the voice-session journal.  Background
    // Agent progress has its own per-task cursor (``seq``), so copying the
    // session cursor here makes the first task poll ask for
    // ``after_event_seq=<voice session seq>`` and silently skip the task's
    // queued/started/tool/progress events.  Only a task-owned cursor may
    // advance ``VoiceTaskState.cursorByTask``; the accepted/approval/playback
    // notifications remain deduplicated by their voice event id.
    const taskEventSeq = Number(
      payload.task_event_seq ?? payload.taskEventSeq ?? NaN,
    );
    // A task payload may be assembled from a replay envelope and carry an
    // ``event_seq`` field for unrelated reasons.  Never let that ambiguous
    // name advance the per-task cursor; only the explicit task-owned field
    // above is safe here.
    const taskPayload = { ...payload };
    delete taskPayload.event_seq;
    delete taskPayload.eventSeq;
    applyTaskEvent({
      ...taskPayload,
      event_id: event.event_id,
      ...(Number.isFinite(taskEventSeq) ? { event_seq: taskEventSeq } : {}),
      type,
      ...(type === "scene.focus" ? { turn_id: turnId } : {}),
    });
    return;
  }
  if (event.audio_cursor_ms != null && turnId) {
    const previousCursor = turnAudioCursors.get(turnId) ?? -1;
    if (event.audio_cursor_ms < previousCursor) return;
    turnAudioCursors.set(turnId, event.audio_cursor_ms);
  }
  switch (type) {
    case "assistant.activity": {
      const activity = payload.state;
      if (!turnId || finishedActivityTurns.has(turnId)
        || !["idle", "thinking", "delegating"].includes(String(activity))) return;
      const busy = activity !== "idle";
      update({ foregroundActivity: activity as VoiceSessionSnapshot["foregroundActivity"],
        activityTurnId: busy ? turnId : null,
        ...(snapshot.state === "speaking" ? {} : { state: busy ? "thinking" as const : "listening" as const }),
      });
      return;
    }
    case "session.created":
      // 新一通电话：上一通的提示（例如"这个模型关不掉思考"）是旧 Provider 解析的
      // 产物，必须清掉，否则会挂在新通话上误导用户。
      update({ state: "ready", error: null, pipelineNotice: null });
      return;
    case "session.ready": {
      // Pipeline readiness cannot certify recovery of a disconnected peer.
      const broken = voiceSocket ? !voiceSocket.isOpen : peerConnection && (["failed", "disconnected"].includes(peerConnection.connectionState)
        || ["failed", "disconnected"].includes(peerConnection.iceConnectionState));
      update({
        ...(!broken ? { transport: "connected" as const, state: "listening" as const, error: null } : {}),
        degradedStages: [], degradedNotice: null, textFallback: false,
      });
      if (!broken && snapshot.sessionIdRemote) {
        startEventPolling();
        startTaskPolling();
      }
      return;
    }
    case "session.ice": {
      // Which candidate pair the connection settled on. Kept in the snapshot so
      // the call can say "relayed" or "direct" out loud -- otherwise a deployment
      // that configured a relay has no way to confirm it is actually in use.
      const localType = String(payload.local_type ?? "");
      const remoteType = String(payload.remote_type ?? "");
      update({
        icePath: {
          label: String(payload.label ?? `${localType || "?"}↔${remoteType || "?"}`),
          relayed: payload.relayed === true,
          protocol: String(payload.protocol ?? ""),
        },
      });
      return;
    }
    case "session.reconnecting":
      // A replayed disconnect describes the previous peer. The live media
      // connection and open data channel own current transport readiness.
      if (voiceSocket?.isOpen || (peerConnection?.connectionState === "connected" && dataChannel?.readyState === "open")) return;
      update({ transport: "reconnecting", error: null });
      return;
    case "session.closed":
      // The server already closed it: release local media without another DELETE.
      closedRemoteSession = snapshot.sessionIdRemote ?? connectingRemoteId;
      voiceSessionController.disconnect({ preserveLatency: true });
      update({ pipelineNotice: null });
      return;
    case "user.started":
      finishForegroundActivity(snapshot.activityTurnId);
      // The journal may still be pointing at the previous turn when speech
      // starts. Never adopt that id for the new utterance.
      activeUserTurnId = createUuid();
      update({ state: "listening", interimUserText: "" });
      // 刻意不传 `turnId`：账本这条带的是**上一轮**的 id（journal 先发事件、后开新轮），
      // 照身份归位会把用户这次真实开口吞掉。起音永远是新一轮的开始，身份等
      // `user.final` / `turn.accepted` 到达时认领（见 voice-latency.ts 的归轮规则）。
      markVoiceLatency({ stage: "userStarted", source: "ledger" });
      return;
    case "user.interim":
      activeUserTurnId = activeUserTurnId || createUuid();
      update({ interimUserText: text });
      // The live hypothesis of the segment being spoken. Its row keeps the id it
      // will have once this segment is finalized, so finalizing replaces the text
      // in place rather than adding a second bubble. Before the worker opens the
      // turn there is no durable turn id yet, and the row is deliberately left
      // without one instead of borrowing the client key (a fake id would make the
      // row look like the durable twin of some other message).
      const userLive = userTranscript.interim(text, turnId);
      if (userLive) dispatchVoiceRender(userLive);
      return;
    case "user.final": {
      markVoiceLatency({ stage: "asrFinal", source: "ledger", detail: text, turnId });
      const typedClientId = String(
        payload.client_message_id ?? payload.clientMessageId ?? "",
      ).trim();
      activeUserTurnId = turnId || activeUserTurnId || createUuid();
      update({ interimUserText: "" });
      if (typedClientId) {
        // A typed utterance already owns its authoritative row: `sendText`
        // rendered it under `user-typed-<client_message_id>` and the durable
        // `turn.accepted` promotes it in place. Rendering a per-segment row here
        // was the duplicate -- the typed branch of `turn.accepted` never retires
        // one, so the fragment sat beside the settled bubble for as long as the
        // turn stayed open (i.e. permanently on a hung turn).
        renderAuthoritativeUserTurn(
          turnId || activeUserTurnId,
          text || pendingTyped.get(typedClientId)?.text || "",
          { clientMessageId: typedClientId },
        );
        return;
      }
      // `payload.text` is already the merged turn text, so it replaces rather
      // than accumulates; joining it would duplicate every earlier segment.
      pendingUserFinal = "";
      const userFinal = userTranscript.final(
        turnId || activeUserTurnId,
        text,
        typedClientId || undefined,
      );
      if (userFinal) dispatchVoiceRender(userFinal);
      return;
    }
    case "turn.accepted": {
      if (snapshot.activityTurnId && snapshot.activityTurnId !== turnId) finishForegroundActivity(snapshot.activityTurnId);
      markVoiceLatency({ stage: "turnAccepted", source: "ledger", turnId });
      if (turnId) activeUserTurnId = turnId;
      const clientId = String(payload.client_message_id ?? payload.clientMessageId ?? "");
      if (clientId && pendingTyped.has(clientId)) {
        const pending = pendingTyped.get(clientId)!;
        pendingTyped.set(clientId, { ...pending, turnId });
        clearTypedAcceptTimer(clientId);
        pendingTyped.delete(clientId);
        // The transcript entry is produced by the reducer from this same event,
        // so no manual append is needed (and would double the bubble).
        renderAuthoritativeUserTurn(turnId || pending.turnId || "", pending.text, {
          clientMessageId: clientId,
        });
      } else {
        // Voice turn accepted: flush the user's question into the authoritative
        // bubble immediately and retire the interim segment bubbles so they
        // cannot linger or stack a second copy bar.
        flushPendingUserFinal();
      }
      return;
    }
    case "turn.finalized":
      if (turnId && String(payload.role ?? "") !== "user") browserTTS?.cancelTurn(turnId);
      if (String(payload.role ?? "") === "user") {
        renderAuthoritativeUserTurn(turnId || ensureUserTurnId(), text);
      } else {
        finishForegroundActivity(turnId);
        if (turnId && typeof payload.user_text === "string" && payload.user_text.trim()) {
          renderAuthoritativeUserTurn(turnId, payload.user_text);
        }
        renderPlaybackEvent(event);
        update({ state: "listening" });
        markVoiceLatency({ stage: "answerDone", source: "ledger", turnId });
      }
      return;
    case "turn.interrupted":
      if (turnId) browserTTS?.cancelTurn(turnId);
      localBargeIn?.confirm(performance.now());
      finishForegroundActivity(turnId);
      renderPlaybackEvent(event);
      update({ state: "listening" });
      markVoiceLatency({ stage: "answerDone", source: "barge-in", turnId });
      return;
    case "assistant.llm.delta":
      // Raw LLM output is process-local draft text. The central canvas only
      // renders playback-ledger events, so unheard text never flashes onscreen.
      markVoiceLatency({ stage: "llmFirst", source: "ledger", turnId });
      return;
    case "assistant.sentence.queued":
      flushPendingUserFinal();
      renderPlaybackEvent(event);
      markVoiceLatency({ stage: "sentenceQueued", source: "ledger", turnId });
      return;
    case "assistant.sentence.ended":
      renderPlaybackEvent(event);
      markVoiceLatency({ stage: "sentenceEnded", source: "ledger", detail: text, turnId });
      return;
    case "assistant.sentence.playback_started":
      localBargeIn?.botStarted(performance.now());
      markVoiceLatency({ stage: "botSpeaking", source: "ledger", turnId });
      return;
    case "assistant.sentence.playback_ended":
      // Only turn.finalized/interrupted settles a bubble; silence between
      // segments and an unscoped BotStoppedSpeaking never complete an answer.
      if (payload.turn_final === true) markVoiceLatency({ stage: "answerDone", source: "ledger", turnId });
      return;
    case "processor.notice": {
      // 不是错误：不设置 error、不进降级、不强制文字输入，只在状态区提醒代价。
      // 只认白名单 code——其它 notice 是排障信息（ASR 自适应重连、VAD 兜底帧缺失），
      // 不该占用界面。
      const code = String(payload.code ?? "");
      if (code !== THINKING_OFF_UNAVAILABLE_NOTICE_CODE && code !== "browser_tts_unavailable") return;
      const message = String(payload.message ?? "").trim();
      if (!message) return;
      update({ pipelineNotice: message });
      return;
    }
    case "processor.error": {
      finishForegroundActivity(snapshot.activityTurnId);
      const stages = deriveDegradedStages(snapshot.degradedStages, payload);
      const textFallback = requiresTextFallback(stages);
      update({
        error: String(payload.message ?? payload.error ?? "语音处理暂时失败"),
        degradedStages: stages,
        degradedNotice: degradedNotice(stages),
        textFallback,
        ...(stages.includes("tts") ? { state: "listening" as const } : {}),
      });
      if (textFallback && !snapshot.muted) {
        // Stop streaming the microphone into an ASR that cannot answer: left
        // running, the user keeps talking into a void with no feedback at all.
        voiceSessionController.setMuted(true);
      }
      const failedClientId = String(payload.client_message_id ?? payload.clientMessageId ?? "");
      const pending = failedClientId ? pendingTyped.get(failedClientId) : undefined;
      if (pending) dispatchVoiceRender({ id: userEntryId(undefined, failedClientId), role: "user", text: pending.text, final: false, pending: true, deliveryStatus: "failed", clientMessageId: failedClientId, createdAt: new Date().toISOString(), eventId: event.event_id });
      return;
    }
    case "processor.retry_scheduled":
      update({ transport: "reconnecting", error: String(payload.message ?? "正在重试语音处理…") });
      return;
    case "context.updated": {
      // Never optimistically show the requested model as live: the pin is a
      // statement about the next turn, and only an explicit confirmation may
      // move the model the UI presents as current (see deriveModelPin).
      // ``null`` means the event was not about the model at all (a context
      // snapshot, or a report with nothing to report): the existing pin -- which
      // may be absent -- stays exactly as it is.
      const pin = deriveModelPin(
        payload,
        event,
        snapshot.effectiveModelId ?? snapshot.modelId,
        snapshot.modelPin,
      );
      if (!pin) return;
      update({
        modelPin: pin,
        ...(pin.repointed && pin.effectiveModelId
          ? {
              effectiveModelId: pin.effectiveModelId,
              // 换模型会重新解析"能否关闭思考"：旧模型的"关不掉"提示对新模型不成立。
              // 服务端在 context.updated 之后才会补发新模型对应的 notice（若能表达关闭
              // 就不发），所以先清后设不会互相覆盖。
              pipelineNotice: null,
            }
          : {}),
      });
      return;
    }
    default:
      return;
  }
}

/** Row id of the live (still-speaking) assistant bubble of one turn. */
function handleRtviMessage(raw: string) {
  type RtviEnvelope = { label?: string; type?: string; data?: unknown };
  let payload: RtviEnvelope | null = null;
  try { payload = JSON.parse(raw) as RtviEnvelope; } catch { return; }
  if (!payload || payload.label !== RTVI_LABEL) return;
  const data = asRecord(payload.data) ?? {};
  if (payload.type === "server-message" && data.type === BROWSER_TTS_MESSAGE) {
    browserTTS?.accept(data);
    return;
  }
  // New durable/live event envelopes have appeared in all of these forms in
  // the wild: `data.event`, `server-message.data.event`, and a JSON-string
  // nested in `data`. Walk those wrappers, but leave observer messages (such
  // as `bot-output`) untouched for the legacy branch below.
  const candidate = findVoiceEventCandidate(data);
  const livePlayback = candidate &&
    String(candidate.delivery ?? "") === "live" &&
    isVoicePlaybackEventType(candidate.type);
  const candidateType = String(candidate?.type ?? "");
  const candidatePayload = asRecord(candidate?.payload) ?? {};
  const candidateTurnId = String(
    candidate?.turn_id ?? candidate?.turnId ?? candidatePayload.turn_id ?? candidatePayload.turnId ?? "",
  ).trim();
  const isLiveSentence = Boolean(livePlayback && isPlaybackSentenceEvent(candidateType));
  if (isLiveSentence) noteRealtimeDelivery(candidateType, "received", candidateTurnId || undefined);
  if (candidate && (
    ((candidate.event_id || candidate.eventId) && (candidate.event_seq !== undefined || candidate.eventSeq !== undefined))
    || livePlayback
  )) {
    const event = normalizeVoiceEvent({
      ...candidate,
      event_id: candidate.event_id ?? candidate.eventId ?? `live:${candidate.type}:${candidate.turn_id}:${String(candidatePayload.sentence_seq ?? "")}:${String(candidatePayload.live_event_id ?? "")}`,
      event_seq: candidate.event_seq ?? candidate.eventSeq ?? snapshot.lastEventSeq,
    });
    const expectedSession = snapshot.sessionIdRemote ?? connectingRemoteId;
    if (event?.session_id && expectedSession && event.session_id !== expectedSession) {
      if (isLiveSentence) noteRealtimeDelivery(candidateType, "dropped", candidateTurnId || undefined, "session_mismatch");
      return;
    }
    if (isLiveSentence && (!event || !candidateTurnId || !String(candidatePayload.text ?? "").trim()
      || !Number.isInteger(Number(candidatePayload.sentence_seq)) || Number(candidatePayload.sentence_seq) < 1)) {
      noteRealtimeDelivery(candidateType, "dropped", candidateTurnId || undefined, "malformed_sentence");
      return;
    }
    if (livePlayback && event) {
      processVoiceEvent(event, true);
      return;
    }
    if (event && !seenEventIds.has(event.event_id)) {
      seenEventIds.add(event.event_id);
      // 见 `advanceDurableCursor`：数据通道只带 worker 写的事件，控制面写的那些不在
      // 这条通道上，游标因此只能推进到**连续**的位置；有缺口就交给轮询补投。
      const advanced = advanceDurableCursor(snapshot.lastEventSeq, event.event_seq);
      if (advanced.cursor !== snapshot.lastEventSeq) {
        update({ lastEventSeq: advanced.cursor, sessionEpoch: event.session_epoch });
      }
      if (advanced.backfill) requestEventCatchUp();
      processVoiceEvent(event);
    }
    return;
  }
  const embeddedTask = data.task_event ?? data.taskEvent;
  const taskPayload =
    embeddedTask && typeof embeddedTask === "object"
      ? (embeddedTask as Record<string, unknown>)
      : data;
  const taskType = String(taskPayload.type ?? data.type ?? payload.type ?? "");
  if (isVoiceTaskEventType(taskType)) {
    const taskEventSeq = Number(taskPayload.event_seq ?? taskPayload.eventSeq ?? taskPayload.seq);
    applyTaskEvent({
      ...taskPayload,
      type: taskType,
      event_id: taskPayload.event_id ?? taskPayload.eventId,
      event_seq: Number.isFinite(taskEventSeq) ? taskEventSeq : undefined,
    });
    return;
  }
  // Some RTVI transports put observer messages inside a ``server-message``
  // envelope (`data.type` + optional `data.data`), while others send the
  // observer type at the top level. Normalize both shapes before handling the
  // low-latency transcription path.
  const nestedType = typeof data.type === "string" ? data.type : "";
  const observerTypes = new Set([
    "user-transcription",
    "user-stopped-speaking",
    "bot-llm-started",
    "bot-llm-text",
    "bot-llm-stopped",
    "bot-output",
    "bot-tts-text",
  ]);
  const observerType = observerTypes.has(nestedType)
    ? nestedType
    : String(payload.type ?? "");
  const observerData =
    observerTypes.has(nestedType) && data.data && typeof data.data === "object"
      ? (data.data as Record<string, unknown>)
      : data;
  switch (observerType) {
    case "user-transcription": {
      // RTVI's observer message is the low-latency path used by some STT
      // providers.  It used to update only the hidden snapshot field, so the
      // recognized words were absent from the conversation canvas until the
      // final durable event arrived.  Feed the same live row used by the
      // durable ``user.interim`` event; the final durable event still owns
      // identity and persistence, so this cannot create a second bubble.
      const legacyText = String(observerData.text ?? observerData.transcript ?? "").trim();
      localBargeIn?.transcription(legacyText,performance.now());
      const isFinal = observerData.final === true || observerData.is_final === true;
      activeUserTurnId = activeUserTurnId || createUuid();
      update({ interimUserText: isFinal ? "" : legacyText });
      if (!isFinal && legacyText) {
        const userLive = userTranscript.interim(legacyText);
        if (userLive) dispatchVoiceRender(userLive);
      }
      return;
    }
    case "user-stopped-speaking":
      markVoiceLatency({ stage: "userDone", source: "rtvi" });
      flushPendingUserFinal();
      return;
    case "bot-llm-started":
      markVoiceLatency({ stage: "llmStart", source: "rtvi" });
      flushPendingUserFinal();
      if (snapshot.state !== "speaking") update({ state: "thinking" });
      return;
    case "bot-llm-text":
      markVoiceLatency({ stage: "llmFirst", source: "rtvi" });
      return;
    case "bot-llm-stopped":
    case "server-message":
      return;
    case "bot-output":
      // Providers without the durable sentence ledger still deliver the
      // assistant text through RTVI. Render it immediately; sentence events,
      // when available, will update the same turn row with playback state.
      renderBotOutput(observerData);
      return;
    case "bot-tts-text":
      // 排障旁路（后端 `bot_tts_enabled=False`），不参与渲染。
      return;
    default:
      // `metrics` / `bot-ready` carry nothing the captions need.
      return;
  }
}

/**
 * 测试与排障入口：把一条 RTVI 原始报文喂给控制器。
 *
 * 数据通道上走的就是这条路径（`dataChannel.onmessage` → `handleRtviMessage`）。以前这条
 * 函数是模块私有的，于是"bot-output 进来之后字幕状态如何变化"这件事只能靠真机麦克风验证；
 * 这里把它暴露出来，让单测能在 jsdom 里喂真实报文格式跑完整链路。
 */
export function ingestVoiceRtviMessage(raw: string): void {
  handleRtviMessage(raw);
}

function emit() { for (const listener of listeners) listener(); }
function update(patch: Partial<VoiceSessionSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  setAudioPlaybackActive(voicePlaybackActivity, ["connecting", "connected", "reconnecting"].includes(snapshot.transport));
  if (patch.lastEventSeq !== undefined && snapshot.sessionId) {
    try { localStorage.setItem(`learngraph.voice.cursor.${snapshot.sessionId}`, JSON.stringify({ seq: snapshot.lastEventSeq, epoch: snapshot.sessionEpoch })); } catch { /* optional */ }
  }
  emit();
}
function readVoiceCursor(sessionId: string): { seq: number; epoch: number } {
  try { const value = JSON.parse(localStorage.getItem(`learngraph.voice.cursor.${sessionId}`) || "null"); return { seq: Number(value?.seq || 0), epoch: Number(value?.epoch || 0) }; } catch { return { seq: 0, epoch: 0 }; }
}
function readLimit(): ThinkingLimit {
  try { const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null")?.thinkingLimit; return ["off", "low", "medium", "high", "xhigh", "max"].includes(value) ? value : "high"; } catch { return "high"; }
}
function readVoicePreferences(): Record<string, unknown> {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
function persistVoicePreferences(patch: Record<string, unknown>) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readVoicePreferences(), ...patch })); } catch { /* storage is optional */ }
}
function persistLimit(value: ThinkingLimit) { persistVoicePreferences({ thinkingLimit: value }); }
let pendingInitialLowLatencyMode: boolean | undefined;

/**
 * Turn a `getUserMedia` rejection into something the user can act on.
 *
 * The browser's own text ("Permission denied") says what happened but not what
 * to do next, and the call cannot recover on its own: this page only re-asks for
 * the microphone when the user asks it to (auto-dial runs once per session), so
 * the wording has to name the retry. Returns null for errors this mapping does
 * not know, which then fall through to the browser's message.
 */
function describeMicrophoneError(error: unknown): string | null {
  if (!(error instanceof DOMException)) return null;
  switch (error.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return "浏览器阻止了麦克风。请点地址栏的权限图标允许麦克风，然后点「重试连接」。";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "没有找到麦克风设备。接上麦克风后点「重试连接」。";
    case "NotReadableError":
    case "TrackStartError":
      return "麦克风被其它程序占用了。关掉占用它的程序后点「重试连接」。";
    case "OverconstrainedError":
      return "当前麦克风不满足通话要求。换一个输入设备后点「重试连接」。";
    default:
      return null;
  }
}

function describeVoiceApiError(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 404) return null;
  const url = error.url || "";
  if (/\/voice\/sessions\/[^/]+\/api\/offer(?:\?|$)/.test(url)) {
    return "SmallWebRTC 信令接口返回 404：当前后端没有挂载语音 offer 路由。请确认后端使用了 voice 依赖并已重启，且前端代理指向同一个后端。";
  }
  if (/\/voice\/sessions(?:\/|\?|$)/.test(url)) {
    return "语音 API 路由返回 404：前端请求没有到达当前 LearnGraph 后端，请检查 Vite/API 代理地址或后端版本。";
  }
  return "语音连接接口返回 404：请检查前端 API 地址和后端部署版本。";
}

function isRuntimeOwnerConflict(error: unknown): boolean {
  if (error instanceof VoiceSocketError) return error.code === "voice_runtime_owned_elsewhere";
  return (
    error instanceof ApiError &&
    (error.code === "voice_runtime_owned_elsewhere" ||
      (error.status === 409 && /runtime.*owner/i.test(error.message)))
  );
}
function cleanupAudioTransport() {
  browserTTS?.close();
  browserTTS = null;
  voiceSocket?.close();
  voiceSocket = null;
  localBargeIn?.reset('disconnect'); localBargeIn = null;
  if(remoteAudio)remoteAudio.muted=Boolean(snapshot.conversationPolicy?.quiet || snapshot.conversationPolicy?.mode === "display");
  window.dispatchEvent(new CustomEvent('learngraph:voice-playback-gate',{detail:{muted:false,reason:'disconnect',at:performance.now()}}));
  if(localBargeTimer!==null)window.clearInterval(localBargeTimer);
  localBargeTimer=null;
  stopTaskPolling();
  if (iceRecoveryTimer !== null) window.clearTimeout(iceRecoveryTimer);
  iceRecoveryTimer = null;
  if (peerConnection) {
    peerConnection.ontrack = null;
    peerConnection.onicecandidate = null;
    peerConnection.onconnectionstatechange = null;
    peerConnection.oniceconnectionstatechange = null;
  }
  stopBotAudioLevelMonitor();
  stopUserAudioLevelMonitor();
  // A pending reconnect timer must not survive a teardown: it would resurrect a
  // session the user already hung up.
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopEventPolling();
  if (dataChannel) {
    dataChannel.onopen = null;
    dataChannel.onmessage = null;
    dataChannel.close();
    dataChannel = null;
  }
  localNoiseInput?.close();
  localNoiseInput = null;
  rawMicrophoneStream?.getTracks().forEach((track) => track.stop());
  rawMicrophoneStream = null;
  localStream?.getTracks().forEach((track) => track.stop());
  localStream = null;
  resetVoiceNoiseStatus();
  remoteAudioBlocked = false;
  // The remote <audio> element keeps playing if it is not explicitly released.
  if (remoteAudio) {
    try {
      remoteAudio.pause();
      remoteAudio.srcObject = null;
    } catch { /* element already detached */ }
    remoteAudio.remove();
    remoteAudio = null;
  }
  peerConnection?.close();
  peerConnection = null;
}

/**
 * Idempotent session teardown.
 *
 * `DELETE /voice/sessions/{id}` is what stops the worker: it cancels the
 * pipeline, closes the ASR/TTS websockets and releases the WebRTC tracks. It
 * must run exactly once per remote session; repeated disconnects and error
 * cleanup must not fire it twice, but a failure must not block local UI
 * teardown either.
 */
function closeRemoteSession(remoteId: string | null | undefined) {
  if (!remoteId || closedRemoteSession === remoteId) return;
  closedRemoteSession = remoteId;
  void apiClient.delete(`/voice/sessions/${remoteId}`).catch(() => undefined);
}

// Do not DELETE from `pagehide`: a reload is a reconnect, and terminating the
// logical session there would orphan its durable transcript, task links and
// results. Explicit `disconnect()` remains the teardown boundary; a closed tab
// also drops the WebRTC peer, which lets the runtime stop its own pipeline.

let audioContext: AudioContext | null = null;
let analyserTimer: number | null = null;
let userAudioContext: AudioContext | null = null;
let userAudioContextOwned = false;
let userAnalyserTimer: number | null = null;
let lastBotLoudAt = 0;
let botAudioLevel = 0;
let userAudioLevel = 0;
function playVoiceCue(frequency: number) {
  try { const Ctor = window.AudioContext; const ctx = new Ctor(); const osc = ctx.createOscillator(); const gain = ctx.createGain(); osc.frequency.value = frequency; gain.gain.setValueAtTime(0.045, ctx.currentTime); gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14); osc.connect(gain).connect(ctx.destination); void ctx.resume(); osc.start(); osc.stop(ctx.currentTime + 0.14); osc.onended = () => void ctx.close(); } catch { /* audio cue is best effort */ }
}

function publishAudioLevel() {
  const botActive = botAudioLevel > 0.01;
  const userActive = !snapshot.muted && userAudioLevel > 0.012;
  const audioSource: VoiceAudioSource = botActive ? "assistant" : userActive ? "user" : "idle";
  const audioLevel = botActive ? botAudioLevel : userActive ? userAudioLevel : 0;
  if (
    audioSource !== snapshot.audioSource ||
    Math.abs(audioLevel - snapshot.audioLevel) > 0.015
  ) update({ audioLevel, audioSource });
}

function stopBotAudioLevelMonitor() {
  if (analyserTimer !== null) {
    window.clearInterval(analyserTimer);
    analyserTimer = null;
  }
  void audioContext?.close().catch(() => undefined);
  audioContext = null;
  lastBotLoudAt = 0;
  botAudioLevel = 0;
  publishAudioLevel();
}

function stopUserAudioLevelMonitor() {
  if (userAnalyserTimer !== null) {
    window.clearInterval(userAnalyserTimer);
    userAnalyserTimer = null;
  }
  if (userAudioContextOwned) void userAudioContext?.close().catch(() => undefined);
  userAudioContext = null;
  userAudioContextOwned = false;
  userAudioLevel = 0;
  publishAudioLevel();
}

/**
 * 麦克风电平表。
 *
 * 这里**只**产出 UI 用的电平（波形/球），不再参与任何"用户是不是在说话"的判断：
 * 人声判定一律以服务端 VAD（Silero）+ 回合判定（Smart Turn）为准，即账本的
 * `user.started` 与 RTVI 的 `vad-user-stopped-speaking` / `user-stopped-speaking`。
 * 曾经在这里用 RMS 阈值猜"用户说完了"当兜底锚点，那是拿响度冒充 VAD。
 */
function startUserAudioLevelMonitor(stream: MediaStream, sharedContext?: AudioContext) {
  try {
    const Ctor = window.AudioContext;
    userAudioContext = sharedContext ?? new Ctor();
    userAudioContextOwned = !sharedContext;
    const analyser = userAudioContext.createAnalyser();
    analyser.fftSize = 512;
    userAudioContext.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    void userAudioContext.resume().catch(() => undefined);
    userAnalyserTimer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const value of samples) sum += value * value;
      const rms = Math.sqrt(sum / samples.length);
      userAudioLevel = snapshot.muted ? 0 : Math.min(1, rms * 18);
      publishAudioLevel();
    }, 70);
  } catch {
    // The call itself remains usable when Web Audio metering is unavailable.
  }
}

/**
 * Derives "导师正在说话" from the bot's own audio energy.
 *
 * The pipeline's RTVI stream does not carry `bot-started-speaking` /
 * `bot-stopped-speaking` in this topology (the output transport pushes those
 * frames past the observer), so the orb would never leave "listening" and the
 * barge-in button would never appear. Measuring the remote track is both
 * truthful and independent of that gap: `bot-llm-started` still drives
 * "thinking", and real audible output drives "speaking".
 */
function startBotAudioLevelMonitor(stream: MediaStream) {
  try {
    const Ctor = window.AudioContext;
    audioContext = new Ctor();
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 1024;
    audioContext.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    void audioContext.resume().catch(() => undefined);
    analyserTimer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const value of samples) sum += value * value;
      const rms = Math.sqrt(sum / samples.length);
      botAudioLevel = Math.min(1, rms * 18);
      publishAudioLevel();
      const now = Date.now();
      if (rms > 0.01) {
        lastBotLoudAt = now;
        // 这里**不再**打 `botSpeaking` 延迟锚点：远端音频能量只是"响不响"，它没有
        // 回合语义，一旦落在"服务端已收尾、浏览器还在播缓冲"的空档，就会凭空开出
        // 一轮"导师出声 0 ms / 整屏等待"的幻影轮。延迟面板的"导师出声"改用账本
        // `assistant.sentence.playback_started`（带 turn 语义，见那里的注释）。
        if (snapshot.transport === "connected" && snapshot.state !== "speaking") {
          update({ state: "speaking" });
        }
      } else if (snapshot.state === "speaking" && now - lastBotLoudAt > 450) {
        update({ state: snapshot.foregroundActivity !== "idle" ? "thinking" : "listening" });
      }
    }, 100);
  } catch {
    // Level metering is best effort; captions and transcripts do not depend on it.
  }
}

/**
 * Mute stays local by design (A6 follow-up): the browser track is disabled and
 * the pipeline is never told, so no extra data-channel topic is needed.
 */
function applyMutedToLocalStream() {
  voiceSocket?.setMuted(snapshot.muted);
  rawMicrophoneStream?.getAudioTracks().forEach((track) => {
    track.enabled = !snapshot.muted;
  });
  localStream?.getAudioTracks().forEach((track) => {
    track.enabled = !snapshot.muted;
  });
  if (snapshot.muted) {
    userAudioLevel = 0;
    publishAudioLevel();
  }
}

export const voiceSessionController = {
  getSnapshot: () => snapshot,
  subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
  open(workspaceId: string, sessionId: string, modelId?: string | null, providerId?: string | null) {
    const same = snapshot.workspaceId === workspaceId && snapshot.sessionId === sessionId;
    if (!same) {
      if (snapshot.sessionId) voiceSessionController.disconnect({ preserveLatency: false });
      else invalidateVoiceConnection();
      playbackTranscript.reset();
      userTranscript.reset();
      resetTranscriptState();
      pendingTyped.clear();
      taskState = emptyVoiceTaskState();
      syncTaskState();
      const cached = sessionCache.get(`${workspaceId}:${sessionId}`);
      const cursor = readVoiceCursor(sessionId);
      const persistedRemote = readPersistedRemoteSession(workspaceId, sessionId);
      update(cached ? { ...cached, sessionIdRemote: cached.sessionIdRemote ?? persistedRemote, state: cached.state === "closed" ? "ready" : cached.state, modelId: modelId ?? cached.modelId, providerId: providerId ?? cached.providerId, lastEventSeq: Math.max(cached.lastEventSeq, cursor.seq), sessionEpoch: Math.max(cached.sessionEpoch, cursor.epoch) } : { ...defaultSnapshot, workspaceId, sessionId, sessionIdRemote: persistedRemote, modelId: modelId ?? null, providerId: providerId ?? null, thinkingLimit: readLimit(), state: "ready", lastEventSeq: cursor.seq, sessionEpoch: cursor.epoch });
      if (cached?.tasks?.length) {
        taskState = mergeVoiceTaskSnapshots(
          taskState,
          cached.tasks.map((task) => ({ ...task, task_id: task.taskId })),
        );
        syncTaskState();
      }
    }
    else if (snapshot.state === "closed") update({ state: "ready", modelId: modelId ?? snapshot.modelId, providerId: providerId ?? snapshot.providerId });
    else if (modelId !== undefined || providerId !== undefined) {
      const nextModel = modelId ?? snapshot.modelId;
      const nextProvider = providerId ?? snapshot.providerId;
      const changed = nextModel !== snapshot.modelId || nextProvider !== snapshot.providerId;
      update({ modelId: nextModel, providerId: nextProvider });
      if (snapshot.sessionIdRemote && snapshot.transport === "connected" && changed) {
        const current = captureVoiceOwner();
        void apiClient.patch(`/voice/sessions/${snapshot.sessionIdRemote}/model`, { model_id: nextModel, provider_id: nextProvider })
          .catch((error) => {
            if (current() && snapshot.modelId === nextModel && snapshot.providerId === nextProvider) {
              update({ error: error instanceof Error ? `模型切换失败：${error.message}` : "模型切换失败" });
            }
          });
      }
    }
    if (!same) {
      pendingInitialLowLatencyMode = undefined;
      update({ lowLatencyMode: false, lowLatencySaving: false });
    }
    void loadVoiceCapabilities();
  },
  setThinkingLimit(value: ThinkingLimit) { persistLimit(value); update({ thinkingLimit: value }); },
  async setWebSearchEnabled(enabled: boolean) {
    if (!snapshot.sessionIdRemote || snapshot.transport !== "connected") return;
    try {
      await apiClient.patch(`/voice/sessions/${snapshot.sessionIdRemote}/preferences`, { web_search_enabled: enabled });
    } catch {
      // Ignore transient preference sync failures; the next turn or reconnect will resync.
    }
  },
  async setLowLatencyMode(enabled: boolean) {
    if (snapshot.lowLatencySaving || snapshot.transport === 'connecting') return;
    const current = captureVoiceOwner();
    update({ lowLatencySaving: true });
    try {
      if (snapshot.sessionIdRemote) {
        await apiClient.patch(`/voice/sessions/${snapshot.sessionIdRemote}/preferences`, { low_latency_mode: enabled });
      } else {
        pendingInitialLowLatencyMode = enabled;
      }
      if (!current()) return;
      update({
        lowLatencyMode: enabled, lowLatencySaving: false,
        error: snapshot.error?.startsWith("低延迟模式保存失败") ? null : snapshot.error,
      });
    } catch (error) {
      if (current()) update({
        lowLatencySaving: false,
        error: error instanceof Error ? `低延迟模式保存失败：${error.message}` : "低延迟模式保存失败",
      });
    }
  },
  setMuted(value: boolean) { update({ muted: value }); applyMutedToLocalStream(); },
  /**
   * Start the tutor's audio after the browser blocked it.
   *
   * Must be called from a user gesture (the "恢复声音" button): the autoplay
   * policy only allows `play()` without one before any sound has been played,
   * and re-issuing it outside a gesture would fail exactly as it did on `ontrack`.
   */
  async resumeRemoteAudio(): Promise<boolean> {
    const player = browserTTS;
    if (player) {
      try {
        await player.resume();
        if (browserTTS !== player) return false;
        if (voiceSocket && !await voiceSocket.resume()) return false;
        if (browserTTS !== player) return false;
        update({ playbackBlocked: false });
        return true;
      } catch { return false; }
    }
    if (voiceSocket && !await voiceSocket.resume()) return false;
    const audio = remoteAudio;
    const current = captureVoiceOwner();
    if (!audio) return false;
    try {
      await audio.play();
      if (!current() || remoteAudio !== audio) return false;
      remoteAudioBlocked = false;
      update({ playbackBlocked: false });
      return true;
    } catch {
      if (current() && remoteAudio === audio) {
        remoteAudioBlocked = true;
        update({ playbackBlocked: true });
      }
      return false;
    }
  },
  async connect() {
    if (!snapshot.sessionId || snapshot.transport === "connecting" || snapshot.transport === "connected") return;
    // Lock and establish ownership BEFORE the first await (including discovery).
    invalidateVoiceConnection();
    cleanupAudioTransport();
    const generation = connectionGeneration;
    const { workspaceId, sessionId } = snapshot;
    const connectionController = new AbortController();
    abortController = connectionController;
    const current = () => generation === connectionGeneration
      && !connectionController.signal.aborted
      && workspaceId === snapshot.workspaceId && sessionId === snapshot.sessionId;
    const checkCurrent = () => {
      if (!current()) throw new DOMException("Connection superseded", "AbortError");
    };
    let remoteId: string | null = snapshot.sessionIdRemote;
    let remoteCloseRequested = false;
    const closeOwnedRemote = (abandoned = false) => {
      if (!remoteId || remoteCloseRequested) return;
      remoteCloseRequested = true;
      // A newer call can reuse an active server session after DELETE failed.
      if (abandoned && (snapshot.sessionIdRemote === remoteId || connectingRemoteId === remoteId)) return;
      closeRemoteSession(remoteId);
    };
    connectingRemoteCloser = () => closeOwnedRemote();
    let ownedPeer: RTCPeerConnection | null = null;
    let ownedSocket: VoiceSocketTransport | null = null;
    let ownedStream: MediaStream | null = null;
    let ownedNoiseInput: VoiceNoiseInput | null = null;
    const releaseOwned = () => {
      ownedSocket?.close();
      ownedNoiseInput?.close();
      ownedStream?.getTracks().forEach((track) => track.stop());
      if (ownedPeer) {
        ownedPeer.ontrack = null;
        ownedPeer.onicecandidate = null;
        ownedPeer.onconnectionstatechange = null;
        ownedPeer.oniceconnectionstatechange = null;
        ownedPeer.close();
      }
    };
    update({ transport: "connecting", state: "ready", error: null, pipelineNotice: null });
    let preferredTTS: VoiceTTSSettings;
    try {
      preferredTTS = await loadVoiceTTS(workspaceId, connectionController.signal);
    } catch {
      if (current()) {
        connectingRemoteCloser = null;
        update({ transport: "error", state: "error", error: "无法读取语音合成设置，请重试。", textFallback: true });
      }
      return;
    }
    if (!current()) return;
    let ttsEngine = preferredTTS.engine;
    await loadVoiceCapabilities(true, ttsEngine);
    if (!current()) return;
    if (snapshot.capabilitiesLoaded && snapshot.voiceProviderReady === false) {
      connectingRemoteCloser = null;
      const reason = snapshot.voiceProviderReason || "ASR、TTS 或语音模型 Provider 未配置";
      update({ transport: "error", state: "error", error: `语音服务未就绪：${reason}`, degradedNotice: `语音服务未就绪：${reason}`, textFallback: true });
      return;
    }
    let reconnectingExistingSession = Boolean(snapshot.sessionIdRemote);
    if (!reconnectingExistingSession) {
      update({ lastEventSeq: 0, sessionEpoch: 0 });
      pendingUserFinal = "";
      activeUserTurnId = "";
      playbackTranscript.reset();
      userTranscript.reset();
      resetTranscriptState();
      resetTaskState();
      durableEventCount = 0;
      closedRemoteSession = null;
      // 延迟面板按"每次通话"清空：上一通电话的耗时数字对新会话没有意义。
      resetVoiceLatency();
    }
    update({ transport: "connecting", state: "ready", latencyCallEnded: false, error: null, interimUserText: "", streamingAssistantText: "", audioLevel: 0, audioSource: "idle", playbackBlocked: false });
    try {
      const sendBrowserTTSReceipt = (receipt: BrowserSpeechReceipt) => {
        if (current()) sendRtvi({ type: "client-message", data: { t: BROWSER_TTS_RECEIPT, d: receipt } });
      };
      if (ttsEngine === "browser-kokoro") {
        try {
          if (typeof AudioContext !== "function") throw new Error("当前浏览器不支持 Web Audio");
          browserTTS = new BrowserTTSPlayback(preferredTTS, sendBrowserTTSReceipt);
          browserTTS.setMuted(Boolean(snapshot.conversationPolicy?.quiet || snapshot.conversationPolicy?.mode === "display"));
          void browserTTS.resume().catch(() => undefined);
          update({ pipelineNotice: "正在准备本地语音模型，首次可能需要下载…" });
          await warmKokoro(preferredTTS);
          checkCurrent();
          update({ pipelineNotice: null });
        } catch (error) {
          checkCurrent();
          if (!systemVoiceSupported()) throw error;
          browserTTS?.close();
          browserTTS = null;
          ttsEngine = "browser-native";
          update({ pipelineNotice: "本地语音模型不可用，本次已切换到系统语音。" });
        }
      }
      if (ttsEngine === "browser-native") {
        if (!systemVoiceSupported()) throw new Error("当前浏览器不支持系统语音，请在语音设置中选择其他引擎。");
        browserTTS = new BrowserTTSPlayback({ ...preferredTTS, engine: ttsEngine }, sendBrowserTTSReceipt);
        browserTTS.setMuted(Boolean(snapshot.conversationPolicy?.quiet || snapshot.conversationPolicy?.mode === "display"));
      }
      // The endpoint is intentionally explicit: until the backend voice contract
      // is deployed, the UI reports the unavailable service instead of faking a call.
      const path = import.meta.env.VITE_VOICE_SESSION_PATH || "/voice/sessions";
      const environmentPromise = resolveVoiceEnvironment(connectionController.signal);
      // Reconnect the existing durable voice session so its event cursor and
      // unfinished turn survive WebRTC renegotiation.  A fresh session is only
      // created for the first connection.
      const createSession = () => apiClient.post<{ id?: string; session_id?: string; sessionId?: string; low_latency_mode?: boolean; runtime_ready?: boolean; signaling_url?: string | null; websocket_url?: string | null; reason?: string; session_epoch?: number; tasks?: Array<Record<string, unknown>>; results?: Array<Record<string, unknown>> }>(path, { session_id: snapshot.sessionId, response_locale: getLocale(), thinking_limit: snapshot.thinkingLimit, low_latency_mode: pendingInitialLowLatencyMode, model_id: snapshot.modelId, provider_id: snapshot.providerId, after_event_seq: snapshot.lastEventSeq, last_event_seq: snapshot.lastEventSeq, client_environment: initialVoiceEnvironment() }, { signal: connectionController.signal });
      let result;
      if (snapshot.sessionIdRemote) {
        try {
          result = await apiClient.get<{ id?: string; session_id?: string; sessionId?: string; low_latency_mode?: boolean; runtime_ready?: boolean; signaling_url?: string | null; websocket_url?: string | null; reason?: string; session_epoch?: number; tasks?: Array<Record<string, unknown>>; results?: Array<Record<string, unknown>> }>(`/voice/sessions/${snapshot.sessionIdRemote}`);
        } catch (error) {
          checkCurrent();
          if (!(error instanceof ApiError) || ![403, 404].includes(error.status)) throw error;
          forgetRemoteSession(snapshot.workspaceId, snapshot.sessionId);
          update({ sessionIdRemote: null, lastEventSeq: 0, sessionEpoch: 0 });
          remoteId = null;
          reconnectingExistingSession = false;
          pendingUserFinal = "";
          activeUserTurnId = "";
          playbackTranscript.reset();
          userTranscript.reset();
          resetTranscriptState();
          resetTaskState();
          durableEventCount = 0;
          resetVoiceLatency();
          result = await createSession();
        }
      } else {
        result = await createSession();
      }
      remoteId = result?.id || result?.session_id || result?.sessionId || null;
      if (!current()) {
        if (!reconnectingExistingSession) closeOwnedRemote(true);
        return;
      }
      connectingRemoteId = remoteId;
      pendingInitialLowLatencyMode = undefined;
      update({ lowLatencyMode: result?.low_latency_mode === true });
      if (remoteId) persistRemoteSession(workspaceId, sessionId, remoteId);
      const environmentSessionId = remoteId;
      void environmentPromise.then(async (environment) => {
        if (!current() || !environmentSessionId) return;
        await apiClient.patch(`/voice/sessions/${environmentSessionId}/environment`, environment, { signal: connectionController.signal });
      }).catch((error) => {
        if (current()) console.warn("语音位置更新失败；默认天气将要求指定城市。", error instanceof Error ? error.name : "request_failed");
      });
      if (Array.isArray(result?.tasks)) {
        taskState = mergeVoiceTaskSnapshots(taskState, result.tasks);
        syncTaskState();
      }
      if (Array.isArray(result?.results)) {
        taskState = mergeVoiceTaskResults(taskState, result.results);
        syncTaskState();
      }
      if (result?.runtime_ready !== true) {
        setVoiceSessionActive(snapshot.workspaceId, snapshot.sessionId, false);
        const error = result?.reason === "voice_runtime_dependency_missing" ? "语音运行时依赖未安装，请安装 LearnGraph 的 voice 依赖后重启后端。" : "语音会话已创建，但内置 SmallWebRTC 运行时尚未就绪。";
        update({ transport: "error", state: "error", sessionIdRemote: remoteId, signalingUrl: result?.signaling_url || null, error });
        // A session created here can never be used: leaving it `active` would
        // keep a runner slot reserved for a call that will not happen.
        forgetRemoteSession(snapshot.workspaceId, snapshot.sessionId);
        closeRemoteSession(remoteId);
        return;
      }
      const configuredOfferPath = (result?.signaling_url || "").replace("{session_id}", remoteId || "");
      // The backend advertises its mounted API path (`/api/v1/...`), while
      // apiClient already prefixes relative requests with `/api/v1`. Strip
      // that prefix once to avoid posting to `/api/v1/api/v1/...`.
      const apiBase = apiClient.baseUrl.replace(/\/+$/, "");
      const offerPath = configuredOfferPath.startsWith(`${apiBase}/`)
        ? configuredOfferPath.slice(apiBase.length)
        : configuredOfferPath;
      const websocketPath = result?.websocket_url?.replace("{session_id}", remoteId || "");
      const useWebSocket = Boolean(websocketPath) && import.meta.env.VITE_VOICE_TRANSPORT !== "webrtc";
      if (!navigator.mediaDevices?.getUserMedia || (!useWebSocket && (!offerPath || typeof RTCPeerConnection === "undefined"))) {
        throw new Error("当前浏览器或内置语音运行时不支持实时音频连接。");
      }
      let pc: RTCPeerConnection | null = null;
      let negotiated = false;
      let remotePcId: string | null = null;
      let flushIceCandidates = () => {};
      let handleTransportDrop = () => {};
      if (!useWebSocket) {
        // Deployment-wide ICE servers (STUN/TURN) from the instance administrator.
        // Resolved before the peer connection exists; failures degrade to an empty
        // list so a broken relay cannot stop a call that could still go direct.
        const iceServers = await loadIceServers();
        checkCurrent();
        pc = new RTCPeerConnection({ iceServers });
        const rtc = pc;
        ownedPeer = pc;
        peerConnection = pc;
        iceRestartAttempted = false;
        handleTransportDrop = () => {
          if (!current() || peerConnection !== rtc) return;
          const state = rtc.connectionState;
          const iceState = rtc.iceConnectionState;
          const broken = state === "failed" || state === "disconnected" || iceState === "failed" || iceState === "disconnected";
          const recovered = !broken && (state === "connected" || iceState === "connected" || iceState === "completed");
          if (recovered) {
            if (iceRecoveryTimer !== null) window.clearTimeout(iceRecoveryTimer);
            iceRecoveryTimer = null;
            if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
            reconnectTimer = null;
            iceRestartAttempted = false;
            if (negotiated) {
              reconnectAttempt = 0;
              if (snapshot.transport === "reconnecting") update({ transport: "connected", state: "listening", error: null });
              startEventPolling();
              startTaskPolling();
            }
            return;
          }
          if (!broken) return;
          stopEventPolling();
          stopTaskPolling();
          if (state === "failed" || iceState === "failed") {
            if (iceRecoveryTimer !== null) window.clearTimeout(iceRecoveryTimer);
            iceRecoveryTimer = null;
            scheduleReconnect();
            return;
          }
          // Give a transient disconnect time to recover; restartIce alone does
          // not negotiate an offer, so always retain a bounded full-reoffer path.
          if (iceRecoveryTimer !== null) return;
          update({ transport: "reconnecting", error: "网络抖动，正在尝试恢复语音连接…" });
          if (!iceRestartAttempted) {
            iceRestartAttempted = true;
            try { rtc.restartIce(); } catch { /* bounded re-offer below */ }
          }
          iceRecoveryTimer = window.setTimeout(() => {
            iceRecoveryTimer = null;
            if (current() && peerConnection === rtc) scheduleReconnect();
          }, 5000);
        };
        pc.onconnectionstatechange = handleTransportDrop;
        pc.oniceconnectionstatechange = handleTransportDrop;
        // RTVI data channel. It must exist before the offer so the SDP carries the
        // m-line; the backend drops every message when the client never opens one
        // (it warns "Data channel not established within 10s"). Opening it is what
        // turns the call from a black box into a captioned, text-drivable session:
        // the bot broadcasts user/assistant transcripts here and accepts typed
        // turns (`send-text`) and custom control messages.
        const channel = pc.createDataChannel("chat");
        dataChannel = channel;
        channel.onopen = () => {
          if (!current() || dataChannel !== channel) return;
          sendRtvi({
            type: "client-ready",
            data: {
              version: RTVI_VERSION,
              about: { library: "learngraph-web", library_version: "1.0", platform: "browser" },
            },
          });
        };
        channel.onmessage = (event) => {
          if (current() && dataChannel === channel && typeof event.data === "string") handleRtviMessage(event.data);
        };
        // Trickle ICE：候选地址边收集边 PATCH 给后端 SmallWebRTC handler
        // （Pipecat 的 handle_patch_request）。必须在 setLocalDescription 之前
        // 挂上，否则会漏掉首批候选；在拿到 offer 响应里的 pc_id 之前先缓冲，
        // 避免 PATCH 打到尚未注册的 peer connection（后端会 404）。
        const pendingCandidates: VoiceIceCandidate[] = [];
        flushIceCandidates = () => {
          if (!remotePcId || pendingCandidates.length === 0) return;
          const candidates = pendingCandidates.splice(0, pendingCandidates.length);
          // 失败不致命：非 trickle 路径仍可依赖 SDP 内联候选建连。
          void apiClient
            .patch<unknown, { pc_id: string; candidates: VoiceIceCandidate[] }>(offerPath, {
              pc_id: remotePcId,
              candidates,
            })
            .catch((error) => {
              if (current() && isRuntimeOwnerConflict(error)) scheduleReconnect();
            });
        };
        pc.onicecandidate = (event) => {
          if (!current()) return;
          // 空 candidate 字符串是 RFC 8840 的 end-of-candidates 标记，
          // Pipecat 侧明确支持（映射为 aiortc 的 None）。
          pendingCandidates.push({
            candidate: event.candidate?.candidate ?? "",
            sdp_mid: event.candidate?.sdpMid ?? "0",
            sdp_mline_index: event.candidate?.sdpMLineIndex ?? 0,
          });
          flushIceCandidates();
        };
      }
      const rawStream = await navigator.mediaDevices.getUserMedia({ audio: {
        channelCount: { ideal: 1 }, sampleRate: { ideal: 48_000 },
        echoCancellation: true, noiseSuppression: true, autoGainControl: false,
      } });
      ownedStream = rawStream;
      checkCurrent();
      rawMicrophoneStream = rawStream;
      applyMutedToLocalStream();
      if(fastBargeInEnabled() || browserTTS){
        localBargeIn=new VoiceBargeIn((muted,reason)=>{
          if(!current())return;
          browserTTS?.setDucked(muted);
          if(remoteAudio)remoteAudio.muted=muted || Boolean(snapshot.conversationPolicy?.quiet || snapshot.conversationPolicy?.mode === "display");
          window.dispatchEvent(new CustomEvent('learngraph:voice-playback-gate',{detail:{muted,reason,at:performance.now()}}));
        });
        localBargeTimer=window.setInterval(()=>localBargeIn?.tick(performance.now()),50);
      }
      ownedNoiseInput = await createVoiceNoiseInput(rawStream, {
        signal: connectionController.signal,
        onStatus: (status) => { if (current()) setVoiceNoiseStatus(status); },
        onSpeech: localBargeIn ? evidence=>{
          if(current()&&!snapshot.muted)localBargeIn?.frame(evidence,performance.now(),browserTTS?.active || snapshot.state==='speaking'||botAudioLevel>0.01);
        } : undefined,
      });
      checkCurrent();
      localNoiseInput = ownedNoiseInput;
      const stream = ownedNoiseInput.stream;
      localStream = stream;
      applyMutedToLocalStream();
      startUserAudioLevelMonitor(stream, ownedNoiseInput.audioContext);
      const attachRemoteStream = (remoteStream: MediaStream) => {
        if (!current()) return;
        // Retain the element: releasing `srcObject` and pausing on teardown is
        // the only reliable way to stop the bot's audio when the PC closes.
        const audio = remoteAudio ?? new Audio();
        remoteAudio = audio;
        audio.muted = (localBargeIn?.muted ?? false) || Boolean(snapshot.conversationPolicy?.quiet || snapshot.conversationPolicy?.mode === "display");
        audio.autoplay = true;
        audio.srcObject = remoteStream;
        // Autoplay policy: a `play()` that rejects means the tutor's audio never
        // reaches the speakers, and no amount of retrying fixes it without a user
        // gesture. Surface it instead of swallowing it, and clear it when playback
        // does start (either from the gesture-triggered retry or a later frame).
        const markPlayback = (blocked: boolean) => {
          if (!current() || remoteAudio !== audio || browserTTS) return;
          if (remoteAudioBlocked === blocked) return;
          remoteAudioBlocked = blocked;
          update({ playbackBlocked: blocked });
        };
        audio.addEventListener("playing", () => markPlayback(false));
        void audio.play().then(() => markPlayback(false)).catch(() => markPlayback(true));
        startBotAudioLevelMonitor(remoteStream);
      };
      if (useWebSocket && websocketPath) {
        const socket = new VoiceSocketTransport(new AudioContext({ sampleRate: 48_000 }), {
          url: websocketPath, token: authStore.getAccessToken() || "",
          workspaceId, reconnecting: reconnectingExistingSession,
          ttsEngine: ttsEngine === "volcengine" ? undefined : ttsEngine,
          signal: connectionController.signal,
          onMessage: (message) => { if (current()) handleRtviMessage(JSON.stringify(message)); },
          onClose: () => {
            if (!current()) return;
            stopEventPolling();
            stopTaskPolling();
            scheduleReconnect();
          },
        });
        voiceSocket = ownedSocket = socket;
        await socket.connect();
        checkCurrent();
        socket.setMuted(snapshot.muted);
        if (!browserTTS) attachRemoteStream(socket.playbackStream);
        if (!await socket.resume() && current()) update({ playbackBlocked: true });
        await socket.startCapture(stream);
        checkCurrent();
        sendRtvi({
          type: "client-ready",
          data: { version: RTVI_VERSION, about: { library: "learngraph-web", library_version: "1.0", platform: "browser" } },
        });
      } else if (pc) {
        const rtc = pc;
        stream.getTracks().forEach((track) => rtc.addTrack(track, stream));
        rtc.ontrack = (event) => {
          if (current() && peerConnection === rtc && event.streams[0]) attachRemoteStream(event.streams[0]);
        };
        const offer = await pc.createOffer();
        checkCurrent();
        await pc.setLocalDescription(offer);
        checkCurrent();
        const answer = await apiClient.post<{ sdp: string; type: RTCSdpType; pc_id?: string }>(offerPath, { sdp: offer.sdp, type: offer.type, request_data: { voice_session_id: remoteId, reconnecting: reconnectingExistingSession, ...(ttsEngine !== "volcengine" && { tts_engine: ttsEngine }) } }, { signal: connectionController.signal });
        checkCurrent();
        await pc.setRemoteDescription(answer);
        checkCurrent();
        negotiated = true;
        remotePcId = answer?.pc_id ?? null;
        flushIceCandidates();
      }
      if (browserTTS?.blocked) update({ playbackBlocked: true });
      connectingRemoteId = null;
      connectingRemoteCloser = null;
      if (remoteId) setVoiceSessionActive(snapshot.workspaceId, snapshot.sessionId, true);
      // A page reload cannot keep the peer connection, but the call itself is
      // still standing on the server: remember it so the reloaded page can offer
      // "回到通话中" instead of silently dropping the user out of the session.
      markVoiceSessionResumable(snapshot.workspaceId, snapshot.sessionId);
      reconnectAttempt = 0;
      update({
        transport: "connected", state: "listening", sessionIdRemote: remoteId,
        signalingUrl: result?.signaling_url || null,
        sessionEpoch: Number(result?.session_epoch ?? snapshot.sessionEpoch),
        // A fresh connection re-resolves the provider, so whatever was pinned
        // while the call was down is now in force and no longer "pending".
        effectiveModelId:
          ((result as { model_id?: string | null } | undefined)?.model_id ??
            snapshot.modelId),
        modelPin: null,
      });
      // Recover the authoritative transcript (refresh / reconnect) and then
      // catch up on durable events emitted while the channel was down.
      if (remoteId) {
        void recoverVoiceSessionState().then(() => {
          if (current()) return Promise.all([pollVoiceEvents(), pollVoiceTasks()]);
        });
        startEventPolling();
        startTaskPolling();
      }
      handleTransportDrop();
      playVoiceCue(880);
    } catch (error) {
      if (!current()) {
        releaseOwned();
        if (remoteId && !reconnectingExistingSession) closeOwnedRemote(true);
        return;
      }
      invalidateVoiceConnection();
      connectingRemoteId = null;
      connectingRemoteCloser = null;
      cleanupAudioTransport();
      if (remoteId && !reconnectingExistingSession) {
        forgetRemoteSession(snapshot.workspaceId, snapshot.sessionId);
        closeOwnedRemote();
      }
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (isRuntimeOwnerConflict(error)) {
        update({
          transport: "reconnecting",
          state: "ready",
          error: "语音运行时正在由其它实例接管，稍后自动重试…",
        });
        scheduleReconnect();
        return;
      }
      const isNonRetryableVoiceError =
        Boolean(describeMicrophoneError(error)) ||
        (error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 429) ||
        (error instanceof VoiceSocketError &&
          ["unauthorized", "invalid_start"].includes(error.code));
      if (!isNonRetryableVoiceError && (reconnectAttempt > 0 || reconnectingExistingSession)) {
        scheduleReconnect();
        return;
      }
      const message = describeMicrophoneError(error) ?? describeVoiceApiError(error) ?? (error instanceof Error ? error.message : "语音连接失败");
      update({ transport: "error", state: "error", error: message });
    }
  },
  disconnect({ preserveLatency = true }: { preserveLatency?: boolean } = {}) {
    update({ lowLatencySaving: false });
    const remote = snapshot.sessionIdRemote ?? connectingRemoteId;
    const pendingRemote = connectingRemoteId;
    const closePendingRemote = connectingRemoteCloser;
    connectingRemoteCloser = null;
    closePendingRemote?.();
    const wasConnected = ["connected", "connecting", "reconnecting"].includes(snapshot.transport);
    const latencyCallEnded = preserveLatency && Boolean(snapshot.latencyCallEnded || remote || snapshot.transport === "connected" || snapshot.transport === "reconnecting");
    invalidateVoiceConnection();
    connectingRemoteId = null;
    reconnectAttempt = 0;
    pendingUserFinal = "";
    activeUserTurnId = "";
    if (!preserveLatency) resetVoiceLatency();
    for (const clientId of Array.from(typedAcceptTimers.keys())) {
      const pending = pendingTyped.get(clientId);
      if (pending) dispatchVoiceRender({ id: userEntryId(undefined, clientId), role: "user", text: pending.text, final: false, pending: true, deliveryStatus: "failed", clientMessageId: clientId, createdAt: new Date().toISOString() });
      clearTypedAcceptTimer(clientId);
    }
    cleanupAudioTransport();
    cancellingTaskIds.clear();
    busyTaskIds.clear();
    forgetRemoteSession(snapshot.workspaceId, snapshot.sessionId);
    closeRemoteSession(remote);
    if (pendingRemote !== remote) closeRemoteSession(pendingRemote);
    setVoiceSessionActive(snapshot.workspaceId, snapshot.sessionId, false);
    clearVoiceSessionResumable(snapshot.workspaceId, snapshot.sessionId);
    const next = { ...snapshot, latencyCallEnded, foregroundActivity: "idle" as const, activityTurnId: null, transport: "idle" as const, state: "closed" as const, sessionIdRemote: null, signalingUrl: null, muted: false, playbackBlocked: false, interimUserText: "", streamingAssistantText: "", audioLevel: 0, audioSource: "idle" as const, busyTaskIds: [] };
    sessionCache.set(`${snapshot.workspaceId}:${snapshot.sessionId}`, next);
    update(next);
    if (wasConnected) playVoiceCue(440);
  },
  async interrupt() {
    browserTTS?.interrupt();
    voiceSocket?.clearPlayback(true);
    // Durable first: the interrupt must reach the worker even when this page is
    // the one that lost its data channel. The RTVI path stays as a faster copy
    // on the same pipeline (identical to an automatic barge-in).
    const remote = snapshot.sessionIdRemote;
    const current = captureVoiceOwner();
    let delivered = false;
    if (remote) {
      try { await apiClient.post(`/voice/sessions/${remote}/interrupt`, {}); delivered = true; }
      catch (error) { if (current()) update({ error: error instanceof Error ? error.message : "语音打断失败" }); }
    }
    if (!current()) return false;
    if (sendRtvi({ type: "client-message", data: { t: VOICE_INTERRUPT_MESSAGE, d: null } })) delivered = true;
    if (delivered) {
      finishForegroundActivity(snapshot.activityTurnId);
      update({ state: "ready" });
    }
    return delivered;
  },
  /**
   * Submits typed text as a real voice turn.
   *
   * The pipeline's `send-text` handler appends the message to the same LLM
   * context the ASR transcript feeds and runs the same turn, so typing while in
   * voice mode is not a second, parallel chat request — it is the same turn
   * semantics as speaking.
   */
  sendText(text: string, existingClientMessageId?: string): boolean {
    const content = text.trim();
    if (!content) return false;
    voiceSocket?.clearPlayback(true);
    const clientMessageId = existingClientMessageId || createUuid();
    // Announce the idempotency key first, on the same ordered channel: the
    // worker needs it to attach to the turn `persistAcceptedTurn` is about to
    // create (otherwise one typed utterance becomes the client's turn plus a
    // worker-opened one -- two rows, two bubbles).
    sendRtvi({
      type: "client-message",
      data: {
        t: VOICE_TYPED_TURN_MESSAGE,
        d: { client_message_id: clientMessageId, text: content },
      },
    });
    if (!sendRtvi({
      type: "send-text",
      data: { content, client_message_id: clientMessageId, options: { run_immediately: true, audio_response: true } },
    })) {
      update({ error: "语音通道尚未就绪，请先连接语音导师。" });
      return false;
    }
    pendingTyped.set(clientMessageId, { text: content });
    // 打字回合也参与延迟统计：起点是"发送"这一刻（照 demo 的 text 轮），
    // 后续环节与语音轮共用同一条链路。
    markVoiceLatency({ stage: "userDone", source: "typed", kind: "text" });
    // Create the durable idempotent turn record up front.  The worker attaches
    // to this same turn (it is idempotent on `client_message_id`), so a typed
    // message can never become two turns.
    persistAcceptedTurn(content, clientMessageId);
    // Show a speculative pending bubble. It is promoted to authoritative when
    // the durable `turn.accepted` event echoes this idempotency key, and marked
    // failed (with a retry that reuses the same key) if that never arrives.
    dispatchVoiceRender(userTranscript.startTyped(clientMessageId, content));
    armTypedAcceptTimer(clientMessageId);
    return true;
  },
  retryText(clientMessageId: string): boolean {
    const pending = pendingTyped.get(clientMessageId);
    return pending ? voiceSessionController.sendText(pending.text, clientMessageId) : false;
  },
  /**
   * Legacy entry point kept for callers that only have text.
   *
   * It used to POST `/voice/sessions/{id}/turns`, which starts a *separate*
   * detached ChatService agent turn: the pipeline answered the audio turn while
   * the HTTP path answered the text turn, i.e. two answers for one utterance.
   * Everything now goes through the single RTVI channel the pipeline owns.
   */
  async sendTurn(text: string, _role: VoiceTranscriptRole = "user") {
    return voiceSessionController.sendText(text);
  },
  async startTask(
    prompt: string,
    title = "",
    options: {
      roleKey?: string;
      capabilityId?: string;
      idempotencyKey?: string;
      tools?: string[];
      skills?: string[];
      writeSet?: string[];
      outputContract?: Record<string, unknown>;
      sandboxSessionId?: string;
    } = {},
  ) {
    const remote = snapshot.sessionIdRemote;
    const current = captureVoiceOwner();
    if (!remote || !prompt.trim()) return null;
    if (options.capabilityId && !snapshot.capabilitiesLoaded) {
      await loadVoiceCapabilities();
      if (!current()) return null;
    }
    if (options.capabilityId && snapshot.capabilitiesLoaded) {
      const capability = capabilityAvailability(options.capabilityId);
      if (capability && !capability.available) {
        const reason = capability.reason || "当前能力暂不可用";
        update({ error: `${capability.description || options.capabilityId}：${reason}` });
        return null;
      }
    }
    try {
      const task = await requestVoiceTaskStart(remote, {
        prompt: prompt.trim(),
        title: title.trim() || undefined,
        role_key: options.roleKey,
        capability_id: options.capabilityId,
        idempotency_key:
          options.idempotencyKey ?? `voice-task:${remote}:${createUuid()}`,
        thinking_mode: snapshot.thinkingLimit,
        tools: options.tools,
        skills: options.skills,
        write_set: options.writeSet,
        output_contract: options.outputContract,
        sandbox_session_id: options.sandboxSessionId,
      });
      if (!current()) return null;
      const taskId = String(task.task_id ?? task.subagent_id ?? task.id ?? "");
      applyTaskEvent({
        ...task,
        event_id: `task-started:${taskId}:${String(task.requirement_version ?? task.request_revision ?? 1)}`,
        type: "task.accepted",
      }, taskId || undefined);
      return task;
    } catch (error) {
      if (current()) update({ error: error instanceof Error ? error.message : "任务启动失败" });
      return null;
    }
  },
  async cancelTask(taskId: string): Promise<boolean> {
    const remote = snapshot.sessionIdRemote;
    const current = captureVoiceOwner();
    if (!remote || !taskId || cancellingTaskIds.has(taskId)) return false;
    cancellingTaskIds.add(taskId);
    try {
      const task = await requestVoiceTaskCancel(remote, taskId);
      if (!current()) return false;
      applyTaskEvent({ ...task, task_id: task.task_id ?? taskId, event_id: `task-cancel:${taskId}:${String(task.event_seq ?? Date.now())}`, type: "task.cancel_requested" }, taskId);
      return true;
    } catch (error) {
      if (current()) update({ error: error instanceof Error ? error.message : "任务取消失败" });
      return false;
    } finally {
      if (current()) cancellingTaskIds.delete(taskId);
    }
  },
  async acknowledgeScene(taskId: string, anchors: string[], status: "rendered" | "failed" = "rendered"): Promise<void> {
    const task = snapshot.tasks.find((item) => item.taskId === taskId);
    const remote = snapshot.sessionIdRemote;
    if (!remote || !task?.resultId || !task.resultVersion || !snapshot.sessionEpoch) throw new Error("页面显示回执尚未就绪");
    const current = captureVoiceOwner();
    const receipt = {
      requirement_version: task.requirementVersion, result_version: task.resultVersion,
      session_epoch: snapshot.sessionEpoch, status, anchors,
    };
    const resultId = task.resultId;
    const sameVersion = () => {
      const latest = snapshot.tasks.find(item => item.taskId === taskId);
      return current() && latest?.resultId === resultId && latest.resultVersion === receipt.result_version && latest.requirementVersion === receipt.requirement_version;
    };
    const key = `${remote}:${resultId}`;
    // Order visibility changes after in-flight render receipts; a late HTTP
    // response must not restore a scene that has already been collapsed.
    const pending = (sceneReceipts.get(key) ?? Promise.resolve()).catch(() => {}).then(() => {
      if (!sameVersion()) throw new Error("页面结果已更新");
      return acknowledgeVoiceScene(remote, resultId, receipt);
    });
    sceneReceipts.set(key, pending);
    try { await pending; if (!sameVersion()) throw new Error("页面结果已更新"); }
    finally { if (sceneReceipts.get(key) === pending) sceneReceipts.delete(key); }
  },
  async setTaskAutoDelivery(taskId: string, autoDelivery: boolean): Promise<boolean> {
    const remote = snapshot.sessionIdRemote;
    const current = captureVoiceOwner();
    if (!remote || busyTaskIds.has(taskId)) return false;
    setTaskBusy(taskId, true);
    try {
      const task = await setVoiceTaskDelivery(remote, taskId, autoDelivery);
      if (!current()) return false;
      taskState = mergeVoiceTaskSnapshots(taskState, [task]);
      syncTaskState();
      return true;
    } catch (error) {
      if (current()) update({ error: error instanceof Error ? error.message : "播报设置失败" });
      return false;
    } finally {
      if (current()) setTaskBusy(taskId, false);
    }
  },
  async controlTaskExecution(taskId: string, operation: "pause" | "resume"): Promise<boolean> {
    const remote = snapshot.sessionIdRemote;
    const current = captureVoiceOwner();
    if (!remote || busyTaskIds.has(taskId)) return false;
    setTaskBusy(taskId, true);
    try {
      const task = await controlVoiceTaskExecution(remote, taskId, operation);
      if (!current()) return false;
      taskState = mergeVoiceTaskSnapshots(taskState, [task]);
      syncTaskState();
      return true;
    } catch (error) {
      if (current()) update({ error: error instanceof Error ? error.message : "任务控制失败" });
      return false;
    } finally {
      if (current()) setTaskBusy(taskId, false);
    }
  },
  async explainTask(taskId: string, anchor: string): Promise<boolean> {
    const task = snapshot.tasks.find((item) => item.taskId === taskId);
    if (!task || task.status === "stale") return false;
    const findingIndex = /^finding-(\d+)$/.exec(anchor);
    const visual = task.visuals?.find((item) => `visual-${item.block_id}` === anchor);
    const content = findingIndex ? task.findings?.[Number(findingIndex[1])] : visual ? voiceSceneExplanation(visual) : task.summary;
    if (!content) return false;
    // Focus is owned by the server's scene.focus event, after queue admission.
    // Component playback joins the server's speech queue. It is not a user
    // barge-in and must not call send-text(run_immediately=true).
    const accepted = sendRtvi({ type: "client-message", data: {
      t: "learngraph-speech-request",
      d: { request_id: createUuid(), text: `请先用 focus_background_scene 定位任务 ${taskId} 的 ${anchor}，然后解释「${task.title}」中的这项结果，并说明依据和限制：\n${content.slice(0, 7000)}` },
    } });
    if (!accepted) update({ error: "语音通道尚未就绪，讲解请求未发送。" });
    return accepted;
  },
  async approveTask(taskId: string, approved = true): Promise<boolean> {
    const remote = snapshot.sessionIdRemote;
    const current = captureVoiceOwner();
    if (!remote || !taskId || busyTaskIds.has(taskId)) return false;
    setTaskBusy(taskId, true);
    try {
      const task = await requestVoiceTaskApproval(remote, taskId, approved);
      if (!current()) return false;
      const returnedTaskId = String(task.task_id ?? task.subagent_id ?? task.id ?? taskId);
      const previousTaskId = String(task.previous_task_id ?? task.previousTaskId ?? "");
      const replacedTaskId = previousTaskId && previousTaskId !== returnedTaskId ? previousTaskId : returnedTaskId !== taskId ? taskId : "";
      if (replacedTaskId && replacedTaskId !== returnedTaskId) {
        applyTaskEvent({ task_id: replacedTaskId, status: "cancelled", event_id: `task-approval-replaced:${replacedTaskId}:${String(task.event_seq ?? Date.now())}`, type: "task.cancelled" }, replacedTaskId);
      }
      applyTaskEvent({ ...task, task_id: returnedTaskId, event_id: `task-approval:${taskId}:${String(task.event_seq ?? Date.now())}`, type: approved ? "task.approved" : "task.rejected" }, returnedTaskId);
      return true;
    } catch (error) {
      if (current()) update({ error: error instanceof Error ? error.message : "任务确认失败" });
      return false;
    } finally {
      if (current()) setTaskBusy(taskId, false);
    }
  },
  async retryApproval(taskId: string): Promise<boolean> {
    const remote = snapshot.sessionIdRemote;
    const current = captureVoiceOwner();
    const task = snapshot.tasks.find((item) => item.taskId === taskId);
    if (!remote || !task || !taskId || busyTaskIds.has(taskId)) return false;
    setTaskBusy(taskId, true);
    try {
      const revised = await requestVoiceTaskRevision(remote, taskId, {
        prompt: task.prompt || task.summary || task.title, title: task.title,
        note: "用户重新提交已过期的语音 Agent 审批",
        idempotency_key: `voice-reapproval:${task.linkId || taskId}:${Date.now()}`,
      });
      if (!current()) return false;
      const returnedTaskId = String(revised.task_id ?? revised.subagent_id ?? revised.id ?? taskId);
      if (returnedTaskId !== taskId) {
        applyTaskEvent({ task_id: taskId, status: "stale", type: "task.stale", event_id: `task-revised:${taskId}:${Date.now()}` }, taskId);
      }
      applyTaskEvent({ ...revised, task_id: returnedTaskId, type: "task.approval_required", event_id: `task-reapproval:${returnedTaskId}:${Date.now()}` }, returnedTaskId);
      return true;
    } catch (error) {
      if (current()) update({ error: error instanceof Error ? error.message : "审批重新提交失败" });
      return false;
    } finally {
      if (current()) setTaskBusy(taskId, false);
    }
  },
  async retryPlayback(taskId: string): Promise<boolean> {
    const remote = snapshot.sessionIdRemote;
    const current = captureVoiceOwner();
    const task = snapshot.tasks.find((item) => item.taskId === taskId);
    if (task?.playbackStatus === "played") return voiceSessionController.explainTask(taskId, "summary");
    if (!remote || !task?.resultId || busyTaskIds.has(taskId)) return false;
    setTaskBusy(taskId, true);
    try {
      const delivery = await requestVoiceResultDelivery(remote, task.resultId, `voice-playback-retry:${task.resultId}:${createUuid()}`);
      if (!current()) return false;
      const result = delivery.result ?? {};
      applyTaskEvent({
        ...result, task_id: result.subagent_id ?? taskId, result_id: result.id ?? task.resultId,
        speech_id: delivery.speech_id, playback_status: delivery.playback_status,
        status: "ready", delivery_status: "delivered",
        event_id: `result-retry:${task.resultId}:${Date.now()}`, type: "result.claimed",
      }, taskId);
      return true;
    } catch (error) {
      if (current()) update({ error: error instanceof Error ? error.message : "播报重试失败" });
      return false;
    } finally {
      if (current()) setTaskBusy(taskId, false);
    }
  },
  appendTranscript(item: VoiceTranscript) {
    // 同一条转录可能既被内部路径追加、又被页面监听器回灌（CustomEvent 会再
    // 次触发 append），按 id 去重避免气泡/字幕出现重复行。
    if (snapshot.transcript.some((existing) => existing.id === item.id)) return;
    update({ transcript: [...snapshot.transcript.slice(-49), item] });
  },
  upsertTask(event: VoiceTaskPatch) {
    taskState = mergeVoiceTaskPatches(taskState, [event]);
    syncTaskState();
  },
};
/** Bridges RTVI/WebRTC adapters to the UI without coupling them to React. */
export function dispatchVoiceTranscript(item: VoiceTranscript) { if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("learngraph:voice-transcript", { detail: item })); }
export function dispatchVoiceTask(item: VoiceTaskEvent) { if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("learngraph:voice-task", { detail: item })); }

const VoiceSessionContext = createContext(voiceSessionController);
export function VoiceSessionProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const onTranscript = (event: Event) => {
      const item = (event as CustomEvent<VoiceTranscript>).detail;
      if (item?.id && item.text) voiceSessionController.appendTranscript(item);
    };
    const onTask = (event: Event) => {
      const item = (event as CustomEvent<VoiceTaskEvent>).detail;
      if (item?.taskId && item.status) voiceSessionController.upsertTask(item);
    };
    window.addEventListener("learngraph:voice-transcript", onTranscript);
    window.addEventListener("learngraph:voice-task", onTask);
    return () => { window.removeEventListener("learngraph:voice-transcript", onTranscript); window.removeEventListener("learngraph:voice-task", onTask); };
  }, []);
  return <VoiceSessionContext.Provider value={voiceSessionController}>{children}</VoiceSessionContext.Provider>;
}
export function useVoiceSession(workspaceId?: string, sessionId?: string, modelId?: string | null, providerId?: string | null) {
  const { locale } = useI18n();
  const controller = useContext(VoiceSessionContext);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    if (!state.sessionIdRemote || state.transport !== "connected") return;
    void apiClient.patch(`/voice/sessions/${state.sessionIdRemote}/preferences`, { response_locale: locale }).catch(() => undefined);
  }, [locale, state.sessionIdRemote, state.transport]);
  useEffect(() => { if (workspaceId && sessionId) controller.open(workspaceId, sessionId, modelId, providerId); }, [controller, sessionId, workspaceId, modelId, providerId]);
  return useMemo(() => ({ ...state, connect: controller.connect, disconnect: controller.disconnect, interrupt: controller.interrupt, setThinkingLimit: controller.setThinkingLimit, setLowLatencyMode: controller.setLowLatencyMode, setMuted: controller.setMuted, appendTranscript: controller.appendTranscript, upsertTask: controller.upsertTask, sendText: controller.sendText, retryText: controller.retryText, sendTurn: controller.sendTurn, startTask: controller.startTask, cancelTask: controller.cancelTask, approveTask: controller.approveTask, retryApproval: controller.retryApproval, retryPlayback: controller.retryPlayback }), [controller, state]);
}
