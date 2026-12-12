import { tx as translateUi } from '@/lib/i18n'
import {
  isFailedArtifactPart,
  isPlanNarrationPart,
  isReasoningTextPart,
  orderChainParts,
} from "@/features/chat/chat-message-parts";
import { webActivityLabel } from "@/lib/web-activity";
import type { MessagePart } from "@/types/sessions";

export type ProcessStageStatus = "running" | "completed" | "failed";

export interface ProcessStage {
  /** Stable identifier across streaming deltas within a message. */
  id: string;
  /** Zero-based stage order in the process timeline. */
  index: number;
  /** Concise stage title derived from reasoning, commentary, or tool intent. */
  title: string;
  /** Compact call/action summary shown while the stage is collapsed at Level-2. */
  summary: string | null;
  /** Execution status of this stage. */
  status: ProcessStageStatus;
  /** True when any part in this stage failed (or the turn failed on this stage). */
  hasFailure: boolean;
  /** True when any part inside this stage is actively streaming or pending. */
  hasRunningPart: boolean;
  /** True when this is the active tail stage before the final answer starts. */
  isCurrent: boolean;
  /** Default automatic expand state for Level-2 (ignoring manual user overrides). */
  autoOpen: boolean;
  /** Ordered parts rendered when this stage is expanded in-place. */
  parts: MessagePart[];
  /** Number of tool_call parts belonging to this stage. */
  toolCount: number;
}

const TOOL_INTENT_LABELS: Record<string, string> = {
  get get_current_time() { return translateUi("获取当前时间", "Get current time") },
  get search_web() { return translateUi("联网搜索", "Web search") },
  get native_web_search() { return translateUi("联网搜索", "Web search") },
  get sandbox_search_web() { return translateUi("联网搜索", "Web search") },
  get search_papers() { return translateUi("搜索论文", "Search papers") },
  get read_paper() { return translateUi("读取论文", "Read paper") },
  get fetch_web_page() { return translateUi("读取网页", "Read web page") },
  get native_web_read() { return translateUi("读取网页", "Read web page") },
  get browser_read_page() { return translateUi("读取网页", "Read web page") },
  get sandbox_fetch() { return translateUi("读取网页", "Read web page") },
  get parallel_web_research() { return translateUi("并行调研", "Parallel research") },
  get search_images() { return translateUi("搜索图片", "Search images") },
  get generate_image() { return translateUi("生成图片", "Generate image") },
  get sandbox_publish_image() { return translateUi("生成图片", "Generate image") },
  get download_external_image() { return translateUi("下载图片", "Download image") },
  get download_github_source() { return translateUi("下载代码仓库", "Download repository") },
  get lg_skill_read() { return translateUi("加载技能", "Load skill") },
  get sandbox_skill_read() { return translateUi("加载技能", "Load skill") },
  get sandbox_skill_list() { return translateUi("查看技能列表", "List skills") },
  get lg_skill_run_script() { return translateUi("运行技能脚本", "Run skill script") },
  get resolve_learning_context() { return translateUi("读取学习上下文", "Read learning context") },
  get canvas_get_render_contract() { return translateUi("获取渲染规范", "Get rendering specification") },
  get canvas_emit_trusted_component() { return translateUi("生成交互组件", "Generate interactive component") },
  get canvas_emit_magic_card() { return translateUi("生成交互卡片", "Generate interactive card") },
  get canvas_render() { return translateUi("生成交互练习", "Generate interactive exercise") },
  get ui_stream() { return translateUi("生成界面内容", "Generate interface content") },
  get artifact_publish_card() { return translateUi("发布交互卡片", "Publish interactive card") },
  get sandbox_publish_web_app() { return translateUi("发布网页产物", "Publish web artifact") },
  get sandbox_publish_file() { return translateUi("发布文件产物", "Publish file artifact") },
  get list_session_files() { return translateUi("查看文件列表", "List files") },
  get desktop_list_files() { return translateUi('查看本机目录','List local directory') },
  get desktop_read_file() { return translateUi('读取本机文件','Read local file') },
  get desktop_shell_exec() { return translateUi('本机命令（需确认）','Native command (confirmation required)') },
  get desktop_shell_action() { return translateUi('本机检查（需确认）','Native diagnostic (confirmation required)') },
  get sandbox_list_files() { return translateUi("查看文件列表", "List files") },
  get read_session_file() { return translateUi("读取文件", "Read file") },
  get sandbox_read_file() { return translateUi("读取文件", "Read file") },
  get sandbox_read_result() { return translateUi("读取执行结果", "Read execution result") },
  get sandbox_write_file() { return translateUi("写入文件", "Write file") },
  get sandbox_edit_file() { return translateUi("编辑文件", "Edit file") },
  get sandbox_append_file() { return translateUi("追加文件", "Append file") },
  get sandbox_apply_patch() { return translateUi("应用代码变更", "Apply code changes") },
  get sandbox_grep() { return translateUi("检索文件内容", "Search file contents") },
  get sandbox_exec() { return translateUi("执行命令", "Run command") },
  get sandbox_run() { return translateUi("执行命令", "Run command") },
  get sandbox_bash() { return translateUi("执行命令", "Run command") },
  get sandbox_subagent() { return translateUi("委派子任务", "Delegate subtask") },
  get sandbox_subagent_status() { return translateUi("查看子任务状态", "Check subtask status") },
  get sandbox_subagent_wait() { return translateUi("等待子任务", "Wait for subtask") },
  get read_memories() { return translateUi("读取记忆", "Read memory") },
  get update_memories() { return translateUi("更新记忆", "Update memory") },
  get propose_memory_draft() { return translateUi("整理记忆", "Organize memory") },
  get search_conversation_history() { return translateUi("检索历史对话", "Search conversation history") },
  get query_memory_timeline() { return translateUi("检索记忆时间线", "Search memory timeline") },
  get read_conversation_segment() { return translateUi("读取对话片段", "Read conversation segment") },
  get search_session_fragments() { return translateUi("检索会话片段", "Search conversation passages") },
  get lg_graph_create() { return translateUi("创建知识图谱", "Create knowledge graph") },
  get lg_graph_propose_change() { return translateUi("生成图谱提案", "Generate graph proposal") },
  get lg_goal_read() { return translateUi("读取学习目标", "Read learning goal") },
  get lg_goal_create() { return translateUi("创建学习目标", "Create learning goal") },
  get lg_goal_confirm() { return translateUi("确认学习目标", "Confirm learning goal") },
  get lg_goal_ask() { return translateUi("确认目标细节", "Confirm goal details") },
  get lg_goal_ask_batch() { return translateUi("确认目标细节", "Confirm goal details") },
  get lg_goal_edit_draft() { return translateUi("修改目标草稿", "Edit goal draft") },
  get search_stickers() { return translateUi("搜索表情", "Search stickers") },
  get send_sticker() { return translateUi("发送表情", "Send sticker") },
};

function isContentlessChainTextPart(part: MessagePart): boolean {
  if (part.type !== "text") return false;
  return !part.content?.trim() && !part.content_delta?.trim();
}

function isPartFailed(part: MessagePart): boolean {
  if (part.status === "failed") return true;
  if (part.type === "subagent_task") {
    const phase = String(
      part.data?.status ?? part.data?.phase ?? "",
    ).toLowerCase();
    if (phase === "failed" || phase === "timed_out") return true;
  }
  return false;
}

function isActivityPart(part: MessagePart): boolean {
  return (
    part.type === "tool_call" ||
    part.type === "skill_trigger" ||
    part.type === "subagent_task" ||
    part.type === "sandbox_status" ||
    part.type === "graph_context" ||
    part.type === "graph_progress" ||
    part.type === "agent_step" ||
    isFailedArtifactPart(part)
  );
}

function cleanSnippet(raw: string, maxChars: number): string {
  const collapsed = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars).trimEnd()}…`;
}

function extractCommentaryTitle(part: MessagePart): string {
  const raw = (part.content ?? part.content_delta ?? "").trim();
  if (!raw) return "";
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "";
  if (!firstLine) return "";
  const cleaned = cleanSnippet(firstLine, 60);
  // Stop at the first sentence delimiter if it keeps a meaningful phrase.
  const sentenceMatch = cleaned.match(/^(.{6,30}?)[。！？；!?;]/);
  if (sentenceMatch?.[1]) {
    return sentenceMatch[1].trim();
  }
  const clauseMatch = cleaned.match(/^(.{8,28}?)[，,]/);
  if (clauseMatch?.[1] && cleaned.length > 32) {
    return clauseMatch[1].trim();
  }
  return cleanSnippet(cleaned, 30);
}

function extractReasoningTitle(
  part: MessagePart,
  options: { requireExplicitHeading: boolean },
): string {
  const raw = (part.content ?? part.content_delta ?? "").trim();
  if (!raw) return "";
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "";
  if (!firstLine) return "";

  const isMarkdownHeading =
    /^#{1,6}\s+\S/.test(firstLine) ||
    /^\*\*[^*]+\*\*$/.test(firstLine) ||
    /^__[^_]+__$/.test(firstLine);

  if (options.requireExplicitHeading && !isMarkdownHeading) {
    return "";
  }
  const cleaned = cleanSnippet(firstLine, 34);
  if (!cleaned) return "";
  return cleaned;
}

export function describeToolIntent(part: MessagePart): string {
  if (isFailedArtifactPart(part)) {
    return part.type === "image" ? translateUi("图片生成异常", "Image generation error") : translateUi("产物生成异常", "Artifact generation error");
  }

  switch (part.type) {
    case "tool_call": {
      const rawWeb = part.data?.web_activity;
      if (rawWeb && typeof rawWeb === "object" && !Array.isArray(rawWeb)) {
        const op = (rawWeb as Record<string, unknown>).operation;
        if (op === "search") return translateUi("联网搜索", "Web search");
        if (op === "fetch" || op === "browser") return translateUi("读取网页", "Read web page");
        const label = webActivityLabel(part);
        if (label) return label;
      }

      const toolName =
        typeof part.data?.tool_name === "string" ? part.data.tool_name.trim() : "";
      const customTitle =
        typeof part.data?.title === "string" ? part.data.title.trim() : "";

      if (customTitle && customTitle !== toolName) {
        return TOOL_INTENT_LABELS[customTitle] ?? customTitle;
      }
      if (toolName && TOOL_INTENT_LABELS[toolName]) {
        return TOOL_INTENT_LABELS[toolName];
      }
      if (toolName) {
        if (/search|检索|搜索/i.test(toolName)) return translateUi("搜索资料", "Search sources");
        if (/read|fetch|paper|browser/i.test(toolName)) return translateUi("读取资料", "Read source");
        if (/write|edit|patch|create/i.test(toolName)) return translateUi("写入变更", "Write changes");
        return toolName;
      }
      return customTitle || translateUi("工具调用", "Tool calls");
    }
    case "skill_trigger": {
      const skillName =
        typeof part.data?.skill_name === "string" && part.data.skill_name.trim()
          ? part.data.skill_name.trim()
          : typeof part.data?.skill_key === "string" && part.data.skill_key.trim()
            ? part.data.skill_key.trim()
            : "";
      return skillName ? `技能 ${skillName}` : translateUi("加载技能", "Load skill");
    }
    case "subagent_task": {
      const title =
        typeof part.data?.title === "string" && part.data.title.trim()
          ? part.data.title.trim()
          : "";
      return title || translateUi("子代理任务", "Subagent task");
    }
    case "sandbox_status":
      return part.data?.auth_required === true ? translateUi("沙箱授权", "Sandbox permission") : translateUi("沙箱执行", "Sandbox execution");
    case "graph_context":
      return translateUi("读取图谱上下文", "Read graph context");
    case "graph_progress": {
      const content = (part.content ?? "").trim();
      return content ? cleanSnippet(content, 24) : translateUi("生成图谱提案", "Generate graph proposal");
    }
    case "agent_step": {
      const title =
        (typeof part.data?.title === "string" && part.data.title.trim()) ||
        (typeof part.data?.label === "string" && part.data.label.trim()) ||
        (part.content ?? "").trim();
      return title ? cleanSnippet(title, 24) : translateUi("智能体步骤", "Agent steps");
    }
    default:
      return translateUi("执行操作", "Execute action");
  }
}

function extractToolHint(part: MessagePart): string | null {
  if (part.type === "tool_call") {
    const input =
      part.data?.input &&
      typeof part.data.input === "object" &&
      !Array.isArray(part.data.input)
        ? (part.data.input as Record<string, unknown>)
        : null;
    const query = typeof input?.query === "string" ? input.query.trim() : "";
    if (query) return cleanSnippet(query, 28);
    const url = typeof input?.url === "string" ? input.url.trim() : "";
    if (url) return cleanSnippet(url, 32);
  }
  if (part.type === "subagent_task") {
    const progress =
      typeof part.data?.progress_summary === "string"
        ? part.data.progress_summary.trim()
        : "";
    if (progress) return cleanSnippet(progress, 32);
  }
  return null;
}

function mergeActivityLabels(
  parts: MessagePart[],
): Array<{ label: string; count: number; samplePart: MessagePart }> {
  const merged: Array<{ label: string; count: number; samplePart: MessagePart }> = [];
  for (const part of parts) {
    if (!isActivityPart(part)) continue;
    const label = describeToolIntent(part);
    const previous = merged[merged.length - 1];
    if (previous && previous.label === label) {
      previous.count += 1;
    } else {
      merged.push({ label, count: 1, samplePart: part });
    }
  }
  return merged;
}

function resolveStageTitleAndSummary(
  parts: MessagePart[],
  commentary: MessagePart | null,
  index: number,
  totalStages: number,
): { title: string; summary: string | null } {
  const reasoningParts = parts.filter(isReasoningTextPart);
  const summaryHeading =
    reasoningParts
      .map((p) =>
        extractReasoningTitle(p, {
          requireExplicitHeading: p.type !== "reasoning_summary",
        }),
      )
      .find(Boolean) || "";

  const commentaryTitle = commentary ? extractCommentaryTitle(commentary) : "";
  const plainReasoningHeading =
    reasoningParts
      .map((p) => extractReasoningTitle(p, { requireExplicitHeading: false }))
      .find(Boolean) || "";

  const mergedActivities = mergeActivityLabels(parts);
  const activityParts = parts.filter(isActivityPart);

  let title = "";
  let titleSource: "reasoning" | "commentary" | "tool" | "fallback" = "fallback";

  if (summaryHeading) {
    title = summaryHeading;
    titleSource = "reasoning";
  } else if (commentaryTitle) {
    title = commentaryTitle;
    titleSource = "commentary";
  } else if (plainReasoningHeading) {
    title = plainReasoningHeading;
    titleSource = "reasoning";
  } else if (mergedActivities.length === 1) {
    title = mergedActivities[0].label;
    titleSource = "tool";
  } else if (mergedActivities.length > 1) {
    if (activityParts.every(isFailedArtifactPart)) {
      title = totalStages === 1 ? translateUi("生成异常", "Generation error") : `执行阶段 ${index + 1}`;
    } else {
      title = totalStages === 1 ? translateUi("执行过程", "Execution activity") : `执行阶段 ${index + 1}`;
    }
    titleSource = "fallback";
  } else {
    title = totalStages === 1 ? translateUi("思考过程", "Reasoning") : `执行阶段 ${index + 1}`;
    titleSource = "fallback";
  }

  let summary: string | null = null;
  if (mergedActivities.length > 0) {
    if (
      mergedActivities.length === 1 &&
      titleSource === "tool" &&
      mergedActivities[0].label === title
    ) {
      if (mergedActivities[0].count > 1) {
        summary = `共 ${mergedActivities[0].count} 次调用`;
      } else {
        summary = extractToolHint(mergedActivities[0].samplePart);
      }
    } else {
      const formatted = mergedActivities
        .slice(0, 3)
        .map((item) => (item.count > 1 ? `${item.label} ${item.count} 次` : item.label));
      if (mergedActivities.length > 3) {
        formatted.push(`等 ${activityParts.length} 项`);
      }
      summary = formatted.join(" · ");
    }
  } else if (commentary && titleSource === "reasoning") {
    const snippet = cleanSnippet(
      commentary.content ?? commentary.content_delta ?? "",
      44,
    );
    if (snippet && snippet !== title) summary = snippet;
  } else if (reasoningParts.length > 0 && titleSource === "commentary") {
    const snippet = plainReasoningHeading;
    summary = snippet && snippet !== title ? snippet : translateUi("包含思考过程", "Includes reasoning");
  } else if (reasoningParts.length > 0 && title !== "思考过程") {
    summary = translateUi("包含思考过程", "Includes reasoning");
  }

  return { title, summary };
}

/**
 * Group ordered thinking-chain parts into semantic execution stages.
 *
 * Rules:
 * - Commentary (`plan_narration`) blocks split stages; leading reasoning before
 *   the first commentary/activity attaches to Stage 0 instead of an empty stage.
 * - New reasoning summaries and tool calls attach to the current stage.
 * - Stage titles reuse existing reasoning summaries, commentary, or tool intents
 *   without issuing any LLM call.
 */
export function buildProcessStages(
  chainParts: MessagePart[],
  options?: {
    messageStatus?: string;
    finalAnswerStarted?: boolean;
  },
): ProcessStage[] {
  const ordered = orderChainParts(chainParts);
  const buckets: Array<{
    parts: MessagePart[];
    commentary: MessagePart | null;
    hasActivity: boolean;
  }> = [];

  let current: {
    parts: MessagePart[];
    commentary: MessagePart | null;
    hasActivity: boolean;
  } | null = null;

  for (const part of ordered) {
    if (isContentlessChainTextPart(part)) {
      continue;
    }

    if (isPlanNarrationPart(part)) {
      if (!current) {
        current = { parts: [part], commentary: part, hasActivity: false };
      } else if (!current.commentary && !current.hasActivity) {
        current.commentary = part;
        current.parts.push(part);
      } else {
        buckets.push(current);
        current = { parts: [part], commentary: part, hasActivity: false };
      }
      continue;
    }

    const active = isActivityPart(part);
    if (!current) {
      current = { parts: [part], commentary: null, hasActivity: active };
    } else {
      current.parts.push(part);
      if (active) current.hasActivity = true;
    }
  }

  if (current) {
    buckets.push(current);
  }

  const isStreaming = options?.messageStatus === "streaming";
  const isMessageFailed = options?.messageStatus === "failed";
  const finalAnswerStarted = options?.finalAnswerStarted === true;

  return buckets.map((bucket, index) => {
    const isLast = index === buckets.length - 1;
    const hasFailure =
      bucket.parts.some(isPartFailed) || (isMessageFailed && isLast);
    const hasRunningPart =
      isStreaming &&
      bucket.parts.some(
        (part) => part.status === "streaming" || part.status === "pending",
      );
    const isCurrent = isStreaming && !finalAnswerStarted && isLast;
    const status: ProcessStageStatus = hasFailure
      ? "failed"
      : hasRunningPart || isCurrent
        ? "running"
        : "completed";
    const autoOpen = hasFailure || hasRunningPart || isCurrent;
    const { title, summary } = resolveStageTitleAndSummary(
      bucket.parts,
      bucket.commentary,
      index,
      buckets.length,
    );
    const toolCount = bucket.parts.filter(
      (part) => part.type === "tool_call",
    ).length;

    return {
      id: `stage-${index}`,
      index,
      title,
      summary,
      status,
      hasFailure,
      hasRunningPart,
      isCurrent,
      autoOpen,
      parts: bucket.parts,
      toolCount,
    };
  });
}
