import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { normalizeLiveShellOutput } from "@/features/chat/live-shell-output";
import { webActivityLabel } from "@/lib/web-activity";
import { useEffect, useRef, useState } from "react";
import { ACPToolContent, hasACPToolContent } from "@/features/acp/acp-tool-content";
import { DocumentScanProgress } from "@/components/chat/document-scan-progress";
import type { DocumentScanState } from "@/api/files";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "@/components/ai-elements/tool";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { cn } from "@/lib/utils";
import type { MessagePart } from "@/types/sessions";
import { type PartData, stringField } from "./message-part-data";

const TOOL_AUTO_CLOSE_DELAY = 1000;

export function AgentStepPart({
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

export function ToolCallPart({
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
            <ACPToolContent data={part.data} />
            {isAwaitingResult ? (
              <p
                aria-live="polite"
                className="text-xs text-muted-foreground"
                role="status"
              >
                {translateUi("正在等待工具结果…", "Waiting for tool result…")}
              </p>
            ) : hasACPToolContent(part.data) &&
              part.status !== "failed" &&
              part.data?.output === undefined &&
              !content ? null : (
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

export function AcknowledgementPart({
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

export function SubappEventPart({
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
