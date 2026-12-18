import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { normalizeLiveShellOutput } from "@/features/chat/live-shell-output";
import { webActivityLabel } from "@/lib/web-activity";
import { nativeMoney } from "@/lib/money";
import type { BillingCurrency } from "@/types/usage";
import {
  createContext, lazy, Suspense, useContext, useEffect, useMemo, useRef, useState,
  type ComponentProps,
} from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { StickerPart } from "./sticker-image";
import {
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  Eye,
  FileText,
  FolderOpen,
  ImageIcon,
  LoaderCircle,
  Maximize2,
  Network,
  Quote,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  XCircle,
} from "lucide-react";

import { Citation, type CitationSource } from "@/components/chat/citation";
import { DocumentScanProgress } from "@/components/chat/document-scan-progress";
import type { DocumentScanState } from "@/api/files";
import { MessageLink } from "@/components/chat/message-link";
import { MarkdownOrderedList, MarkdownUnorderedList } from "@/components/chat/markdown-search-results";
import { MarkdownTaskCheckbox, MarkdownTaskListItem } from "@/components/chat/interactive-control-list";
import { citationHttpUrl } from "@/lib/citation-url";
import { MessageResponse } from "@/components/ai-elements/message";
import type { CodeHighlightMode } from "@/components/ai-elements/lazy-streamdown";
import { IncrementalMarkdown } from "@/components/ai-elements/incremental-markdown";
import { streamTextEpoch } from "@/lib/stream-text-epoch";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import {
  Source,
  Sources,
  SourcesContent,
  SourcesTrigger,
} from "@/components/ai-elements/sources";
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { ImageLightbox } from "@/components/chat/image-lightbox";
import { MagicCardHost } from "@/components/chat/magic-card-host";
import { StreamUI } from "@/components/chat/stream-ui";
import { visibleStreamUIText } from "@/lib/stream-ui";
import {
  PreviewableMarkdownPre,
  type MarkdownPreProps,
} from "@/components/chat/html-code-preview";
import { ExpandableContent } from "@/components/shared/expandable-content";
import {
  isSandboxImageArtifactPart,
  SandboxImageArtifact,
} from "@/components/chat/sandbox-image-artifact";
import { SandboxArtifact } from "@/components/chat/sandbox-artifact";
import { SandboxFileArtifact } from "@/components/chat/sandbox-file-artifact";
import { UnifiedArtifactCard } from "@/components/chat/unified-artifact-card";
import { openNativeDirectory } from '@/api/desktop-files';
import { resolveArtifactMeta } from "@/features/chat/response-composer";
import { WorkspaceFileLink } from "@/components/resources/workspace-file-link";
import { FilePreviewDialog } from "@/components/resources/file-preview-dialog";
import { fileStreamUrl, listSessionFiles } from "@/api/files";
import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import { apiClient } from "@/api/client";
import {
  cancelAgentTask,
  getAgentTask,
  retryAgentTask,
  type AgentTask,
} from "@/api/agent-tasks";
import { confirmSkillDeletion } from "@/api/extensions";
import { decideFetchAuthorization, resumeFetchAuthorization } from "@/api/fetch-authorizations";
import { decideEgressApproval, resumeEgressApproval } from "@/api/egress";
import {
  TrustedComponentRenderer,
  type TrustedComponentAction,
} from "@/components/chat/trusted-component-renderer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useAuth } from "@/features/auth/auth-context-value";
import { isEmptyFileArtifactPart, isFailedArtifactPart } from "@/features/chat/chat-message-parts";
import { toast } from '@/lib/notifications';
import {
  documentHref,
  isDocumentCitationHref,
  isWebCitationHref,
  parseDocumentCitationHref,
  parseWebCitationHref,
  rewriteAllCitations,
} from "@/lib/document-citations";
import { decodeUrlForDisplay } from "@/lib/url-display";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import { downloadViaNative, toAbsoluteApiUrl } from "@/lib/native-download";
import { cn } from "@/lib/utils";
import {
  readQuestionChoiceState,
  writeQuestionChoiceState,
} from "@/lib/question-choice-state";
import { usePartUIStatePersistence } from "@/lib/part-ui-state";
import type { MessagePart } from "@/types/sessions";
import type { FetchAuthorizationData, FetchAuthorizationDecision } from "@/types/fetch-authorization";
import type { EgressAuthorizationCardData, EgressAuthorizationDecision } from "@/types/egress";

type PartData = Record<string, unknown> | undefined;

// recharts 的循环 ESM 导入会被 rolldown 静态合并时求值顺序破坏（module-eval
// TDZ crash，同 streamdown 问题）；ChartPart 独立成按需加载 chunk。
const NativeWidget = lazy(() => import("@/features/chat/native-widget").then((module) => ({ default: module.NativeWidget })));
const ChartPart = lazy(() =>
  import("@/components/chat/chart-part").then((module) => ({
    default: module.ChartPart,
  })),
);

type SourceItem = {
  title: string;
  href: string;
  fileId: string;
  filename: string;
  locator: string;
  chunkId: string;
  quote: string;
  isDocument: boolean;
  index?: number;
  /** Optional provider thumbnail (http(s) only). Display reference, not proxied. */
  imageUrl?: string;
  siteName?: string;
  faviconUrl?: string;
  publishedAt?: string;
};

function graphLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") return [item];
    if (item && typeof item === "object" && "label" in item) {
      const label = (item as { label?: unknown }).label;
      return typeof label === "string" ? [label] : [];
    }
    return [];
  });
}

function EmptyPart({ children }: { children: string }) {
  return (
    <div className="message-part-empty" role="status">
      {children}
    </div>
  );
}

function SandboxStatusPart({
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
function SubagentTaskPart({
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

function GraphContextPart({ data }: { data: PartData }) {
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

type QuizOption = { id: string; label: string; isCorrect?: boolean };

function quizOptions(value: unknown): QuizOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    if (typeof item === "string") return [{ id: String(index), label: item }];
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    if (typeof record.label !== "string") return [];
    return [
      {
        id: typeof record.id === "string" ? record.id : String(index),
        label: record.label,
        isCorrect: record.is_correct === true,
      },
    ];
  });
}

function formatQuizOptionLabel(label: string, index: number): string {
  if (/^[A-Z][.、)）]\s*/.test(label.trim())) return label;
  return `${String.fromCharCode(65 + index)}. ${label}`;
}

function QuizPart({
  data,
  interactive = true,
  onAction,
  partId,
}: {
  data: PartData;
  interactive?: boolean;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  partId: string;
}) {
  useUiLocale();
  const persistence = usePartUIStatePersistence();
  const options = useMemo(() => quizOptions(data?.options), [data?.options]);
  const storageKey = partId ? `quiz:${partId}` : "";
  const backendUiState = useMemo(() => {
    const raw = data?.ui_state;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const savedAnswer =
      typeof record.answer === "string" &&
      options.some((option) => option.id === record.answer)
        ? record.answer
        : "";
    return {
      answer: savedAnswer,
      submitted: Boolean(record.submitted && savedAnswer),
    };
  }, [data?.ui_state, options]);
  const backendStateKey = useMemo(
    () => (backendUiState ? JSON.stringify(backendUiState) : ""),
    [backendUiState],
  );
  const initial = useMemo(() => {
    if (backendUiState) return backendUiState;
    const saved = storageKey
      ? readQuestionChoiceState<{ answer?: string; submitted?: boolean }>(storageKey)
      : null;
    const savedAnswer =
      typeof saved?.answer === "string" &&
      options.some((option) => option.id === saved.answer)
        ? saved.answer
        : "";
    return {
      answer: savedAnswer,
      submitted: Boolean(saved?.submitted && savedAnswer),
    };
    // Hydrate on mount / storage key change only; external backend updates sync below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, storageKey]);

  const [answer, setAnswer] = useState(initial.answer);
  const [submitted, setSubmitted] = useState(initial.submitted);
  const lastPersistedKeyRef = useRef("");
  const lastBackendKeyRef = useRef(backendStateKey);
  useEffect(() => {
    if (backendStateKey === lastBackendKeyRef.current) return;
    lastBackendKeyRef.current = backendStateKey;
    if (!backendUiState) return;
    const canonical = JSON.stringify(backendUiState);
    if (canonical === lastPersistedKeyRef.current) return;
    lastPersistedKeyRef.current = canonical;
    setAnswer(backendUiState.answer);
    setSubmitted(backendUiState.submitted);
  }, [backendStateKey, backendUiState]);
  const prompt = typeof data?.prompt === "string" ? data.prompt.trim() : "";

  const correctIds = useMemo(() => {
    const fromProp = Array.isArray(data?.correct_option_ids)
      ? data.correct_option_ids.filter((item): item is string => typeof item === "string")
      : [];
    if (fromProp.length) return fromProp;
    return options.filter((option) => option.isCorrect).map((option) => option.id);
  }, [data?.correct_option_ids, options]);

  const explanation =
    typeof data?.explanation === "string" && data.explanation.trim()
      ? data.explanation.trim()
      : "";

  if (!prompt || !options.length) {
    return <EmptyPart>{translateUi("习题数据不完整，已停止渲染交互项。", "Exercise data is incomplete. Interactive items were not rendered.")}</EmptyPart>;
  }

  const hasAnswerKey = correctIds.length > 0;
  const isCorrect =
    submitted && hasAnswerKey ? correctIds.includes(answer) : null;
  const correctLabels = correctIds
    .map((id) => {
      const idx = options.findIndex((option) => option.id === id);
      return idx >= 0 ? formatQuizOptionLabel(options[idx].label, idx) : id;
    })
    .filter(Boolean);
  const selectedOption = options.find((option) => option.id === answer);

  const persistQuizState = (
    nextState: { answer: string; submitted: boolean },
    options?: { immediate?: boolean },
  ) => {
    if (!interactive) return;
    lastPersistedKeyRef.current = JSON.stringify(nextState);
    if (storageKey) {
      writeQuestionChoiceState(storageKey, nextState);
    }
    if (partId) {
      persistence?.persistPartUIState(partId, nextState, options);
    }
  };

  const handleSelect = (nextAnswer: string) => {
    if (!interactive) return;
    setAnswer(nextAnswer);
    persistQuizState({ answer: nextAnswer, submitted: false });
  };

  return (
    <section className="message-quiz" aria-label={translateUi("即时验收题", "Quick assessment")}>
      <div className="message-quiz__heading">
        <Sparkles className="size-4" />
        <strong>{translateUi("即时验收题", "Quick assessment")}</strong>
      </div>
      <p>{prompt}</p>
      <RadioGroup
        className="message-quiz__options"
        disabled={!interactive || submitted}
        onValueChange={handleSelect}
        value={answer}
      >
        {options.map((option, index) => {
          const isSelected = answer === option.id;
          const optionCorrect =
            submitted && hasAnswerKey && correctIds.includes(option.id);
          const optionWrong =
            submitted && hasAnswerKey && isSelected && !correctIds.includes(option.id);
          return (
            <Label
              className={cn(
                "message-quiz__option",
                isSelected && "is-selected",
                optionCorrect && "is-correct",
                optionWrong && "is-wrong",
              )}
              htmlFor={`quiz-${partId}-${option.id}`}
              key={option.id}
            >
              <RadioGroupItem
                disabled={!interactive || submitted}
                id={`quiz-${partId}-${option.id}`}
                value={option.id}
              />
              <span>{formatQuizOptionLabel(option.label, index)}</span>
              {optionCorrect ? (
                <CheckCircle2
                  aria-hidden="true"
                  className="option-group__status-icon is-correct size-4"
                />
              ) : optionWrong ? (
                <XCircle
                  aria-hidden="true"
                  className="option-group__status-icon is-wrong size-4"
                />
              ) : null}
            </Label>
          );
        })}
      </RadioGroup>

      {submitted ? (
        <>
          <div
            className={cn(
              "question-set-pager__verdict-banner",
              isCorrect === true && "is-correct",
              isCorrect === false && "is-wrong",
              isCorrect == null && "is-submitted",
            )}
            role="status"
          >
            <div className="question-set-pager__verdict-row">
              {isCorrect === true ? (
                <>
                  <CheckCircle2
                    aria-hidden="true"
                    className="question-set-pager__verdict-icon is-correct size-5"
                  />
                  <strong>{translateUi("回答正确", "Correct answer")}</strong>
                </>
              ) : isCorrect === false ? (
                <>
                  <XCircle
                    aria-hidden="true"
                    className="question-set-pager__verdict-icon is-wrong size-5"
                  />
                  <strong>
                    {translateUi("回答错误", "Incorrect answer")}
                    {correctLabels.length
                      ? `，正确答案是 ${correctLabels.join("、")}`
                      : ""}
                  </strong>
                </>
              ) : (
                <>
                  <CheckCircle2
                    aria-hidden="true"
                    className="question-set-pager__verdict-icon is-submitted size-5"
                  />
                  <strong>
                    {translateUi("已提交选择：", "Submitted choice: ")}{selectedOption?.label ?? answer}
                  </strong>
                </>
              )}
            </div>
            {explanation ? (
              <p className="question-set-pager__explanation">{explanation}</p>
            ) : null}
          </div>
          <div className="message-quiz__actions message-quiz__actions--submitted">
            <Button
              disabled={!interactive}
              onClick={() => {
                if (!interactive) return;
                setSubmitted(false);
                persistQuizState({ answer, submitted: false }, { immediate: true });
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              <RotateCcw className="size-3.5" />
              {translateUi("重新作答", "Try again")}
            </Button>
          </div>
        </>
      ) : (
        <div className="message-quiz__actions">
          <Button
            className="message-quiz__submit-pill"
            disabled={!interactive || !answer || !onAction}
            onClick={() => {
              if (!interactive || !selectedOption) return;
              setSubmitted(true);
              persistQuizState({ answer, submitted: true }, { immediate: true });
              void onAction?.({
                componentId: partId,
                componentType: "quiz",
                event: "submit",
                payload: { answer_id: answer, answer: selectedOption.label },
              });
            }}
            size="sm"
            type="button"
          >
            {translateUi("提交答案", "Submit answer")}
          </Button>
        </div>
      )}
    </section>
  );
}

function safeHref(value: unknown) {
  if (typeof value !== "string") return "";
  if (value.startsWith("data:image/")) return value;
  if (value.startsWith("/")) return value;
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : "";
  } catch {
    return "";
  }
}

function collectSourceItems(data: PartData, workspaceId: string): SourceItem[] {
  const rawItems = Array.isArray(data?.results)
    ? data.results
    : Array.isArray(data?.sources)
      ? data.sources
      : [];
  return rawItems.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const fileId = typeof record.file_id === "string" ? record.file_id : "";
    const filename =
      typeof record.filename === "string"
        ? record.filename
        : typeof record.title === "string"
          ? record.title.split(" · ")[0] || record.title
          : "";
    const locator = typeof record.locator === "string" ? record.locator : "";
    const chunkId = typeof record.chunk_id === "string" ? record.chunk_id : "";
    const quote = typeof record.quote === "string" ? record.quote : "";
    const title =
      typeof record.title === "string" && record.title.trim()
        ? record.title
        : filename
          ? `${filename}${locator ? ` · ${locator}` : ""}`
          : fileId
            ? `文档 ${fileId.slice(0, 8)}`
            : "";
    const documentPath = fileId
      ? documentHref(workspaceId, fileId, {
          chunkId: chunkId || undefined,
          locator: locator || undefined,
        })
      : "";
    const href = documentPath || citationHttpUrl(
      typeof (record.url ?? record.href) === "string" ? String(record.url ?? record.href) : undefined,
    );
    if (!title || !href) return [];
    const index =
      typeof record.index === "number" && Number.isFinite(record.index)
        ? record.index
        : undefined;
    const imageUrl =
      typeof record.image_url === "string" && record.image_url.trim()
        ? safeHref(record.image_url)
        : "";
    return [
      {
        title,
        href,
        fileId,
        filename: filename || title,
        locator,
        chunkId,
        quote,
        isDocument: Boolean(fileId),
        index,
        ...(imageUrl ? { imageUrl } : {}),
        siteName: [record.site_name, record.siteName, record.source_name, record.publisher]
          .find((value): value is string => typeof value === "string" && Boolean(value.trim())),
        faviconUrl: [record.favicon_url, record.favicon, record.icon]
          .map((value) => typeof value === "string" ? citationHttpUrl(value) : undefined)
          .find(Boolean),
        publishedAt: [record.published_at, record.published_date, record.publishedDate, record.date]
          .find((value): value is string => typeof value === "string" && Boolean(value.trim())),
      },
    ];
  });
}

/** Display-only deduplication for the source list.

Keeps the first occurrence of each (title, href) pair so the rendered list
cannot carry duplicate children with identical React keys. This is display
scoped on purpose: the citation lookup (``buildCitationLookup``) must keep the
full original list so in-text citation numbers keep pointing at the right
sources even when the backend returned the same page twice.
 */
function dedupeSourceItemsForDisplay(items: SourceItem[]): SourceItem[] {
  const seen = new Set<string>();
  const deduped: SourceItem[] = [];
  for (const item of items) {
    const key = `${item.title}\u0000${item.href}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

function SourceListPart({ data }: { data: PartData }) {
  useUiLocale();
  const { workspaceId } = useAuth();
  const navigate = useNavigate();
  const items = useMemo(
    () => dedupeSourceItemsForDisplay(collectSourceItems(data, workspaceId)),
    [data, workspaceId],
  );

  if (!items.length) return <EmptyPart>{translateUi("服务端没有返回可访问的来源。", "The server did not return an accessible source.")}</EmptyPart>;
  return (
    <Sources className="message-sources" defaultOpen={false}>
      <SourcesTrigger count={items.length}>
        <span>{translateUi("参考了", "Referenced ")} {items.length} {translateUi("个来源", " sources")}</span>
      </SourcesTrigger>
      <SourcesContent>
        {items.map((item) =>
          item.isDocument ? (
            <button
              className="message-source-item"
              key={`${item.href}-${item.locator}`}
              onClick={() => navigate(item.href)}
              type="button"
            >
              <FileText className="size-3.5 flex-none" />
              <span className="min-w-0">
                <strong className="block truncate font-medium">{item.filename}</strong>
                {item.locator ? (
                  <small className="block truncate text-[10px] text-muted-foreground">
                    {item.locator}
                  </small>
                ) : null}
                {item.quote ? (
                  <small className="mt-0.5 line-clamp-2 block text-[11px] leading-4 text-muted-foreground">
                    {item.quote}
                  </small>
                ) : null}
              </span>
              <ExternalLink className="ml-auto size-3.5 flex-none opacity-60" />
            </button>
          ) : item.imageUrl ? (
            <a
              className="message-source-item"
              href={item.href}
              key={`${item.title}-${item.href}`}
              rel="noreferrer"
              target="_blank"
            >
              <img
                alt=""
                className="size-8 flex-none rounded object-cover"
                loading="lazy"
                referrerPolicy="no-referrer"
                src={item.imageUrl}
              />
              <span className="min-w-0">
                <strong className="block truncate font-medium">{item.title}</strong>
                <small className="block truncate font-mono text-[10px] text-muted-foreground">
                  {decodeUrlForDisplay(item.href)}
                </small>
              </span>
              <ExternalLink className="ml-auto size-3.5 flex-none opacity-60" />
            </a>
          ) : (
            <Source
              href={item.href}
              key={`${item.title}-${item.href}`}
              title={item.title}
            />
          ),
        )}
      </SourcesContent>
    </Sources>
  );
}

type CitationLookup = {
  byFileId: Map<string, SourceItem[]>;
  byWebIndex: Map<number, SourceItem>;
  webIndexes: Set<number>;
};

// Streamdown memoizes unchanged Markdown blocks. Context lets late source
// metadata reach their citations without remounting text or an open card.
const CitationLookupContext = createContext<CitationLookup | null>(null);

function buildCitationLookup(
  parts: MessagePart[] | undefined,
  workspaceId: string,
): CitationLookup {
  const byFileId = new Map<string, SourceItem[]>();
  const byWebIndex = new Map<number, SourceItem>();
  const webIndexes = new Set<number>();
  if (!parts) return { byFileId, byWebIndex, webIndexes };
  let webOrdinal = 0;
  for (const part of parts) {
    if (part.type !== "source_list") continue;
    const items = collectSourceItems(part.data, workspaceId);
    for (const item of items) {
      if (item.fileId) {
        const list = byFileId.get(item.fileId) ?? [];
        list.push(item);
        byFileId.set(item.fileId, list);
        continue;
      }
      if (!item.href) continue;
      webOrdinal += 1;
      const index =
        typeof item.index === "number" && item.index >= 1 ? item.index : webOrdinal;
      if (!byWebIndex.has(index)) {
        byWebIndex.set(index, { ...item, index });
        webIndexes.add(index);
      }
    }
  }
  return { byFileId, byWebIndex, webIndexes };
}

/** Source-list parts retain object identity while text deltas arrive. Reusing
 * this lookup keeps the streaming markdown renderer and its link components
 * stable instead of rebuilding its parser on every text update. */
function useCitationLookup(
  parts: MessagePart[] | undefined,
  workspaceId: string,
): CitationLookup {
  const cache = useRef<{
    workspaceId: string;
    sourceParts: MessagePart[];
    lookup: CitationLookup;
  } | null>(null);
  const sourceParts = (parts ?? []).filter((part) => part.type === "source_list");
  const current = cache.current;
  const unchanged =
    current?.workspaceId === workspaceId &&
    current.sourceParts.length === sourceParts.length &&
    current.sourceParts.every((part, index) => part === sourceParts[index]);
  if (!unchanged) {
    cache.current = {
      workspaceId,
      sourceParts,
      lookup: buildCitationLookup(sourceParts, workspaceId),
    };
  }
  return cache.current!.lookup;
}

function DocumentCitation({
  fileId,
  locators,
}: {
  fileId: string;
  locators: string;
}) {
  useUiLocale();
  const lookup = useContext(CitationLookupContext)!;
  const { workspaceId } = useAuth();
  const sources = lookup.byFileId.get(fileId) ?? [];
  const preferred = sources.find((item) =>
    item.locator && locators &&
    (locators.includes(item.locator) || item.locator.includes(locators.split(/[、,，]/)[0] ?? "")),
  ) ?? sources[0];
  const filename = preferred?.filename || preferred?.title || translateUi("引用文档", "Referenced document");
  const href = documentHref(workspaceId, fileId, {
    chunkId: preferred?.chunkId || undefined,
    locator: preferred?.locator || locators || undefined,
  });
  return (
    <Citation sources={[{
      id: fileId, url: href, title: filename, siteName: filename,
      kind: "document", locator: locators || preferred?.locator,
    }]} />
  );
}

function WebCitation({ indexes }: { indexes: number[] }) {
  const lookup = useContext(CitationLookupContext)!;
  const sources: CitationSource[] = indexes.map((index) => {
    const item = lookup.byWebIndex.get(index);
    return {
      id: String(index),
      url: item?.href ?? "",
      title: item?.title || `来源 ${index} 不可用`,
      siteName: item?.siteName,
      faviconUrl: item?.faviconUrl,
      publishedAt: item?.publishedAt,
    };
  });
  return <Citation sources={sources} />;
}

export function TextWithCitations({
  content,
  siblingParts,
  className,
  codeHighlight = "shiki",
  streaming = false,
  streamEpoch,
  safeDocument = false,
}: {
  content: string;
  siblingParts?: MessagePart[];
  className?: string;
  codeHighlight?: CodeHighlightMode;
  streaming?: boolean;
  streamEpoch?: object;
  safeDocument?: boolean;
}) {
  useUiLocale();
  const { workspaceId } = useAuth();
  const { sessionId } = useParams();
  const sessionFiles = useQuery({
    queryKey: ["workspaces", workspaceId, "sessions", sessionId, "files"],
    queryFn: () => listSessionFiles(sessionId!),
    enabled: Boolean(sessionId && sessionId !== "new" && /(?<!!)\[[^\]\n]+\]\(\s*sandbox:/i.test(content)),
    staleTime: 10_000,
  });
  const lookup = useCitationLookup(siblingParts, workspaceId);
  const { markdown } = useMemo(() => {
    const resolved = content.replace(/(?<!!)\[([^\]\n]+)\]\(\s*sandbox:([^)\s]+)\s*\)/gi, (match, label: string, rawPath: string) => {
      const path = rawPath.replace(/^\.?\//, "");
      const artifact = [...(siblingParts ?? [])].reverse().find((part) =>
        part.type === "sandbox_artifact" &&
        part.data?.path === path &&
        typeof part.data.file_id === "string" &&
        part.data.size_bytes !== 0
      );
      const sessionFile = sessionFiles.data?.find((file) => file.path === path && file.file_id && file.size_bytes !== 0);
      const fileId = artifact?.data?.file_id ?? sessionFile?.file_id;
      return fileId ? `[${label}](/__sandbox_file__/${encodeURIComponent(String(fileId))}/${encodeURIComponent(path.split("/").pop() || "download")})` : match;
    });
    return rewriteAllCitations(resolved, lookup.webIndexes, streaming);
  }, [content, lookup.webIndexes, sessionFiles.data, siblingParts, streaming]);

  const components = useMemo<ComponentProps<typeof MessageResponse>["components"]>(
    () => ({
      a: ({ href, children, ...props }) => {
        if (isDocumentCitationHref(href)) {
          const parsed = parseDocumentCitationHref(href ?? "");
          if (parsed) {
            return (
              <DocumentCitation
                fileId={parsed.fileId}
                locators={parsed.locators}
              />
            );
          }
        }
        if (isWebCitationHref(href)) {
          const parsed = parseWebCitationHref(href ?? "");
          if (parsed) {
            return <WebCitation indexes={parsed.indexes} />;
          }
        }
        return <MessageLink {...props} href={href}>{children}</MessageLink>;
      },
      ol: MarkdownOrderedList,
      ul: MarkdownUnorderedList,
      li: MarkdownTaskListItem,
      input: MarkdownTaskCheckbox,
      img: ({ src, alt, ...props }) => {
        if (safeDocument) return <span>{alt}</span>;
        if (
          typeof src === "string" &&
          src.toLowerCase().startsWith("sandbox:")
        ) {
          // Inline-downloaded image markers are replaced by real image parts
          // once the turn finalizes; render a subtle placeholder meanwhile so
          // the stream never shows a broken-image icon.
          return (
            <span
              aria-label={alt ?? translateUi("图片加载中", "Loading image")}
              className="inline-flex h-24 w-44 items-center justify-center rounded-lg border border-dashed border-muted bg-muted/30 px-3 text-xs text-muted-foreground"
            >
              {translateUi("正在嵌入图片…", "Embedding image…")}
            </span>
          );
        }
        const imgClassName = typeof props.className === "string" ? props.className : undefined;
        return <img alt={alt} src={src} {...props} className={cn("max-w-full h-auto", imgClassName)} />;
      },
      pre: (props: MarkdownPreProps) => safeDocument ? <pre className={props.className}>{props.children}</pre> : <PreviewableMarkdownPre {...props} />,
    }),
    [safeDocument, uiLocale()],
  );

  // A replay can mark already-rendered text as streaming before its first
  // text delta. Keep the settled tree (and its open citations) during that
  // metadata-only update. Activate incremental rendering on the first text
  // change and retain it through completion.
  const [settledText, setSettledText] = useState<string | null>(
    () => streaming && !safeDocument ? null : content,
  );
  const useIncremental = !safeDocument && (
    settledText === null || (streaming && content !== settledText)
  );
  if (!safeDocument && settledText !== null) {
    if (useIncremental) setSettledText(null);
    else if (!streaming && content !== settledText) setSettledText(content);
  }

  return (
    <CitationLookupContext.Provider value={lookup}>
      <div className={cn("message-text-block", className)}>
        <div data-message-selectable-text>
          {useIncremental ? (
            <IncrementalMarkdown
              codeHighlight="plain"
              components={components}
              epoch={streamEpoch}
              text={markdown}
            />
          ) : (
            <MessageResponse
              className={cn("min-w-0", className)}
              skipHtml={safeDocument || undefined}
              codeHighlight={codeHighlight}
              components={components}
            >
              {markdown}
            </MessageResponse>
          )}
        </div>
      </div>
    </CitationLookupContext.Provider>
  );
}

function UserConfirmationPart({ data }: { data: PartData }) {
  useUiLocale();
  const confirmationId =
    typeof data?.confirmation_id === "string" ? data.confirmation_id : "";
  const skillName =
    typeof data?.skill_name === "string" ? data.skill_name : "";
  const [confirmationText, setConfirmationText] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<"pending" | "submitting" | "confirmed">(
    "pending",
  );
  const [error, setError] = useState("");

  if (!confirmationId || !skillName) {
    return <EmptyPart>{translateUi("删除确认请求无效或已过期。", "The deletion confirmation is invalid or expired.")}</EmptyPart>;
  }
  if (status === "confirmed") {
    return (
      <section className="rounded-xl border border-destructive/30 bg-destructive/5 p-4">
        <strong>{translateUi("Skill 已由用户确认删除", "Skill deletion confirmed by user")}</strong>
      </section>
    );
  }
  return (
    <section
      aria-label={`永久删除 Skill ${skillName}`}
      className="space-y-4 rounded-xl border border-destructive/40 bg-destructive/5 p-4"
    >
      <div>
        <strong className="text-destructive">{translateUi("需要用户本人二次确认", "Personal confirmation required")}</strong>
        <p className="mt-1 text-sm text-muted-foreground">
          {translateUi("永久删除 Skill“", "Permanently delete skill “")}{skillName}{translateUi("”不可恢复。智能体不能代替你完成此操作。", "” cannot be undone. The agent cannot confirm this action for you.")}
        </p>
      </div>
      <Label>
        {translateUi("输入 Skill 名称", "Enter skill name")}
        <Input
          autoComplete="off"
          onChange={(event) => setConfirmationText(event.currentTarget.value)}
          value={confirmationText}
        />
      </Label>
      <Label>
        {translateUi("输入当前账户密码", "Enter your account password")}
        <Input
          autoComplete="current-password"
          onChange={(event) => setPassword(event.currentTarget.value)}
          type="password"
          value={password}
        />
      </Label>
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <Button
        disabled={
          status === "submitting" ||
          confirmationText !== skillName ||
          password.length === 0
        }
        onClick={(event) => {
          if (!event.isTrusted) return;
          setStatus("submitting");
          setError("");
          void confirmSkillDeletion(
            confirmationId,
            confirmationText,
            password,
          )
            .then(() => {
              setPassword("");
              setStatus("confirmed");
            })
            .catch((reason: unknown) => {
              setStatus("pending");
              setError(
                reason instanceof Error ? reason.message : translateUi("删除确认失败", "Deletion confirmation failed"),
              );
            });
        }}
        variant="destructive"
      >
        {status === "submitting" ? translateUi("正在确认…", "Confirming…") : translateUi("由我本人确认永久删除", "I confirm permanent deletion")}
      </Button>
    </section>
  );
}

function ImagePart({ data, status }: { data: PartData; status: string }) {
  useUiLocale();
  const directSrc = safeHref(data?.src ?? data?.url);
  const fileId = typeof data?.file_id === "string" ? data.file_id : "";
  const { source: fileSrc } = useFileStreamUrl(directSrc ? undefined : fileId);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const title = typeof data?.title === "string" ? data.title : translateUi("图片任务", "Image task");
  const alt = typeof data?.alt === "string" ? data.alt : title;
  const src = directSrc || fileSrc;
  return (
    <figure className="message-image-thumb">
      {src && status === "completed" ? (
        <>
          <button
            aria-label={`放大预览 ${title}`}
            className="message-image-thumb__frame"
            onClick={() => setLightboxOpen(true)}
            type="button"
          >
            <img alt={alt} src={src} />
            <span className="message-image-thumb__zoom">
              <Maximize2 className="size-3.5" />
            </span>
          </button>
          <figcaption className="message-image-thumb__meta">
            <strong title={title}>{title}</strong>
          </figcaption>
        </>
      ) : (
        <div className="message-image-thumb__state">
          <ImageIcon className="size-6" />
          <strong>{title}</strong>
          <span>{status}</span>
        </div>
      )}
      {src ? (
        <ImageLightbox
          alt={alt}
          dialogTitle={`预览图片 ${title}`}
          onOpenChange={setLightboxOpen}
          open={lightboxOpen}
          src={src}
        />
      ) : null}
    </figure>
  );
}

/**
 * 文档类附件的内置预览弹窗：按需下载内容并复用 FilePreviewCanvas
 * （pdf/word/ppt/xlsx/音频/视频/html/文本 均有浏览器内查看器）。
 */
function AttachmentPreviewDialog({
  fileId, filename, kindLabel, mimeType, onOpenChange, open,
}: {
  fileId: string;
  filename: string;
  kindLabel: string;
  mimeType: string;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  return <FilePreviewDialog fileId={fileId} filename={filename} mimeType={mimeType} open={open} onOpenChange={onOpenChange} description={`${kindLabel} · 内置预览`} />;
}

function AttachmentPart({ data, status }: { data: PartData; status: string }) {
  useUiLocale();
  const [downloading, setDownloading] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const fileId = typeof data?.file_id === "string" ? data.file_id : "";
  const href = safeHref(data?.url ?? data?.src);
  const filename =
    typeof data?.filename === "string"
      ? data.filename
      : typeof data?.original_name === "string"
        ? data.original_name
        : translateUi("学习资料", "Learning sources");
  const mediaType =
    typeof data?.mime_type === "string"
      ? data.mime_type
      : typeof data?.media_type === "string"
        ? data.media_type
        : "";
  const previewKind = resolveFilePreviewKind(filename, mediaType);
  const isImage = previewKind === "image";
  const kind = data?.relation === "context_reference"
    ? translateUi("回答引用的上下文", "Context referenced by this response")
    : isImage
      ? translateUi("图片", "Images")
      : mediaType.includes("presentation") || /\.pptx?$/i.test(filename)
        ? translateUi("演示文稿", "Presentation")
        : mediaType.includes("word") || /\.docx?$/i.test(filename)
          ? translateUi("文档", "Document")
          : mediaType || translateUi("文件", "File");
  // 图片走缩略图 + 灯箱；其余类型支持浏览器内预览，unsupported 只能下载。
  const canPreview =
    !isImage && previewKind !== "unsupported" && Boolean(fileId);

  // 图片附件缩略图：优先直接地址，否则按 file_id 拉取内容。
  const { source: imageSrc } = useFileStreamUrl(isImage && !href ? fileId : undefined);
  const imageHref = href || imageSrc;

  async function download() {
    if (downloading) return;
    setDownloading(true);
    try {
      // 移动端 WebView：真实 URL 交给原生下载器（OkHttp 自动附 Bearer，
      // 走原生进度/管理页）。桌面浏览器通过文件票据流式下载。
      if (
        fileId &&
        downloadViaNative(
          toAbsoluteApiUrl(`/api/v1/files/${encodeURIComponent(fileId)}/content`),
          filename,
        )
      ) {
        return;
      }
      const url = fileId ? await fileStreamUrl(fileId) : href;
      if (!url) return;
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
    } finally {
      setDownloading(false);
    }
  }

  if (isImage) {
    return (
      <div className="message-attachment message-attachment--image">
        <button
          aria-label={`预览图片 ${filename}`}
          className="message-attachment__thumb"
          disabled={!imageHref}
          onClick={() => setLightboxOpen(true)}
          type="button"
        >
          {imageHref ? (
            <img alt={filename} src={imageHref} />
          ) : (
            <span className="message-attachment__thumb-placeholder">
              <ImageIcon className="size-5" />
            </span>
          )}
          <span className="message-attachment__thumb-zoom">
            <Maximize2 className="size-3.5" />
          </span>
        </button>
        <div className="message-attachment__footer">
          <span className="message-attachment__meta">
            <strong title={filename}>{filename}</strong>
            <small>{kind}{status !== "completed" ? ` · ${status}` : ""}</small>
          </span>
          <WorkspaceFileLink fileId={fileId} iconOnly />
          <Button
            aria-label={`下载 ${filename}`}
            disabled={downloading || (!fileId && !href)}
            onClick={() => void download()}
            size="icon-sm"
            variant="ghost"
          >
            {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
          </Button>
        </div>
        {imageHref ? (
          <ImageLightbox
            alt={filename}
            dialogTitle={`预览图片 ${filename}`}
            actions={<>
              <WorkspaceFileLink fileId={fileId} iconOnly />
              <Button
                aria-label={`下载 ${filename}`}
                title={translateUi("下载", "Download")}
                disabled={downloading || (!fileId && !href)}
                onClick={() => void download()}
                size="icon-sm"
                variant="ghost"
              >
                {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
              </Button>
            </>}
            onOpenChange={setLightboxOpen}
            open={lightboxOpen}
            src={imageHref}
          />
        ) : null}
      </div>
    );
  }

  return (
    <>
      <div className="message-attachment">
        <span className="message-attachment__icon"><FileText className="size-4" /></span>
        <span className="message-attachment__meta">
          <strong title={filename}>{filename}</strong>
          <small>{kind}{status !== "completed" ? ` · ${status}` : ""}</small>
        </span>
        {canPreview ? (
          <Button
            aria-label={translateUi("预览 {v0}", "Preview {v0}", { v0: String(filename) })}
            onClick={() => setPreviewOpen(true)}
            size="icon-sm"
            title={translateUi("预览", "Preview")}
            variant="ghost"
          >
            <Eye className="size-4" />
          </Button>
        ) : null}
        <WorkspaceFileLink fileId={fileId} iconOnly />
        <Button
          aria-label={`下载 ${filename}`}
          disabled={downloading || (!fileId && !href)}
          onClick={() => void download()}
          size="icon-sm"
          variant="ghost"
        >
          {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
        </Button>
      </div>
      <AttachmentPreviewDialog
        fileId={fileId}
        filename={filename}
        kindLabel={kind}
        mimeType={mediaType}
        onOpenChange={setPreviewOpen}
        open={previewOpen}
      />
    </>
  );
}


function DocumentSelectionPart({ content, data, partId }: { content: string; data: PartData; partId?: string }) {
  useUiLocale();
  const filename = stringField(data, "filename") || translateUi("文档选区", "Document selection");
  const locator =
    stringField(data, "locator_label") ||
    stringField(data, "locator") ||
    translateUi("可验证原文定位", "Verifiable source location");
  const quote = stringField(data, "selected_text") || content;
  return (
    <section className="border-l-2 border-primary bg-muted/35 px-3 py-2 text-xs" aria-label={translateUi("文档选区", "Document selection")}>
      <div className="flex min-w-0 items-center gap-2">
        <Quote className="size-3.5 flex-none" />
        <strong className="truncate">{filename}</strong>
        <span className="ml-auto truncate font-mono text-[10px] text-muted-foreground">{locator}</span>
      </div>
      <ExpandableContent
        className="mt-1"
        label={translateUi("选区", "Selection")}
        lineLimit={4}
        storageKey={partId ? `learngraph:expanded:selection:${partId}` : undefined}
      >
        <p className="whitespace-pre-wrap leading-5 text-muted-foreground">{quote}</p>
      </ExpandableContent>
    </section>
  );
}

function SelectionQuotePart({ content, data, partId }: { content: string; data: PartData; partId?: string }) {
  useUiLocale();
  const sourceRole = stringField(data, "source_role");
  const sourceLabel = sourceRole === "assistant" ? translateUi("引用模型回答", "Quoted model response") : translateUi("引用会话内容", "Quoted conversation");
  return (
    <blockquote
      aria-label={sourceLabel}
      className="border-l-2 border-primary bg-muted/35 px-3 py-2 text-xs"
    >
      <div className="flex items-center gap-2 font-medium">
        <Quote className="size-3.5 flex-none" />
        <span>{sourceLabel}</span>
      </div>
      <ExpandableContent
        className="mt-1"
        label={translateUi("引用", "Quote")}
        lineLimit={4}
        storageKey={partId ? `learngraph:expanded:selection:${partId}` : undefined}
      >
        <p className="whitespace-pre-wrap leading-5 text-muted-foreground">
          {content}
        </p>
      </ExpandableContent>
    </blockquote>
  );
}

const TOOL_AUTO_CLOSE_DELAY = 1000;

function stringField(data: PartData, field: string) {
  const value = data?.[field];
  return typeof value === "string" ? value.trim() : "";
}

function AgentStepPart({
  content,
  data,
  status,
  streaming,
}: {
  content: string;
  data: PartData;
  status: string;
  streaming: boolean;
}) {
  useUiLocale();
  const title = stringField(data, "title") || stringField(data, "label");
  const summary = stringField(data, "summary");
  // Prefer real model/tool narration; never invent fixed host status copy.
  const detail = content.trim() || summary || title;
  if (!detail) {
    // Empty agent_step is a host bookkeeping shell — hide fixed boilerplate.
    return null;
  }
  const completedLabel = title || detail;
  const label =
    status === "failed"
      ? title || translateUi("智能体步骤失败", "Agent step failed")
      : streaming
        ? title || translateUi("正在执行智能体步骤", "Running agent step")
        : completedLabel;

  return (
    <Reasoning
      className="chat-reasoning chat-agent-step"
      defaultOpen={false}
      isStreaming={streaming}
    >
      <ReasoningTrigger
        aria-label={translateUi("展开或收起智能体步骤", "Expand or collapse agent steps")}
        getThinkingMessage={() => label}
      />
      <ReasoningContent>{detail}</ReasoningContent>
    </Reasoning>
  );
}

function toolDisplayTitle(
  toolName: string | undefined,
  data: PartData,
  selectedNodeLabels: string[],
) {
  const explicit = stringField(data, "title");
  if (explicit) return explicit;
  const documentToolTitles: Record<string, string> = {
    file_inspect: translateUi("查看文档元数据", "View document metadata"),
    file_outline: translateUi("读取文档目录", "Read document contents"),
    file_search: translateUi("检索文档片段", "Search document passages"),
    file_read: translateUi("分段阅读文档", "Read document sections"),
    file_read_table: translateUi("读取文档表格", "Read document tables"),
    file_read_image: translateUi("查看文档页面与插图", "View document pages and figures"),
    file_scan: translateUi("全量扫描文档", "Scan entire document"),
    file_summary: translateUi("读取文档摘要", "Read document summary"),
    read_tool_result: translateUi("恢复工具结果", "Restore tool result"),
  };
  if (toolName && toolName in documentToolTitles) {
    return documentToolTitles[toolName];
  }
  if (toolName === "resolve_learning_context" && selectedNodeLabels.length) {
    return `已读取学习节点 · ${selectedNodeLabels.join("、")}`;
  }
  if (toolName === "search_web" || (toolName && /search|检索|搜索/i.test(toolName))) {
    const input =
      data?.input && typeof data.input === "object" && !Array.isArray(data.input)
        ? (data.input as Record<string, unknown>)
        : null;
    const query = typeof input?.query === "string" ? input.query.trim() : "";
    return query ? `搜索 ${query}` : translateUi("联网搜索", "Web search");
  }
  if (toolName === "sandbox_bash" || toolName === "sandbox_exec" || toolName === "sandbox_run") {
    const input =
      data?.input && typeof data.input === "object" && !Array.isArray(data.input)
        ? (data.input as Record<string, unknown>)
        : null;
    const rawCommand =
      typeof input?.command === "string"
        ? input.command.trim()
        : Array.isArray(input?.argv)
          ? input.argv.map(String).join(" ").trim()
          : "";
    if (rawCommand) {
      const compact = rawCommand.replace(/\s+/g, " ");
      return `沙箱执行 · ${compact.length > 48 ? `${compact.slice(0, 47)}…` : compact}`;
    }
    return translateUi("沙箱执行", "Sandbox execution");
  }
  return toolName ?? translateUi("工具调用", "Tool calls");
}

function isSearchLikeTool(toolName: string | undefined) {
  if (!toolName) return false;
  return (
    toolName === "search_web" ||
    /search|检索|搜索|web_search/i.test(toolName)
  );
}

function ToolCallPart({
  content,
  part,
  streaming,
}: {
  content: string;
  part: MessagePart;
  streaming: boolean;
}) {
  useUiLocale();
  const isPending = part.status === "pending";
  const isRunning = part.status === "streaming" || (isPending && streaming);
  const isAwaitingResult = isRunning || isPending;
  // ChatGPT-style: keep tool rows collapsed by default; user expands for I/O.
  const [open, setOpen] = useState(false);
  const hasStreamedRef = useRef(isRunning);

  useEffect(() => {
    if (isRunning) {
      hasStreamedRef.current = true;
      // Stay collapsed while running — the activity line already surfaces status.
      return;
    }
    if (!hasStreamedRef.current) return;
    const timer = window.setTimeout(() => setOpen(false), TOOL_AUTO_CLOSE_DELAY);
    return () => window.clearTimeout(timer);
  }, [isRunning]);

  const toolName =
    typeof part.data?.tool_name === "string" ? part.data.tool_name : undefined;
  const selectedNodes = Array.isArray(part.data?.selected_nodes)
    ? part.data.selected_nodes.filter(
        (node): node is Record<string, unknown> =>
          Boolean(node) && typeof node === "object",
      )
    : [];
  const selectedNodeLabels = selectedNodes
    .map((node) =>
      typeof node.label === "string" && node.label.trim()
        ? node.label.trim()
        : typeof node.id === "string"
          ? node.id
          : "",
    )
    .filter(Boolean);
  const title = webActivityLabel(part) ?? toolDisplayTitle(toolName, part.data, selectedNodeLabels);
  const searchLike = isSearchLikeTool(toolName);
  const toolInput =
    part.data?.input &&
    typeof part.data.input === "object" &&
    !Array.isArray(part.data.input)
      ? part.data.input
      : toolName === "resolve_learning_context"
        ? {
            node_ids: part.data?.node_ids ?? [],
            selected_nodes: selectedNodes,
            file_ids: part.data?.file_ids ?? [],
            document_selection: part.data?.document_selection ?? null,
            message_selection: part.data?.message_selection ?? null,
          }
        : (part.data ?? {});
  const toolState =
    part.status === "failed"
      ? "output-error"
      : isPending
        ? "input-streaming"
        : isRunning
          ? "input-available"
          : "output-available";

  const rawLiveOutput =
    typeof part.data?.live_output === "string" ? part.data.live_output : "";
  const normalizedLiveOutput = rawLiveOutput
    ? normalizeLiveShellOutput(rawLiveOutput, {
        alreadyTruncated: part.data?.live_output_truncated === true,
      })
    : null;
  const liveOutputText = normalizedLiveOutput?.text ?? "";
  const liveOutputRef = useRef<HTMLPreElement | null>(null);
  const documentScanState = ((): DocumentScanState | null => {
    if (toolName !== "file_scan") return null;
    const direct = part.data?.document_scan;
    if (direct && typeof direct === "object" && "scan_id" in direct && "batches" in direct) {
      return direct as DocumentScanState;
    }
    const rawOut = part.data?.output;
    if (rawOut && typeof rawOut === "object" && "scan_id" in rawOut && "batches" in rawOut) {
      return rawOut as DocumentScanState;
    }
    if (typeof rawOut === "string" && rawOut.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(rawOut);
        if (parsed && typeof parsed === "object" && "scan_id" in parsed && "batches" in parsed) {
          return parsed as DocumentScanState;
        }
      } catch {
        return null;
      }
    }
    return null;
  })();

  useEffect(() => {
    const el = liveOutputRef.current;
    if (el && liveOutputText) {
      el.scrollTop = el.scrollHeight;
    }
  }, [liveOutputText]);

  return (
    <Tool
      className={cn(
        "chat-tool-call",
        searchLike && "chat-tool-call--search",
        isAwaitingResult && "is-running",
        part.status === "failed" && "is-failed",
      )}
      onOpenChange={setOpen}
      open={open}
    >
      <ToolHeader
        taskKey={part.id}
        className="chat-tool-call__header"
        state={toolState}
        title={title}
        toolName={title}
        type="dynamic-tool"
      />
      {isAwaitingResult && liveOutputText ? (
        <div
          className="mx-3 mb-2 rounded-lg border border-border/60 bg-muted/50 px-2.5 py-2"
          data-live-shell-output="true"
        >
          <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
            <span>{translateUi("实时输出（尾部）", "Live output (tail)")}</span>
            {normalizedLiveOutput?.truncated ? (
              <span>{translateUi("前面输出已省略", "Earlier output omitted")}</span>
            ) : null}
          </div>
          <pre
            ref={liveOutputRef}
            className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-4 text-foreground/90"
          >
            {liveOutputText}
          </pre>
        </div>
      ) : null}
      {documentScanState ? <DocumentScanProgress initialScan={documentScanState} /> : null}
      <ToolContent>
        {/*
          Only mount I/O bodies while expanded. Collapsed tools used to keep
          full JSON + Shiki trees for every agent step in long sessions.
        */}
        {open ? (
          <>
            <ToolInput input={toolInput} />
            {isAwaitingResult ? (
              <p
                aria-live="polite"
                className="text-xs text-muted-foreground"
                role="status"
              >
                {translateUi("正在等待工具结果…", "Waiting for tool result…")}
              </p>
            ) : (
              <ToolOutput
                errorText={
                  part.status === "failed"
                    ? content || translateUi("工具调用失败", "Tool call failed")
                    : undefined
                }
                output={
                  part.status === "failed"
                    ? part.data?.output
                    : (part.data?.output ??
                      (content || translateUi("未返回可展示的工具输出", "No displayable tool output returned")))
                }
              />
            )}
          </>
        ) : null}
      </ToolContent>
    </Tool>
  );
}

function WebFetchAuthorizationCard({ data }: { data: FetchAuthorizationData }) {
  useUiLocale();
  const requestId = data.authorization_request_id ?? "";
  const [state, setState] = useState<"pending" | "submitting" | "approved" | "denied">(
    data.authorization_status === "approved" || data.decision === "allow_once" || data.decision === "allow_always"
      ? "approved"
      : data.authorization_status === "denied" || data.decision === "deny"
        ? "denied"
        : "pending",
  );
  const [error, setError] = useState("");
  const decide = async (decision: FetchAuthorizationDecision) => {
    if (!requestId) return;
    setState("submitting");
    setError("");
    try {
      await decideFetchAuthorization(requestId, decision);
      if (decision !== "deny" && data.resume_mode === "server") {
        await resumeFetchAuthorization(requestId);
      } else if (decision !== "deny" && data.requested_url && data.resume_mode !== "server") {
        window.dispatchEvent(new CustomEvent("learngraph:compose", {
          detail: { content: `已批准读取 ${data.requested_url}，请继续使用 ${data.tool_name === "read_paper" ? translateUi("read_paper（沿用上一轮的 provider 和 paper_id）读取论文原文", "Read the paper with read_paper using the previous provider and paper_id") : data.tool_name === "browser_read_page" ? translateUi("browser_read_page 获取网页内容", "Read the page with browser_read_page") : translateUi("fetch_web_page 获取网页内容", "Read the page with fetch_web_page")}。`, autoSend: true },
        }));
      }
      // Refresh persisted history after every decision (including deny) so a
      // remount or a second browser shows the terminal card, not a live one.
      window.dispatchEvent(
        new CustomEvent("learngraph:refresh-messages"),
      );
      setState(decision === "deny" ? "denied" : "approved");
      toast.success(
        decision === "allow_always"
          ? translateUi("已加入你的网页抓取白名单", "Added to your web-fetch allowlist")
          : decision === "allow_once"
            ? translateUi("已允许本次抓取", "Allowed this fetch")
            : translateUi("已拒绝网页抓取", "Web fetch denied"),
      );
    } catch (cause) {
      setState("pending");
      setError(cause instanceof Error ? cause.message : translateUi("授权操作失败", "Permission update failed"));
    }
  };
  if (!requestId) return null;
  if (state === "approved" || state === "denied") {
    return <section className="mt-3 rounded-xl border border-muted p-4 text-sm text-muted-foreground">{state === "approved" ? translateUi("网页抓取已获授权。", "Web fetch authorized.") : translateUi("已拒绝本次网页抓取。", "This web fetch was denied.")}</section>;
  }
  return (
    <section aria-label={translateUi("网页抓取授权", "Web fetch permission")} className="mt-3 space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/25">
      <div>
        <strong className="text-amber-700 dark:text-amber-400">{translateUi("需要网页抓取授权", "Web fetch permission required")}</strong>
        <p className="mt-1 break-words text-sm text-foreground">{data.message_zh || `我将使用${data.tool_label || translateUi("网页抓取工具", "Web fetch tool")}抓取${data.requested_url || "该"}网页，是否批准？`}</p>
        {data.hostname ? <p className="mt-1 text-xs text-muted-foreground">{translateUi("域名：", "Domain: ")}{data.hostname}</p> : null}
      </div>
      {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={state === "submitting"} onClick={() => void decide("allow_once")} size="sm">{state === "submitting" ? "处理中…" : translateUi("本次允许", "Allow once")}</Button>
        <Button disabled={state === "submitting"} onClick={() => void decide("allow_always")} size="sm" variant="outline">{translateUi("以后都允许", "Always allow")}</Button>
        <Button disabled={state === "submitting"} onClick={() => void decide("deny")} size="sm" variant="ghost">{translateUi("拒绝", "Deny")}</Button>
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">
        {translateUi("此授权只放行网页抓取操作（应用层）。若抓取由沙箱容器执行，其网络出站仍受 「Egress 审批」（网络层）约束，两者相互独立。", "This authorizes application-level web fetching only. Sandbox network traffic still requires separate egress approval.")}
      </p>
    </section>
  );
}

function EgressAuthorizationCard({ data }: { data: EgressAuthorizationCardData }) {
  useUiLocale();
  const requestId = data.authorization_request_id ?? "";
  const [state, setState] = useState<"pending" | "submitting" | "approved" | "denied">(
    data.authorization_status === "approved" || data.decision === "allow_once" || data.decision === "allow_always"
      ? "approved"
      : data.authorization_status === "denied" || data.decision === "deny"
        ? "denied"
        : "pending",
  );
  const [error, setError] = useState("");
  const decide = async (decision: EgressAuthorizationDecision) => {
    if (!requestId) return;
    setState("submitting");
    setError("");
    try {
      await decideEgressApproval(requestId, decision);
      if (decision !== "deny" && data.resume_mode === "server") {
        // Server-side resume: re-inject the approval into the suspended Agent
        // turn and re-run the model (D2.1 T4.1).
        await resumeEgressApproval(requestId);
      } else if (decision !== "deny" && data.hostname) {
        // Agent-mode fallback: prompt the model to retry the exact tool request.
        // Trusted downloads bind allow_once to request_spec_sha256 server-side.
        const isAcquisition = data.tool_name === "download_external_image" || data.tool_name === "download_github_source";
        window.dispatchEvent(new CustomEvent("learngraph:compose", {
          detail: {
            content: isAcquisition
              ? `已批准${data.tool_label || translateUi("外部下载工具", "External download tool")}访问主机 ${data.hostname}。请使用与刚才完全相同的参数继续该下载。`
              : `已批准沙箱访问主机 ${data.hostname}。请继续执行刚才需要该主机的命令。`,
            autoSend: true,
          },
        }));
      }
      // Refresh persisted history after every decision (including deny) so a
      // remount or a second browser shows the terminal card, not a live one.
      window.dispatchEvent(new CustomEvent("learngraph:refresh-messages"));
      setState(decision === "deny" ? "denied" : "approved");
      toast.success(
        decision === "allow_always"
          ? translateUi("已加入 Egress 允许列表", "Added to egress allowlist")
          : decision === "allow_once"
            ? translateUi("已允许本次出站访问", "Allowed this outbound request")
            : translateUi("已拒绝出站访问", "Outbound request denied"),
      );
    } catch (cause) {
      setState("pending");
      setError(cause instanceof Error ? cause.message : translateUi("授权操作失败", "Permission update failed"));
    }
  };
  const isAcquisition = data.tool_name === "download_external_image" || data.tool_name === "download_github_source";
  const capabilityLabel = isAcquisition ? (data.tool_label || translateUi("外部下载工具", "External download tool")) : translateUi("沙箱出站访问", "Sandbox outbound access");
  if (!requestId) return null;
  if (state === "approved" || state === "denied") {
    return <section className="mt-3 rounded-xl border border-muted p-4 text-sm text-muted-foreground">{state === "approved" ? `${capabilityLabel}已获授权。` : `已拒绝${capabilityLabel}。`}</section>;
  }
  return (
    <section aria-label={isAcquisition ? translateUi("外部下载授权", "External download permission") : translateUi("沙箱出站授权", "Sandbox egress permission")} className="mt-3 space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/25">
      <div>
        <strong className="text-amber-700 dark:text-amber-400">{translateUi("需要", "Requires ")}{capabilityLabel}{translateUi("授权", "Authorize")}</strong>
        <p className="mt-1 break-words text-sm text-foreground">{data.message_zh || `智能体需要访问主机 ${data.hostname || "该"}主机，是否批准？`}</p>
        {data.hostname ? <p className="mt-1 text-xs text-muted-foreground">{translateUi("主机：", "Host: ")}{data.hostname}</p> : null}
        {data.destination_path ? <p className="mt-1 break-all text-xs text-muted-foreground">{translateUi("写入：", "Written: ")}{data.destination_path}</p> : null}
      </div>
      {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={state === "submitting"} onClick={() => void decide("allow_once")} size="sm">{state === "submitting" ? "处理中…" : translateUi("允许一次", "Allow once")}</Button>
        <Button disabled={state === "submitting"} onClick={() => void decide("allow_always")} size="sm" variant="outline">{translateUi("总是允许", "Always allow")}</Button>
        <Button disabled={state === "submitting"} onClick={() => void decide("deny")} size="sm" variant="ghost">{translateUi("拒绝", "Deny")}</Button>
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">
        {isAcquisition
          ? translateUi("下载由宿主侧受控网关执行；沙箱仍保持断网。允许一次会绑定本次资源请求摘要，重定向到新主机时会再次审批。", "Downloads use a controlled host gateway; the sandbox remains offline. One-time approval is bound to this request. Redirects to another host require approval again.")
          : translateUi("此授权只放行沙箱容器访问该主机的网络流量（网络层）。搜索与网页抓取的应用层白名单相互独立。", "This authorizes sandbox network access to this host only. Search and web-fetch allowlists remain separate.")}
      </p>
    </section>
  );
}

function FetchSetupNoticePart({ data }: { data: PartData }) {
  useUiLocale();
  const { workspaceId } = useAuth();
  const navigate = useNavigate();
  const storageKey = `learngraph:fetch-setup-dismissed:${workspaceId}`;
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });
  if (dismissed) return null;
  const settingsPath =
    typeof data?.settings_path === "string" && data.settings_path
      ? data.settings_path
      : `/w/${workspaceId}/settings/providers`;
  return (
    <section
      aria-label={translateUi("网页抓取未配置提示", "Web fetch not configured")}
      className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-muted bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
    >
      <span className="min-w-0 flex-1">
        {translateUi("本轮已用联网搜索回答。配置网页抓取工具后，可直接读取你发送的网页全文，回答更精准。", "This response used web search. Configure web fetching to read the full pages you share for more precise answers.")}
      </span>
      <Button
        onClick={() => navigate(settingsPath)}
        size="sm"
        variant="outline"
        className="h-7 px-2 text-xs"
      >
        {translateUi("去配置", "Configure")}
      </Button>
      <Button
        onClick={() => {
          try {
            localStorage.setItem(storageKey, "1");
          } catch {
            /* ignore quota/security errors */
          }
          setDismissed(true);
        }}
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-xs"
      >
        {translateUi("不再提示", "Don't show again")}
      </Button>
    </section>
  );
}

function AcknowledgementPart({
  content,
  partId,
  streaming,
}: {
  content: string;
  partId?: string;
  streaming: boolean;
}) {
  useUiLocale();
  const text = content.trim();
  if (!text) return null;
  return (
    <ExpandableContent
      className="chat-acknowledgement-block"
      expandedWhileStreaming
      label={translateUi("说明", "Description")}
      lineLimit={12}
      storageKey={partId ? `learngraph:expanded:ack:${partId}` : undefined}
      streaming={streaming}
    >
      <div
        className={cn(
          "chat-acknowledgement",
          streaming && "chat-acknowledgement--streaming",
        )}
        data-message-selectable-text
      >
        <p>{text}</p>
      </div>
    </ExpandableContent>
  );
}

function SubappEventPart({
  data,
}: {
  data: Record<string, unknown> | null | undefined
}) {
  useUiLocale();
  const eventType = typeof data?.event_type === 'string' ? data.event_type : ''
  const eventId = typeof data?.subapp_event_id === 'string' ? data.subapp_event_id : ''
  return (
    <div className="chat-subapp-event" role="note">
      <span>{translateUi("子应用事件", "Sub-application event")}</span>
      <code>{eventType || eventId || '已接收'}</code>
    </div>
  )
}

function LocalFileReference({ data }: { data: Record<string, unknown> }) {
  const { sessionId } = useParams();
  const [state, setState] = useState<'idle' | 'opening' | 'failed'>('idle');
  const path = typeof data.path === 'string' ? data.path : '';
  const canOpen = Boolean(sessionId && sessionId === data.chat_session_id && path);
  async function reveal() {
    if (!canOpen || !sessionId || state === 'opening') return;
    setState('opening');
    try {
      const result = await openNativeDirectory(sessionId, path.split('/').slice(0, -1).join('/'));
      setState(result.opened ? 'idle' : 'failed');
    } catch {
      setState('failed');
    }
  }
  return <div className="flex min-w-0 items-center gap-3 rounded-lg border p-3 text-sm">
    <div className="min-w-0 flex-1">
      <div className="break-all font-medium">{String(data.title || data.filename || path)}</div>
      <div className="break-all text-xs text-muted-foreground">{path}</div>
      <div className="text-xs text-muted-foreground">{translateUi('本机原件 · 非快照', 'Local file · not a snapshot')}
        {typeof data.size_bytes === 'number' && ` · ${(data.size_bytes / 1048576).toFixed(2)} MiB`}</div>
      {state === 'failed' && <div role="alert" className="text-xs text-destructive">{translateUi('无法打开所在目录', 'Cannot open folder')}</div>}
    </div>
    {canOpen && <button type="button" disabled={state === 'opening'} onClick={reveal}
      title={translateUi('打开所在目录', 'Open containing folder')} aria-label={translateUi('打开所在目录', 'Open containing folder')}
      className="shrink-0 rounded-md p-2 hover:bg-muted disabled:opacity-50"><FolderOpen size={17} /></button>}
  </div>;
}

export function MessagePartRenderer({
  interactive = true,
  onAction,
  part,
  settled,
  siblingParts,
  streaming = false,
}: {
  /** When false, trusted component actions stay disabled (e.g. mid-stream). */
  interactive?: boolean;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  part: MessagePart;
  /** True once the owning assistant message has finished streaming. */
  settled?: boolean;
  /** Sibling parts of the same assistant message (used to resolve inline source groups). */
  siblingParts?: MessagePart[];
  streaming?: boolean;
}) {
  useUiLocale();
  if (isEmptyFileArtifactPart(part)) return null;
  if (
    part.data?.artifact_registry &&
    typeof part.data.artifact_registry === "object" &&
    !Array.isArray(part.data.artifact_registry) &&
    (part.data.artifact_registry as Record<string, unknown>).suppressed === true
  ) {
    return null;
  }
  const rawContent = part.content ?? part.content_delta ?? "";
  // Also clean historical answers and streams whose artifact has not arrived yet.
  const content = part.type === "text"
    ? visibleStreamUIText(rawContent, streaming)
    : rawContent;
  if (isFailedArtifactPart(part)) {
    const label = part.type === "image" ? translateUi("图片生成失败", "Image generation failed") : translateUi("产物生成失败", "Artifact generation failed");
    const title = typeof part.data?.title === "string" ? part.data.title : content;
    const error = typeof part.data?.error_message === "string" ? part.data.error_message : "";
    return (
      <div className="flex items-start gap-2 py-1 text-xs text-muted-foreground" role="status">
        <ShieldAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <div className="min-w-0 break-words">
          <p>{label}{title && title !== label ? ` · ${title}` : ""}</p>
          {error && error !== title && error !== label ? <p className="mt-1 whitespace-pre-wrap">{error}</p> : null}
        </div>
      </div>
    );
  }
  switch (part.type) {
    case "acknowledgement":
      return (
        <AcknowledgementPart content={content} partId={part.id} streaming={streaming} />
      );
    case "svg":
      return part.data?.state === "removed" ? null : <UnifiedArtifactCard part={part} siblingParts={siblingParts} />;
    case "text":
      return content ? (
        <TextWithCitations
          codeHighlight={streaming ? "plain" : "shiki"}
          content={content}
          siblingParts={siblingParts}
          streamEpoch={streamTextEpoch(part)}
          streaming={streaming}
        />
      ) : null;
    case "reasoning_summary":
    case "reasoning_content": {
      const isReasoningSummary = part.type === "reasoning_summary";
      // These parts live inside the outer ThinkingChain fold. Render as a plain
      // step (no nested collapsible) so expanding "正在思考" shows the text.
      if (!content && !streaming) return null;
      return (
        <div
          className="chat-reasoning-step"
          data-reasoning-type={part.type}
          role="status"
        >
          <div className="chat-reasoning-step__label">
            {streaming
              ? isReasoningSummary
                ? translateUi("正在生成推理摘要…", "Generating reasoning summary…")
                : translateUi("思考过程", "Reasoning")
              : isReasoningSummary
                ? translateUi("推理摘要", "Reasoning summary")
                : translateUi("思考过程", "Reasoning")}
          </div>
          {content ? (
            <ExpandableContent
              className="chat-reasoning-step__expandable"
              expandedWhileStreaming
              label={translateUi("思考过程", "Reasoning")}
              lineLimit={18}
              storageKey={`learngraph:expanded:reasoning:${part.id}`}
              streaming={streaming}
            >
              <div className="chat-reasoning-step__body whitespace-pre-wrap">
                {content}
              </div>
            </ExpandableContent>
          ) : streaming ? (
            <div className="chat-reasoning-step__body text-muted-foreground">…</div>
          ) : null}
        </div>
      );
    }
    case "agent_step":
      return (
        <AgentStepPart
          content={content}
          data={part.data}
          status={part.status}
          streaming={streaming}
        />
      );
    case "tool_call":
      return <ToolCallPart content={content} part={part} streaming={streaming} />;
    case "fetch_authorization":
      return <WebFetchAuthorizationCard data={(part.data ?? {}) as FetchAuthorizationData} />;
    case "fetch_setup_notice":
      return <FetchSetupNoticePart data={part.data} />;
    case "egress_authorization":
      return <EgressAuthorizationCard data={(part.data ?? {}) as EgressAuthorizationCardData} />;
    case "graph_context":
      return <GraphContextPart data={part.data} />;
    case "quiz":
      return <QuizPart data={part.data} interactive={interactive && !streaming} onAction={onAction} partId={part.id} />;
    case "source_list":
      return <SourceListPart data={part.data} />;
    case "chart":
      return (
        <Suspense fallback={<div className="answer-preview-placeholder answer-preview-placeholder--chart" role="status">{translateUi("正在加载图表…", "Loading chart…")}</div>}>
          <ChartPart data={part.data} />
        </Suspense>
      );
    case "widget":
      if (
        part.data?.widget === "card.service" &&
        !(
          typeof part.data?.snapshot === "object" &&
          part.data?.snapshot !== null &&
          (part.data.snapshot as Record<string, unknown>).kind === "weather"
        )
      ) {
        return null;
      }
      return <Suspense fallback={<div className="answer-preview-placeholder" role="status">{translateUi("正在加载控件…", "Loading controls…")}</div>}><NativeWidget partId={part.id} data={part.data} interactive={interactive && (settled ?? !streaming) && part.status === "completed"} /></Suspense>;
    case "ui":
      return <StreamUI data={part.data} partId={part.id} siblingParts={siblingParts} interactive={interactive && !streaming} settled={settled ?? !streaming} failed={part.status === "failed"} onAction={onAction} />;
    case "user_confirmation":
      return <UserConfirmationPart data={part.data} />;
    case "component":
      if (
        part.data?.component_type === "weather_card" &&
        siblingParts?.some(
          (sibling) =>
            sibling.type === "widget" &&
            sibling.data?.widget === "card.service" &&
            typeof sibling.data?.snapshot === "object" &&
            sibling.data?.snapshot !== null &&
            (sibling.data.snapshot as Record<string, unknown>).kind === "weather",
        )
      ) {
        return null;
      }
      return (
        <TrustedComponentRenderer
          data={part.data ?? {}}
          fallbackId={part.id}
          interactive={interactive && !streaming}
          onAction={onAction}
        />
      );
    case "subapp_event":
      return <SubappEventPart data={part.data} />;
    case "magic_card": {
      const meta = resolveArtifactMeta(part, siblingParts);
      if (meta.artifactType === "svg") {
        return <UnifiedArtifactCard part={part} meta={meta} siblingParts={siblingParts} streaming={streaming} />;
      }
      return <MagicCardHost data={part.data ?? {}} displayMode={meta.explicitDisplayMode ? meta.displayMode : "inline"} streaming={streaming} />;
    }
    case "sandbox": {
      // Published image files render as inline embedded previews (no manual
      // 预览 click needed); the strip groups adjacent ones side by side.
      if (isSandboxImageArtifactPart(part)) {
        return <SandboxImageArtifact part={part} />;
      }
      const meta = resolveArtifactMeta(part, siblingParts);
      if (
        meta.artifactType === "svg" ||
        (meta.artifactType === "html" && (meta.fileId || meta.previewHtml))
      ) {
        return <UnifiedArtifactCard part={part} meta={meta} siblingParts={siblingParts} streaming={streaming} />;
      }
      const kind = part.data?.kind;
      if (kind === "file" || typeof part.data?.file_id === "string") {
        return <SandboxFileArtifact data={part.data ?? {}} />;
      }
      // Generative card previews prefer the dedicated host so failures stay local.
      if (
        part.data?.runtime === "react-sandbox-v1" ||
        typeof part.data?.card_instance_id === "string"
      ) {
        return <MagicCardHost data={part.data ?? {}} displayMode={meta.explicitDisplayMode ? meta.displayMode : "inline"} streaming={streaming} />;
      }
      return <SandboxArtifact data={part.data ?? {}} streaming={streaming} />;
    }
    case "subapp_artifact":
      return <SandboxArtifact data={part.data ?? {}} streaming={streaming} />;
    case "sandbox_artifact": {
      if (
        part.status === 'completed' &&
        (part.data?.runtime_mode === 'windows_native' || part.data?.runtime_mode === 'macos_native') &&
        part.data.local_reference === true
      ) {
        return <LocalFileReference data={part.data} />;
      }
      if (isSandboxImageArtifactPart(part)) {
        return <SandboxImageArtifact part={part} />;
      }
      const meta = resolveArtifactMeta(part, siblingParts);
      if (
        meta.artifactType === "svg" ||
        (meta.artifactType === "html" && (meta.fileId || meta.previewHtml))
      ) {
        return <UnifiedArtifactCard part={part} meta={meta} siblingParts={siblingParts} streaming={streaming} />;
      }
      return <SandboxFileArtifact data={part.data ?? {}} />;
    }
    case "skill_trigger": {
      const skillName =
        typeof part.data?.skill_name === "string" && part.data.skill_name
          ? part.data.skill_name
          : typeof part.data?.skill_key === "string"
            ? part.data.skill_key
            : "Skill";
      const skillKey =
        typeof part.data?.skill_key === "string" ? part.data.skill_key : "";
      const origin =
        typeof part.data?.origin === "string" ? part.data.origin : "";
      const originLabel =
        origin === "declarative_invoke"
          ? translateUi("声明式调用", "Declarative invocation")
          : origin === "catalog_read"
            ? translateUi("按需加载指令", "Load instructions on demand")
            : translateUi("技能指令生效", "Skill instructions active");
      return (
        <div className="chat-skill-trigger flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-1.5 text-xs">
          <Sparkles className="size-3.5 shrink-0 text-primary" />
          <span className="font-medium">{translateUi("触发了 Skill ·", "Skill activated · ")} {skillName}</span>
          {skillKey && skillKey !== skillName ? (
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {skillKey}
            </span>
          ) : null}
          <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
            {originLabel}
          </span>
        </div>
      );
    }
    case "graph_progress":
      return (
        <div
          className="chat-graph-progress flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
          role="status"
        >
          <LoaderCircle
            aria-hidden="true"
            className={
              part.status === "completed"
                ? "size-4 text-primary"
                : "size-4 animate-spin text-primary"
            }
          />
          <span>
            {content ||
              (part.status === "failed"
                ? translateUi("图谱提案生成失败", "Graph proposal generation failed")
                : translateUi("正在生成图谱提案", "Generating graph proposal"))}
          </span>
        </div>
      );
    case "sandbox_status":
      return <SandboxStatusPart data={part.data} status={part.status} />;
    case "subagent_task":
      return <SubagentTaskPart data={part.data} status={part.status} />;
    case "sticker":
      return <StickerPart data={part.data} />;
    case "image":
      return <ImagePart data={part.data} status={part.status} />;
    case "attachment":
      return <AttachmentPart data={part.data} status={part.status} />;
    case "document_selection":
      return <DocumentSelectionPart content={content} data={part.data} partId={part.id} />;
    case "selection_quote":
      return <SelectionQuotePart content={content} data={part.data} partId={part.id} />;
    case "error":
      return (
        <p className="message-part-error" role="alert">
          {content || translateUi("消息处理失败", "Message processing failed")}
        </p>
      );
    default:
      return (
        <div className="message-part-unknown">
          <p>
            <ShieldAlert className="size-4" />{translateUi("未知 Message Part 已安全降级", "Unknown message part displayed in fallback mode")}
          </p>
          <ExpandableContent label={translateUi("详情", "Details")} lineLimit={18}>
            <pre>{JSON.stringify(part, null, 2)}</pre>
          </ExpandableContent>
        </div>
      );
  }
}
