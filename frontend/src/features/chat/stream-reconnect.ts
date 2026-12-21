import { ApiError } from "@/api";
import { tx as translateUi } from "@/lib/i18n";

export const DEFAULT_STREAM_RECONNECTS = 5;
export const STREAM_RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;

export type StreamConnectionNotice = {
  phase: "reconnecting" | "failed";
  attempt: number;
  maxAttempts: number;
  detail: string;
};

export function streamErrorDetail(error: unknown): string {
  if (error instanceof ApiError) {
    return `HTTP ${error.status} · ${error.code} · ${error.message}`;
  }
  if (error instanceof Error) return error.message;
  return translateUi("连接意外中断", "Connection interrupted");
}

export function streamEventFailure(data: Record<string, unknown>): string {
  const payload =
    typeof data.payload === "object" && data.payload !== null
      ? (data.payload as Record<string, unknown>)
      : {};
  const error =
    typeof payload.error === "object" && payload.error !== null
      ? (payload.error as Record<string, unknown>)
      : typeof data.error === "object" && data.error !== null
        ? (data.error as Record<string, unknown>)
        : {};
  const code = typeof error.code === "string" ? error.code : "provider_error";
  const message =
    typeof error.message === "string" ? error.message : translateUi("模型提供商返回失败", "The model provider returned an error");
  const status =
    typeof error.status === "number"
      ? `HTTP ${error.status} · `
      : typeof error.status_code === "number"
        ? `HTTP ${error.status_code} · `
        : "";
  return `${status}${code} · ${message}`;
}

export async function waitForStreamReconnect(
  reconnectAttempt: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw signal.reason;
  const baseDelay =
    STREAM_RECONNECT_DELAYS_MS[
      Math.min(reconnectAttempt, STREAM_RECONNECT_DELAYS_MS.length - 1)
    ];
  const delay = Math.round(baseDelay * (0.5 + Math.random() * 0.5));
  await new Promise<void>((resolve, reject) => {
    let timer: number | undefined;
    const cleanup = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("online", finish);
      signal.removeEventListener("abort", abort);
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (!window.navigator.onLine) {
      window.addEventListener("online", finish, { once: true });
      return;
    }
    timer = window.setTimeout(finish, delay);
  });
}
