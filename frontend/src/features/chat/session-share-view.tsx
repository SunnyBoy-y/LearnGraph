import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import {
  Check,
  Copy,
  Maximize2,
  Minimize2,
  Moon,
  Sun,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

import { LazyStreamdown } from "@/components/ai-elements/lazy-streamdown";
import { PreviewableMarkdownPre } from "@/components/chat/html-code-preview";
import { StreamUI } from "@/components/chat/stream-ui";
import { UnifiedArtifactCard } from "@/components/chat/unified-artifact-card";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { fetchSharedSession, type SessionShareMessageView, type SessionSharePublicView } from "@/api/session-sharing";
import { documentMarkdown } from "@/genui/document-export";
import { stripRawWebCitations } from "@/lib/document-citations";
import { sandboxedHtmlPreviewDocument } from "@/lib/sandboxed-html-preview";
import { committedNumericPreview, parseUISnapshot, visibleStreamUIText } from "@/lib/stream-ui";

type Part = Record<string, unknown>;

const TEXT_KINDS = new Set(["text", "acknowledgement"]);
const REASONING_KINDS = new Set([
  "reasoning_summary",
  "reasoning_content",
  "agent_step",
]);
const MARKDOWN_COMPONENTS = { pre: PreviewableMarkdownPre };

interface SourceItem {
  title?: string;
  url?: string;
  locator?: string;
  quote?: string;
}

function cleanMessageText(content: string, role: string) {
  const text = visibleStreamUIText(content, false);
  return role === "assistant" ? stripRawWebCitations(text) : text;
}

function textPartContent(part: Part, role: string) {
  return TEXT_KINDS.has(String(part.type))
    ? cleanMessageText(String(part.content ?? ""), role)
    : "";
}

function fallbackMessageText(message: SessionShareMessageView) {
  // The snapshot can contain both the aggregate text and its ordered parts.
  return message.parts.some((part) => part.type === "text" && textPartContent(part, message.role).trim())
    ? ""
    : cleanMessageText(message.content, message.role);
}

function SharedMessageText({ text }: { text: string }) {
  if (!text.trim()) return null;
  return (
    <div className="share-part share-part--text">
      <ExpandableContent label="正文" lineLimit={32}>
        <LazyStreamdown
          codeHighlight="plain"
          components={MARKDOWN_COMPONENTS}
        >
          {text}
        </LazyStreamdown>
      </ExpandableContent>
    </div>
  );
}

function PartRenderer({ part, role }: { part: Part; role: string }) {
  useUiLocale();
  const type = String(part.type ?? "");
  const content = String(part.content ?? "");
  const data = (part.data ?? {}) as Record<string, unknown>;

  if (TEXT_KINDS.has(type)) {
    return <SharedMessageText text={textPartContent(part, role)} />;
  }

  if (type === "ui") {
    const uiPartId =
      typeof part.id === "string" && part.id
        ? part.id
        : `share-ui-${String(data.block_id ?? "block")}`;
    return (
      <div className="share-part share-part--ui">
        <StreamUI
          data={data}
          interactive={false}
          partId={uiPartId}
          settled
        />
      </div>
    );
  }

  if (type === "svg") {
    if (data.state === "removed") return null;
    const title = typeof data.title === "string" && data.title ? data.title : translateUi("SVG 图形", "SVG graphic");
    return (
      <div className="share-part share-part--svg">
        <UnifiedArtifactCard part={{
          id: String(part.id ?? data.block_id ?? "shared-svg"),
          type: "svg", status: "completed", sequence: 0, content: "",
          data: { title, view_box: data.view_box, nodes: data.nodes, state: data.state },
        }} />
      </div>
    );
  }

  if (REASONING_KINDS.has(type)) {
    return (
      <details className="share-reasoning">
        <summary>{translateUi("思考过程", "Reasoning")}</summary>
        <ExpandableContent label={translateUi("思考过程", "Reasoning")} lineLimit={18}>
          <div className="share-reasoning__body">{content}</div>
        </ExpandableContent>
      </details>
    );
  }

  if (type === "source_list") {
    const items = (Array.isArray(data.items) ? data.items : []) as SourceItem[];
    return (
      <div className="share-sources">
        {items.map((item, index) => (
          <div className="share-source" key={index}>
            {item.url ? (
              <a href={item.url} rel="noopener noreferrer" target="_blank">
                [{index + 1}] {item.title || item.url}
              </a>
            ) : (
              <span>
                [{index + 1}] {item.title || item.locator || translateUi("来源", "Source")}
              </span>
            )}
            {item.quote ? <blockquote>{item.quote}</blockquote> : null}
          </div>
        ))}
      </div>
    );
  }

  if (type === "magic_card" || type === "component") {
    const snapshot = data.preview_snapshot as
      | { preview_html?: string }
      | undefined;
    if (snapshot?.preview_html) {
      return (
        <div className="share-card">
          <iframe
            referrerPolicy="no-referrer"
            sandbox="allow-scripts"
            srcDoc={sandboxedHtmlPreviewDocument(snapshot.preview_html, {
              runtimeShim: false,
            })}
            title={translateUi("共享组件", "Shared component")}
          />
        </div>
      );
    }
  }

  // Degraded placeholder for reference-bearing / interactive parts.
  const name = String(data.name ?? "");
  const reason = String(data.reason ?? translateUi("该附件或交互内容未随分享公开", "This attachment or interactive content is not public in this share"));
  return (
    <div className="share-degraded">
      {name ? `${name} · ${reason}` : reason}
    </div>
  );
}

export function SessionShareViewPage() {
  useUiLocale();
  const { token = "" } = useParams();
  const [data, setData] = useState<SessionSharePublicView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fontScale, setFontScale] = useState(1);
  const [dark, setDark] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchSharedSession(token)
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : translateUi("分享不存在、已撤销或已过期", "Share not found, revoked or expired"),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      setIsFullscreen(false);
    } else {
      void document.documentElement.requestFullscreen?.();
      setIsFullscreen(true);
    }
  }, []);

  const toggleDark = useCallback(() => {
    setDark((value) => {
      const next = !value;
      document.documentElement.classList.toggle("dark", next);
      return next;
    });
  }, []);

  const copyText = useMemo(() => data?.messages.flatMap((message) => {
    const parts = message.parts.map((part) => {
      if (part.type === "ui") {
        const snapshot = parseUISnapshot(part.data);
        return snapshot && snapshot.state !== "removed"
          ? documentMarkdown(committedNumericPreview(snapshot)).trim()
          : "";
      }
      return textPartContent(part, message.role);
    });
    const body = [fallbackMessageText(message), ...parts].filter((text) => text.trim()).join("\n\n");
    return body ? [`【${message.role === "user" ? "我" : "AI"}】\n${body}`] : [];
  }).join("\n\n---\n\n") ?? "", [data]);

  const copyAll = useCallback(async () => {
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard unavailable in this context; ignore.
    }
  }, [copyText]);

  return (
    <div aria-label={translateUi("会话分享", "Conversation share")} className="share-view" key={token} role="region" tabIndex={0}>
      <header className="share-view__header">
        <div className="share-view__title">
          <h1>{data?.title || translateUi("对话分享", "Shared conversation")}</h1>
          <span>
            {data
              ? `${data.message_count} 条消息 · 只读分享 · 不含记忆与文件`
              : "LearnGraph"}
          </span>
        </div>
        <div className="share-view__toolbar">
          <button aria-label={translateUi("缩小正文", "Decrease text size")} disabled={fontScale <= 0.75} onClick={() => setFontScale((value) => Math.max(0.75, value - 0.1))} type="button">
            <ZoomOut className="size-4" />
          </button>
          <span className="share-view__scale">{Math.round(fontScale * 100)}%</span>
          <button aria-label={translateUi("放大正文", "Increase text size")} disabled={fontScale >= 1.5} onClick={() => setFontScale((value) => Math.min(1.5, value + 0.1))} type="button">
            <ZoomIn className="size-4" />
          </button>
          <button aria-label={dark ? translateUi("切换浅色模式", "Switch to light mode") : translateUi("切换深色模式", "Switch to dark mode")} onClick={toggleDark} type="button">
            {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
          <button aria-label={isFullscreen ? translateUi("退出全屏", "Exit fullscreen") : translateUi("进入全屏", "Enter fullscreen")} onClick={toggleFullscreen} type="button">
            {isFullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
          </button>
          <button disabled={loading || !!error || !copyText} onClick={() => void copyAll()} type="button">
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
            {copied ? translateUi("已复制", "Copied") : translateUi("复制全文", "Copy full text")}
          </button>
        </div>
      </header>

      {loading ? (
        <div className="share-view__state">{translateUi("正在加载分享…", "Loading share…")}</div>
      ) : error ? (
        <div className="share-view__state share-view__state--error">
          <p>{error}</p>
          <p className="share-view__hint">
            {translateUi("这个链接可能不存在、已被撤销，或已达到查看次数上限。", "This link may not exist, may have been revoked or may have reached its view limit.")}
          </p>
        </div>
      ) : !data?.messages.length ? (
        <div className="share-view__state">{translateUi("该分享没有可显示的消息。", "This share has no messages to display.")}</div>
      ) : (
        <main
          className="share-view__thread"
          style={{ fontSize: `${0.875 * fontScale}rem` }}
        >
          {data.messages.map((message) => (
            <div
              className={
                message.role === "user"
                  ? "share-message share-message--user"
                  : "share-message share-message--assistant"
              }
              key={message.id}
            >
              <div className="share-message__role">
                {message.role === "user" ? "我" : "AI"}
              </div>
              <SharedMessageText text={fallbackMessageText(message)} />
              {message.parts.map((part, index) => (
                <PartRenderer
                  key={String(part.id ?? `part-${index}`)}
                  part={part}
                  role={message.role}
                />
              ))}
            </div>
          ))}
        </main>
      )}

      <footer className="share-view__footer">
        {translateUi("由 LearnGraph 生成 · 只读分享", "Created with LearnGraph · Read-only share")}
      </footer>
    </div>
  );
}
