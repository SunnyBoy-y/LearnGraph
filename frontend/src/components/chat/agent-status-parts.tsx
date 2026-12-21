import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { nativeMoney } from "@/lib/money";
import type { BillingCurrency } from "@/types/usage";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, Network } from "lucide-react";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { apiClient } from "@/api/client";
import { cancelAgentTask, getAgentTask, retryAgentTask, type AgentTask } from "@/api/agent-tasks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { type PartData, graphLabels } from "./message-part-data";

export function SandboxStatusPart({
  data,
  status,
}: {
  data: Record<string, unknown> | undefined;
  status?: string;
}) {
  useUiLocale();
  const authRequired = data?.auth_required === true;
  const paths = Array.isArray(data?.paths)
    ? data.paths.filter((item): item is string => typeof item === "string")
    : [];
  const jobId =
    typeof data?.job_id === "string" && data.job_id ? data.job_id : undefined;
  const initialPhase = (
    typeof data?.phase === "string" ? data.phase : status ?? ""
  ).toLowerCase();
  const terminalPhases = new Set([
    "completed",
    "succeeded",
    "failed",
    "cancelled",
    "expired",
    "partial",
    "timed_out",
    "interrupted",
  ]);
  const [live, setLive] = useState<{ status?: string; reason?: string } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const startedAtRef = useRef<number>(Date.now());

  useEffect(() => {
    if (!jobId || terminalPhases.has(initialPhase)) return;
    let disposed = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const job = await apiClient.get<{
          status: string;
          reason?: string | null;
        }>(`/sandbox/jobs/${jobId}`);
        if (disposed) return;
        const normalized = job.status?.toLowerCase() ?? "";
        setLive({ status: normalized, reason: job.reason ?? undefined });
        if (!terminalPhases.has(normalized)) {
          timer = window.setTimeout(tick, 3000);
        }
      } catch {
        // Transient network/auth failure: keep polling at a slower interval.
        if (!disposed) timer = window.setTimeout(tick, 5000);
      }
    };
    timer = window.setTimeout(tick, 1200);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [jobId, initialPhase]);

  const phase: string =
    live?.status ?? (typeof data?.phase === "string" ? data.phase : status ?? "");
  const reason: string =
    live?.reason ?? (typeof data?.reason === "string" ? data.reason : "");
  const normalizedPhase = phase.toLowerCase();
  const queued = normalizedPhase === "queued";
  const cancelled = normalizedPhase === "cancelled";
  const activeJob =
    Boolean(jobId) &&
    (normalizedPhase === "queued" ||
      normalizedPhase === "starting" ||
      normalizedPhase === "running");

  useEffect(() => {
    if (!activeJob) return;
    startedAtRef.current = Date.now();
    setElapsedSeconds(0);
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeJob, jobId]);

  const phaseLabelMap: Record<string, string> = {
    queued: translateUi("排队中", "Queued"),
    starting: translateUi("启动中", "Starting"),
    running: translateUi("运行中", "Running"),
    completed: translateUi("已完成", "Completed"),
    succeeded: translateUi("已完成", "Completed"),
    failed: translateUi("失败", "Failed"),
    cancelled: translateUi("已取消", "Canceled"),
    expired: translateUi("已过期", "Expired"),
    partial: translateUi("部分完成", "Partially completed"),
    timed_out: "超时",
    interrupted: translateUi("已中断", "Interrupted"),
  };
  const phaseLabel = phaseLabelMap[normalizedPhase] ?? phase;

  const handleCancelJob = async () => {
    if (!jobId || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      await apiClient.post(`/sandbox/jobs/${encodeURIComponent(jobId)}/cancel`, {});
      setLive({ status: "cancelled", reason: "cancelled_by_user" });
    } catch (error) {
      setCancelError(
        error instanceof Error && error.message
          ? `取消失败：${error.message}`
          : translateUi("取消请求失败，请稍后重试", "Cancel request failed. Please try again later"),
      );
    } finally {
      setCancelling(false);
    }
  };
  return (
    <div
      className={
        authRequired
          ? "rounded-xl border border-amber-300 bg-amber-50/70 px-3 py-2 text-xs text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100"
          : queued
            ? "rounded-xl border border-sky-300 bg-sky-50/70 px-3 py-2 text-xs text-sky-950 dark:border-sky-900 dark:bg-sky-950/30 dark:text-sky-100"
            : cancelled
              ? "rounded-xl border border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground"
              : "rounded-xl border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      }
    >
      <strong className="text-foreground">
        {authRequired
          ? translateUi("需要授权沙箱操作", "Sandbox permission required")
          : queued
            ? translateUi("沙箱任务排队中", "Sandbox task queued")
            : cancelled
              ? translateUi("沙箱任务已取消", "Sandbox task canceled")
              : translateUi("沙箱执行", "Sandbox execution")}
      </strong>
      <span className="ml-2">
        {phaseLabel}
        {activeJob && elapsedSeconds > 0 ? ` · 已耗时 ${elapsedSeconds}s` : ""}
        {typeof data?.latency_ms === "number" ? ` · ${data.latency_ms} ms` : ""}
        {typeof data?.exit_code === "number" ? ` · exit ${data.exit_code}` : ""}
      </span>
      {activeJob ? (
        <button
          className="ml-3 rounded border border-current/25 px-1.5 py-0.5 text-[11px] font-medium hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10"
          disabled={cancelling}
          onClick={() => void handleCancelJob()}
          type="button"
        >
          {cancelling ? translateUi("取消中…", "Canceling…") : translateUi("取消任务", "Cancel task")}
        </button>
      ) : null}
      {cancelError ? (
        <p className="mt-1 text-[11px] text-destructive">{cancelError}</p>
      ) : null}
      {queued ? (
        <p className="mt-1 leading-5">
          {translateUi("服务器执行资源繁忙，任务已进入队列，资源可用后将自动开始，无需重新提交。", "Server resources are busy. Your task is queued and will start automatically when resources become available. No resubmission is needed.")}
          {reason ? `（${reason}）` : ""}
        </p>
      ) : null}
      {typeof data?.message_zh === "string" && data.message_zh ? (
        <p className="mt-1 leading-5">{data.message_zh}</p>
      ) : null}
      {authRequired && paths.length ? (
        <ul className="mt-2 list-disc space-y-1 pl-5 font-mono text-[10px]">
          {paths.map((path) => (
            <li key={path}>{path}</li>
          ))}
        </ul>
      ) : null}
      {typeof data?.stdout_summary === "string" && data.stdout_summary ? (
        <ExpandableContent className="mt-2" label={translateUi("标准输出", "Standard output")} lineLimit={12}>
          <pre className="whitespace-pre-wrap font-mono text-[10px]">
            {data.stdout_summary}
          </pre>
        </ExpandableContent>
      ) : null}
      {typeof data?.stderr_summary === "string" && data.stderr_summary ? (
        <ExpandableContent className="mt-1" label={translateUi("标准错误", "Standard error")} lineLimit={12}>
          <pre className="whitespace-pre-wrap font-mono text-[10px] text-amber-800 dark:text-amber-200">
            {data.stderr_summary}
          </pre>
        </ExpandableContent>
      ) : null}
    </div>
  );
}

const AGENT_ROLE_LABELS: Record<string, string> = {
  generic: "子代理",
  scout: "调研",
  architect: "设计",
  implementer: "实现",
  reviewer: "验证",
  get artifact() { return translateUi("产物", "Artifact") },
};

const AGENT_STATUS_LABELS: Record<string, { label: string; className: string }> = {
  queued: { get label() { return translateUi("等待调度", "Waiting for scheduling") }, className: "bg-sky-100 text-sky-900 dark:bg-sky-950/60 dark:text-sky-200" },
  running: { get label() { return translateUi("正在处理", "Processing") }, className: "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200" },
  finalizing: { get label() { return translateUi("整理交付物", "Preparing deliverables") }, className: "bg-violet-100 text-violet-900 dark:bg-violet-950/60 dark:text-violet-200" },
  succeeded: { label: "已交付", className: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200" },
  partial: { get label() { return translateUi("部分完成", "Partially completed") }, className: "bg-orange-100 text-orange-900 dark:bg-orange-950/60 dark:text-orange-200" },
  failed: { get label() { return translateUi("执行失败", "Execution failed") }, className: "bg-red-100 text-red-900 dark:bg-red-950/60 dark:text-red-200" },
  timed_out: { label: "已超时", className: "bg-red-100 text-red-900 dark:bg-red-950/60 dark:text-red-200" },
  cancelled: { get label() { return translateUi("已取消", "Canceled") }, className: "bg-muted text-muted-foreground" },
  interrupted: { get label() { return translateUi("已中断", "Interrupted") }, className: "bg-muted text-muted-foreground" },
};

const AGENT_TERMINAL_STATUSES = new Set([
  "succeeded",
  "partial",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
]);

function formatAgentDuration(startedAt?: string, finishedAt?: string): string | null {
  if (!startedAt) return null;
  const start = new Date(startedAt).getTime();
  if (Number.isNaN(start)) return null;
  const end = finishedAt ? new Date(finishedAt).getTime() : Date.now();
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** Sub-agent task card (L1): status badge, title, role, duration, deliverables
 *  summary and inline retry/cancel actions. Live status is refreshed from the
 *  durable task REST endpoint while the task is not terminal. */
export function SubagentTaskPart({
  data,
  status,
}: {
  data: Record<string, unknown> | undefined;
  status?: string;
}) {
  useUiLocale();
  const taskId =
    typeof data?.task_id === "string" && data.task_id ? data.task_id : "";
  const title =
    typeof data?.title === "string" && data.title ? data.title : translateUi("子代理任务", "Subagent task");
  const roleKey =
    typeof data?.role_key === "string" && data.role_key ? data.role_key : "generic";
  const phaseInitial =
    typeof data?.status === "string" && data.status
      ? data.status.toLowerCase()
      : typeof data?.phase === "string"
        ? data.phase.toLowerCase()
        : (status ?? "").toLowerCase();
  const [live, setLive] = useState<AgentTask | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const phase = live ? live.status.toLowerCase() : phaseInitial;
  const terminal = AGENT_TERMINAL_STATUSES.has(phase);

  useEffect(() => {
    if (!taskId || terminal) return;
    let disposed = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const task = await getAgentTask(taskId);
        if (disposed) return;
        setLive(task);
        if (!AGENT_TERMINAL_STATUSES.has(task.status.toLowerCase())) {
          timer = window.setTimeout(tick, 3000);
        }
      } catch {
        if (!disposed) timer = window.setTimeout(tick, 5000);
      }
    };
    timer = window.setTimeout(tick, 1200);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [taskId, terminal]);

  const statusMeta = AGENT_STATUS_LABELS[phase] ?? {
    label: phase || translateUi("未知状态", "Unknown status"),
    className: "bg-muted text-muted-foreground",
  };
  const roleLabel = AGENT_ROLE_LABELS[roleKey] ?? roleKey;
  const duration = formatAgentDuration(
    live?.started_at ??
      (typeof data?.started_at === "string" ? data.started_at : undefined),
    live?.finished_at ??
      (typeof data?.finished_at === "string" ? data.finished_at : undefined),
  );
  const latestAttempt = live?.attempts?.[live.attempts.length - 1];
  const errorClass =
    typeof data?.error_class === "string" ? data.error_class : latestAttempt?.error_class;
  const errorMessage =
    typeof data?.error_message === "string" ? data.error_message : latestAttempt?.error_message;
  const deliverables = live?.deliverables ??
    (data?.deliverables && typeof data.deliverables === "object"
      ? (data.deliverables as Record<string, unknown>)
      : undefined);
  const artifactCount = Array.isArray(deliverables?.artifacts)
    ? deliverables.artifacts.length
    : 0;
  const progress =
    typeof data?.progress_summary === "string" ? data.progress_summary : undefined;
  const reason =
    typeof data?.status_reason === "string" ? data.status_reason : (live?.status_reason ?? undefined);

  const handleCancel = async () => {
    if (!taskId || busy) return;
    setBusy(true);
    try {
      const task = await cancelAgentTask(taskId);
      setLive(task);
      setToast(translateUi("正在取消…", "Canceling…"));
    } catch {
      setToast(translateUi("取消失败", "Cancellation failed"));
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (!taskId || busy) return;
    setBusy(true);
    try {
      const task = await retryAgentTask(taskId, { scope: "same", note: translateUi("前端重试", "Client retry") });
      setLive(task);
      setOpen(false);
      setToast(translateUi("已重新排队", "Requeued"));
    } catch {
      setToast(translateUi("重试失败", "Retry failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border bg-card/60 px-3 py-2 text-xs text-card-foreground">
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`${title} 子代理任务`}
      >
        <span
          className={`shrink-0 rounded-md px-1.5 py-0.5 font-medium ${statusMeta.className}`}
        >
          {statusMeta.label}
        </span>
        <span className="truncate font-medium">{title}</span>
        <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
          {roleLabel}
        </span>
        {duration ? (
          <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
            {duration}
          </span>
        ) : null}
        <ChevronDown
          className={cn("size-3 shrink-0 text-muted-foreground", open && "rotate-180")}
        />
      </button>
      {open ? (
        <div className="mt-2 space-y-1.5 border-t pt-2">
          {progress ? (
            <p className="leading-5 text-muted-foreground">{progress}</p>
          ) : null}
          {reason ? (
            <p className="leading-5 text-muted-foreground">{translateUi("原因：", "Reason: ")}{reason}</p>
          ) : null}
          {errorMessage ? (
            <p className="leading-5 text-amber-800 dark:text-amber-200">
              {translateUi("失败：", "Failed: ")}{errorMessage}
              {errorClass ? `（${errorClass}）` : ""}
            </p>
          ) : null}
          {deliverables && typeof deliverables.summary === "string" ? (
            <p className="leading-5 text-muted-foreground">
              {translateUi("交付：", "Delivered: ")}{deliverables.summary}
              {artifactCount > 0 ? ` · ${artifactCount} 个文件` : ""}
            </p>
          ) : null}
          {latestAttempt && latestAttempt.rounds !== undefined ? (
            <p className="text-[10px] text-muted-foreground">
              {translateUi("轮次", "Turns")} {latestAttempt.rounds} {translateUi("· 工具调用", "· Tool calls")} {latestAttempt.tool_calls ?? 0}
              {latestAttempt.cost_amounts ? Object.entries(latestAttempt.cost_amounts).map(([currency, amount]) => " · " + nativeMoney(amount, currency as BillingCurrency)).join("") : " · 金额待核实"}
              {latestAttempt.unknown_cost_events ? " · " + latestAttempt.unknown_cost_events + " 次金额待核实" : ""}
            </p>
          ) : null}
          {!terminal ? (
            <div className="flex items-center gap-2 pt-1">
              <Button size="sm" variant="outline" disabled={busy} onClick={handleRetry}>
                {translateUi("重试", "Retry")}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={handleCancel}>
                {translateUi("取消", "Cancel")}
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2 pt-1">
              {phase === "partial" || phase === "failed" || phase === "timed_out" ? (
                <Button size="sm" variant="outline" disabled={busy} onClick={handleRetry}>
                  {translateUi("重试", "Retry")}
                </Button>
              ) : null}
            </div>
          )}
          {toast ? <p className="text-[10px] text-muted-foreground">{toast}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

export function GraphContextPart({ data }: { data: PartData }) {
  useUiLocale();
  const nodes = graphLabels(data?.nodes);
  return (
    <section className="message-graph-context" aria-label={translateUi("图谱上下文", "Graph context")}>
      <div>
        <Network className="size-4" />
        <strong>{translateUi("图谱上下文", "Graph context")}</strong>
        <Badge className="ml-auto font-normal" variant="secondary">
          {nodes.length} {translateUi("个节点", " nodes")}
        </Badge>
      </div>
      {nodes.length ? (
        <div className="message-graph-context__nodes">
          {nodes.map((node) => (
            <Badge className="font-normal" key={node} variant="outline">
              {node}
            </Badge>
          ))}
        </div>
      ) : (
        <p>{translateUi("本轮没有绑定图谱节点。", "No graph node is linked to this turn.")}</p>
      )}
    </section>
  );
}
