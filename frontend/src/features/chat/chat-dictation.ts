import type { WorkspaceSetting } from "@/types/settings";
import { isChatDictationCleanupEnabled, CHAT_DICTATION_CLEANUP_SETTING_KEY } from "@/lib/workspace-settings";
import type { AsrHotword } from "@/lib/workspace-settings";

type BrowserSpeechRecognitionResult = {
  0: { transcript: string };
  isFinal: boolean;
};
type BrowserSpeechRecognitionEvent = {
  resultIndex: number;
  results: ArrayLike<BrowserSpeechRecognitionResult>;
};
type BrowserSpeechRecognitionErrorEvent = { error?: string };
export type BrowserSpeechRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
};
export type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

// 语音转写 LLM 整理:为避免打断讲话与中途资费,仅在本次听写结束
// (用户停止,或识别无法恢复)后一次性整理;收尾只显示简短处理状态,
// 可跳过整理并保留原始转写。
export type DictationCleanupSession = {
  prefix: string;
  cleaned: string; // 已整理文本(不可变,只追加)
  active: string; // 整理请求在途的片段
  pending: string; // 已定稿、等待整理的原始转写
  interim: string; // 浏览器临时识别结果(不发送)
  cleanupEnabled: boolean;
  degraded: boolean; // 用户跳过或连续失败后保留原始转写,停止继续消耗资费
  failures: number;
  inFlight: boolean;
  recognitionEnded: boolean;
  providerId?: string;
  modelId?: string;
  lastRendered: string | null; // 最近一次程序写入输入框的值
};

// 单次请求的片段上限(后端 schema 上限 2000,留余量);超长听写按序分段。
export const DICTATION_CLEANUP_MAX_CHUNK_CHARS = 1_800;
// 只携带已整理文本的尾部作为只读语境,token 消耗随语音长度线性增长。
export const DICTATION_CLEANUP_CONTEXT_CHARS = 80;
export const DICTATION_CLEANUP_MAX_FAILURES = 2;

/**
 * 上游 WS 通道会对同一句重复下发 final（增量假设曾因带 end_time 被误判为
 * final，见 backend/app/services/dictation.py 的 final 判定修复）。这里做
 * 前端兜底：短窗口内文本相同的 final 只追加一次，避免「一句话原样重复四遍」。
 * 窗口很短（2.5s），不会误伤用户刻意重复的同一句话。
 */
const DICTATION_FINAL_DEDUP_WINDOW_MS = 2_500;
let lastDictationFinal = { text: "", at: 0 };

export function resetDictationFinal() {
  lastDictationFinal = { text: "", at: 0 };
}

/** 返回可追加的干净文本；重复 final 返回 null（调用方跳过追加）。 */
export function dedupeDictationFinal(text: string): string | null {
  const clean = String(text ?? "").trim();
  if (!clean) return null;
  const now = Date.now();
  if (
    clean === lastDictationFinal.text &&
    now - lastDictationFinal.at < DICTATION_FINAL_DEDUP_WINDOW_MS
  ) {
    return null;
  }
  lastDictationFinal = { text: clean, at: now };
  return clean;
}

// 听写文本 → 热词候选：按标点/空白分词，过滤单字、纯数字与常见语气词。
const ASR_HOTWORD_STOPWORDS = new Set([
  "这个", "那个", "然后", "就是", "一个", "我们", "你们", "他们", "可以",
  "还有", "所以", "但是", "因为", "如果", "没有", "什么", "怎么", "为什么",
  "非常", "比较", "应该", "可能", "需要", "现在", "这样", "那样", "其实",
  "真的", "特别", "一般", "主要", "其他", "一些", "这些", "那些", "之后",
  "之前", "时候", "地方", "东西", "问题", "事情", "方式", "方法", "结果",
  "原因", "情况", "过程", "阶段", "部分", "内容", "方面", "里面", "上面",
  "下面", "前面", "后面", "比如", "例如",
]);

/** 从听写文本提取可加入热词表的候选词（去重、过滤、上限 10 个）。 */
export function extractHotwordCandidates(
  text: string,
  existing: AsrHotword[],
): string[] {
  const seen = new Set(existing.map((item) => item.text));
  const candidates = new Set<string>();
  // oxlint-disable-next-line no-useless-escape -- 字符类内 [ 需转义（TS1127），oxlint 误报
  for (const part of text.split(/[\s,，。;；、.!！?？:："“”‘’()（）\[\]【】/\\-]+/)) {
    const word = part.trim();
    if (word.length < 2 || word.length > 24) continue;
    if (/^\d+$/.test(word)) continue;
    if (ASR_HOTWORD_STOPWORDS.has(word)) continue;
    if (seen.has(word)) continue;
    candidates.add(word);
  }
  return [...candidates].slice(0, 10);
}

export function dictationCleanupActive(session: DictationCleanupSession): boolean {
  return session.cleanupEnabled && !session.degraded;
}

/** 浏览器本地引擎(webkitSpeechRecognition)不识别标点,转写结果没有
 * 标点符号:本次听写结束时若原始文本仍无标点,用智能整理按语境补标点。
 * 开关已存在(含被管理员显式关闭)时尊重现状不自动开启;仅在从未设置
 * 过时写入默认值启用。云端 ASR 自带标点,不使用该兜底。 */
export function shouldFallbackEnableDictationCleanup(
  settings: WorkspaceSetting[] | undefined,
): boolean {
  if (isChatDictationCleanupEnabled(settings)) return true;
  return !(settings ?? []).some(
    (item) => item.key === CHAT_DICTATION_CLEANUP_SETTING_KEY,
  );
}
