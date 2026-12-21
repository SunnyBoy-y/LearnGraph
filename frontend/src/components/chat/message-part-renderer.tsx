import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { lazy, Suspense } from "react";
import { StickerPart } from "./sticker-image";
import { LoaderCircle, ShieldAlert, Sparkles } from "lucide-react";
import { streamTextEpoch } from "@/lib/stream-text-epoch";
import { MagicCardHost } from "@/components/chat/magic-card-host";
import { StreamUI } from "@/components/chat/stream-ui";
import { visibleStreamUIText } from "@/lib/stream-ui";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { isSandboxImageArtifactPart, SandboxImageArtifact } from "@/components/chat/sandbox-image-artifact";
import { SandboxArtifact } from "@/components/chat/sandbox-artifact";
import { SandboxFileArtifact } from "@/components/chat/sandbox-file-artifact";
import { UnifiedArtifactCard } from "@/components/chat/unified-artifact-card";
import { resolveArtifactMeta } from "@/features/chat/response-composer";
import { TrustedComponentRenderer, type TrustedComponentAction } from "@/components/chat/trusted-component-renderer";
import { isEmptyFileArtifactPart, isFailedArtifactPart } from "@/features/chat/chat-message-parts";
import type { MessagePart } from "@/types/sessions";
import type { FetchAuthorizationData } from "@/types/fetch-authorization";
import type { EgressAuthorizationCardData } from "@/types/egress";
import { GraphContextPart, SandboxStatusPart, SubagentTaskPart } from "./agent-status-parts";
import { QuizPart } from "./quiz-part";
import { TextWithCitations, SourceListPart } from "./message-citations";
import {
  LocalFileReference,
  ImagePart,
  AttachmentPart,
  DocumentSelectionPart,
  SelectionQuotePart,
} from "./attachment-parts";
import { AcknowledgementPart, AgentStepPart, ToolCallPart, SubappEventPart } from "./tool-activity-parts";
import {
  WebFetchAuthorizationCard,
  FetchSetupNoticePart,
  EgressAuthorizationCard,
  UserConfirmationPart,
} from "./authorization-parts";

export { TextWithCitations } from "./message-citations";

// recharts 的循环 ESM 导入会被 rolldown 静态合并时求值顺序破坏（module-eval
// TDZ crash，同 streamdown 问题）；ChartPart 独立成按需加载 chunk。
const NativeWidget = lazy(() => import("@/features/chat/native-widget").then((module) => ({ default: module.NativeWidget })));
const ChartPart = lazy(() =>
  import("@/components/chat/chart-part").then((module) => ({
    default: module.ChartPart,
  })),
);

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
