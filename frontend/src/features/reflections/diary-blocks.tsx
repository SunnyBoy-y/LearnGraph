import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { createElement, useMemo, type ReactNode } from "react";
import {
  AppWindow,
  ArrowUpRight,
  BookOpen,
  Box,
  Check,
  LoaderCircle,
  Quote,
  RotateCcw,
  Sparkles,
  Target,
} from "lucide-react";

import { IncrementalMarkdown } from "@/components/ai-elements/incremental-markdown";
import { MagicCardHost } from "@/components/chat/magic-card-host";
import { parseViewBoxAspectRatio } from "@/components/chat/svg-block";
import { SandboxedHtmlFrame } from "@/components/resources/sandboxed-html-frame";
import { Button } from "@/components/ui/button";
import { parseIllustrationSvg, type IllustrationNode } from "@/lib/safe-illustration";
import type {
  ReflectionDiaryBlock,
  ReflectionStrategyProposal,
} from "@/types/reflections";

function renderSafeSvgNode(node: IllustrationNode | string, key: number): ReactNode {
  return typeof node === "string"
    ? node
    : createElement(node.tag, { ...node.attrs, key }, ...node.children.map(renderSafeSvgNode));
}

function SafeJournalSvg({ svg, label }: { svg: string; label?: string }) {
  const tree = useMemo(() => parseIllustrationSvg(svg), [svg]);
  const aspectRatio = parseViewBoxAspectRatio(tree?.attrs.viewBox);
  if (!tree) return null;
  return createElement(
    "svg",
    {
      ...tree.attrs,
      role: "img",
      "aria-label": label || "日记插画",
      preserveAspectRatio: "xMidYMid meet",
      style: aspectRatio ? { aspectRatio } : undefined,
    },
    ...tree.children.map(renderSafeSvgNode),
  );
}

export function DiaryCatEmblem() {
  return (
    <span className="diary-cat-emblem" aria-hidden="true">
      <svg viewBox="0 0 40 40" width="38" height="38" fill="none">
        <circle cx="20" cy="20" r="20" fill="#efe9dc" />
        <path
          d="M11.5 14.5L13.5 9.5L17.2 12.6C18.1 12.3 19 12.2 20 12.2C21 12.2 21.9 12.3 22.8 12.6L26.5 9.5L28.5 14.5C29.5 16 30 17.8 30 19.7C30 25.1 25.6 29 20 29C14.4 29 10 25.1 10 19.7C10 17.8 10.5 16 11.5 14.5Z"
          fill="#d6ba99"
          stroke="#7e664b"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
        <path d="M13.5 14.2L14.5 11.6L16.3 13.2" fill="#e6b7b0" />
        <path d="M26.5 14.2L25.5 11.6L23.7 13.2" fill="#e6b7b0" />
        <line x1="14.6" y1="19.8" x2="17.4" y2="19.8" stroke="#5b4834" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="22.6" y1="19.8" x2="25.4" y2="19.8" stroke="#5b4834" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M19 22.4L20 23.4L21 22.4" stroke="#5b4834" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M18.3 24.4C19.1 25.1 20.9 25.1 21.7 24.4" stroke="#5b4834" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    </span>
  );
}

function HighlightThumb({ icon }: { icon?: string }) {
  if (icon === "cubes") {
    return (
      <div className="diary-highlight-thumb tone-sage" aria-hidden="true">
        <svg viewBox="0 0 64 48" width="56" height="42" fill="none">
          <g stroke="#6b7e62" strokeWidth="1.1" strokeLinejoin="round">
            <polygon points="22,18 30,13 38,18 30,23" fill="#b7c8aa" />
            <polygon points="22,18 30,23 30,32 22,27" fill="#9db38e" />
            <polygon points="38,18 30,23 30,32 38,27" fill="#89a17a" />
            <polygon points="34,11 42,6 50,11 42,16" fill="#c7d5bc" />
            <polygon points="34,11 42,16 42,25 34,20" fill="#a7bc99" />
            <polygon points="50,11 42,16 42,25 50,20" fill="#90a881" />
            <polygon points="14,24 22,19 30,24 22,29" fill="#c3d2b8" />
            <polygon points="14,24 22,29 22,38 14,33" fill="#a4b996" />
            <polygon points="30,24 22,29 22,38 30,33" fill="#8fa780" />
          </g>
        </svg>
      </div>
    );
  }
  if (icon === "window") {
    return (
      <div className="diary-highlight-thumb tone-slate" aria-hidden="true">
        <svg viewBox="0 0 64 48" width="56" height="42" fill="none">
          <rect x="7" y="7" width="50" height="34" rx="5" fill="#ffffff" stroke="#d5dce6" strokeWidth="1.4" />
          <circle cx="13" cy="13" r="1.4" fill="#9aa7ba" />
          <circle cx="17.5" cy="13" r="1.4" fill="#b7c2d1" />
          <circle cx="22" cy="13" r="1.4" fill="#d0d8e3" />
          <line x1="7" y1="18" x2="57" y2="18" stroke="#e4e9f0" strokeWidth="1.2" />
          <rect x="13" y="22.5" width="18" height="3.2" rx="1.6" fill="#9fb0c8" />
          <rect x="13" y="28.5" width="32" height="3.2" rx="1.6" fill="#7c92b0" />
          <rect x="13" y="34.5" width="24" height="3.2" rx="1.6" fill="#c6d1e0" />
        </svg>
      </div>
    );
  }
  if (icon === "book") {
    return (
      <div className="diary-highlight-thumb tone-warm" aria-hidden="true">
        <BookOpen className="h-5 w-5 text-amber-800/70" />
      </div>
    );
  }
  if (icon === "sparkles") {
    return (
      <div className="diary-highlight-thumb tone-sage" aria-hidden="true">
        <Sparkles className="h-5 w-5 text-emerald-800/70" />
      </div>
    );
  }
  return (
    <div className="diary-highlight-thumb tone-slate" aria-hidden="true">
      <AppWindow className="h-5 w-5 text-muted-foreground" />
    </div>
  );
}

interface DiaryBlockStreamProps {
  blocks: ReflectionDiaryBlock[];
  strategyProposals?: ReflectionStrategyProposal[];
  strategyBusyId?: string | null;
  onApplyStrategy?: (changesetId: string) => void;
  onRollbackStrategy?: (changesetId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  nested?: boolean;
}

export function DiaryBlockStream({
  blocks,
  strategyProposals = [],
  strategyBusyId = null,
  onApplyStrategy,
  onRollbackStrategy,
  onOpenSession,
  nested = false,
}: DiaryBlockStreamProps) {
  useUiLocale();
  const strategyById = new Map(
    strategyProposals
      .filter((s) => s.changeset_id)
      .map((s) => [s.changeset_id as string, s]),
  );

  return (
    <div className={`diary-block-stream ${nested ? "is-nested" : ""}`}>
      {blocks.map((block, index) => {
        const key = block.id || `block-${index}`;
        const data = (block.data || {}) as Record<string, unknown>;

        if (block.kind === "divider") {
          return <hr key={key} className="diary-divider" />;
        }

        if (block.kind === "illustration" && block.svg) {
          return (
            <figure
              key={key}
              className={`diary-illustration-frame ${block.tone === "minimal" ? "is-minimal" : ""}`}
            >
              <div className="diary-illustration-svg">
                <SafeJournalSvg svg={block.svg} label={block.caption || block.title || "主题插画"} />
              </div>
              {block.caption && (
                <figcaption className="diary-illustration-caption">
                  {block.caption}
                </figcaption>
              )}
            </figure>
          );
        }

        if (block.kind === "two_column" && !nested) {
          const left = Array.isArray(data.left) ? (data.left as ReflectionDiaryBlock[]) : [];
          const right = Array.isArray(data.right) ? (data.right as ReflectionDiaryBlock[]) : [];
          const ratio = typeof data.ratio === "string" ? data.ratio : "balanced";
          if (left.length === 0 && right.length === 0) return null;
          return (
            <section key={key} className={`diary-two-column is-${ratio}`}>
              <div className="diary-two-column-pane">
                <DiaryBlockStream
                  blocks={left}
                  strategyProposals={strategyProposals}
                  strategyBusyId={strategyBusyId}
                  onApplyStrategy={onApplyStrategy}
                  onRollbackStrategy={onRollbackStrategy}
                  onOpenSession={onOpenSession}
                  nested
                />
              </div>
              <div className="diary-two-column-pane">
                <DiaryBlockStream
                  blocks={right}
                  strategyProposals={strategyProposals}
                  strategyBusyId={strategyBusyId}
                  onApplyStrategy={onApplyStrategy}
                  onRollbackStrategy={onRollbackStrategy}
                  onOpenSession={onOpenSession}
                  nested
                />
              </div>
            </section>
          );
        }

        if (block.kind === "prose") {
          return (
            <section
              key={key}
              className={`diary-prose-block ${block.tone === "warm" ? "is-warm" : block.tone === "muted" ? "is-muted" : ""}`}
            >
              {block.title && <h3 className="diary-subheading">{block.title}</h3>}
              {block.markdown && (
                <div className="diary-prose-markdown">
                  <IncrementalMarkdown text={block.markdown} />
                </div>
              )}
            </section>
          );
        }

        if (block.kind === "quote") {
          const sessionId = typeof data.session_id === "string" ? data.session_id : "";
          return (
            <blockquote key={key} className="diary-quote-block">
              <Quote className="diary-quote-icon h-4 w-4" aria-hidden="true" />
              <div className="diary-quote-body">
                {block.markdown && (
                  <div className="diary-quote-text">
                    <IncrementalMarkdown text={block.markdown} />
                  </div>
                )}
                {(block.caption || (sessionId && onOpenSession)) && (
                  <footer className="diary-quote-footer">
                    {block.caption && <span>{block.caption}</span>}
                    {sessionId && onOpenSession && (
                      <button
                        type="button"
                        className="diary-inline-link"
                        onClick={() => onOpenSession(sessionId)}
                      >
                        回看对话
                        <ArrowUpRight className="h-3 w-3" />
                      </button>
                    )}
                  </footer>
                )}
              </div>
            </blockquote>
          );
        }

        if (block.kind === "callout") {
          const toneClass =
            block.tone === "emphasis"
              ? "is-emphasis"
              : block.tone === "humorous"
                ? "is-humorous"
                : block.tone === "gentle"
                  ? "is-gentle"
                  : "";
          return (
            <div key={key} className={`diary-callout-block ${toneClass}`}>
              {block.title && <div className="diary-callout-title">{block.title}</div>}
              {block.markdown && (
                <div className="diary-callout-text">
                  <IncrementalMarkdown text={block.markdown} />
                </div>
              )}
              {block.caption && (
                <div className="diary-callout-caption">{block.caption}</div>
              )}
            </div>
          );
        }

        if (block.kind === "metrics_strip") {
          const items = Array.isArray(data.items)
            ? (data.items as Array<{ value?: string; label?: string }>)
            : [];
          const keywords = Array.isArray(data.keywords)
            ? (data.keywords as string[]).filter((k) => typeof k === "string" && k.trim())
            : [];
          if (items.length === 0 && keywords.length === 0) return null;
          return (
            <section key={key} className="diary-metrics-section">
              {block.title && <h3 className="diary-subheading">{block.title}</h3>}
              <div className={`diary-metrics-strip ${keywords.length > 0 ? "has-keywords" : ""}`}>
                {items.map((item, idx) => (
                  <div key={`${item.label}-${idx}`} className="diary-metric-item">
                    <span className="diary-metric-value">{item.value ?? "0"}</span>
                    <span className="diary-metric-label">{item.label ?? ""}</span>
                  </div>
                ))}
                {keywords.length > 0 && (
                  <div className="diary-metric-keywords">
                    <span className="diary-metric-label">今日关键词</span>
                    <div className="diary-keyword-tags">
                      {keywords.map((kw) => (
                        <span key={kw} className="diary-keyword-tag">
                          {kw}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </section>
          );
        }

        if (block.kind === "timeline") {
          const items = Array.isArray(data.items)
            ? (data.items as Array<{
                time?: string;
                title?: string;
                detail?: string;
                session_id?: string;
              }>)
            : [];
          if (items.length === 0) return null;
          return (
            <section key={key} className="diary-timeline-section">
              {block.title && <h3 className="diary-subheading">{block.title}</h3>}
              <ol className="diary-timeline-list">
                {items.map((item, idx) => (
                  <li
                    key={`${item.title}-${idx}`}
                    className={`diary-timeline-item ${item.session_id && onOpenSession ? "is-clickable" : ""}`}
                    onClick={() => {
                      if (item.session_id && onOpenSession) {
                        onOpenSession(item.session_id);
                      }
                    }}
                  >
                    <span className="diary-timeline-dot" aria-hidden="true" />
                    <div className="diary-timeline-body">
                      <div className="diary-timeline-head">
                        {item.time && <span className="diary-timeline-time">{item.time}</span>}
                        {item.title && <span className="diary-timeline-title">{item.title}</span>}
                      </div>
                      {item.detail && <p className="diary-timeline-detail">{item.detail}</p>}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          );
        }

        if (block.kind === "chart") {
          const items = Array.isArray(data.items)
            ? (data.items as Array<{
                label?: string;
                value?: number;
                unit?: string;
                tone?: string;
              }>)
            : [];
          if (items.length === 0) return null;
          const maxVal = Math.max(
            1,
            ...items.map((it) => (typeof it.value === "number" && Number.isFinite(it.value) ? it.value : 0)),
          );
          return (
            <section key={key} className="diary-chart-section">
              {block.title && <h3 className="diary-subheading">{block.title}</h3>}
              {block.caption && <p className="diary-diagram-lead">{block.caption}</p>}
              <div className="diary-chart-bars">
                {items.map((item, idx) => {
                  const val = typeof item.value === "number" && Number.isFinite(item.value) ? item.value : 0;
                  const pct = Math.max(4, Math.min(100, Math.round((val / maxVal) * 100)));
                  const tone = typeof item.tone === "string" ? item.tone : "sage";
                  return (
                    <div key={`${item.label}-${idx}`} className="diary-chart-row">
                      <span className="diary-chart-label" title={item.label || ""}>
                        {item.label || ""}
                      </span>
                      <div className="diary-chart-track">
                        <div
                          className={`diary-chart-fill tone-${tone}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="diary-chart-val">
                        {val}
                        {item.unit ?? ""}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        }

        if (block.kind === "html_canvas" && block.html) {
          const height =
            typeof data.height === "number" && data.height >= 120 && data.height <= 640
              ? data.height
              : 260;
          return (
            <figure key={key} className="diary-html-canvas">
              {block.title && <h3 className="diary-subheading">{block.title}</h3>}
              <SandboxedHtmlFrame
                html={block.html}
                title={block.title || "日记视觉画布"}
                className="diary-html-frame"
                scripts={false}
                offline
                initialHeight={height}
              />
              {block.caption && (
                <figcaption className="diary-illustration-caption">{block.caption}</figcaption>
              )}
            </figure>
          );
        }

        if (block.kind === "magic_card") {
          return (
            <section key={key} className="diary-magic-card-wrap">
              <MagicCardHost data={data} hideHeader={Boolean(data.hide_header)} />
            </section>
          );
        }
        if (block.kind === "artifact_highlight") {
          const items = Array.isArray(data.items)
            ? (data.items as Array<{
                title?: string;
                description?: string;
                icon?: string;
                session_id?: string;
                artifact_filename?: string;
              }>)
            : [];
          if (items.length === 0) return null;
          return (
            <section key={key} className="diary-highlights-section">
              {block.title && <h3 className="diary-subheading">{block.title}</h3>}
              <div className="diary-highlights-list">
                {items.map((item, idx) => (
                  <div
                    key={`${item.title}-${idx}`}
                    className={`diary-highlight-row ${item.session_id && onOpenSession ? "is-clickable" : ""}`}
                    onClick={() => {
                      if (item.session_id && onOpenSession) {
                        onOpenSession(item.session_id);
                      }
                    }}
                  >
                    <HighlightThumb icon={item.icon} />
                    <div className="diary-highlight-copy">
                      <div className="diary-highlight-title">{item.title}</div>
                      {item.description && (
                        <div className="diary-highlight-desc">{item.description}</div>
                      )}
                      {item.artifact_filename && (
                        <div className="diary-highlight-meta">{item.artifact_filename}</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          );
        }

        if (block.kind === "diagram") {
          const nodes = Array.isArray(data.nodes)
            ? (data.nodes as string[]).filter(Boolean)
            : [];
          const loopLabel = typeof data.loop_label === "string" ? data.loop_label : "";
          const style = typeof data.style === "string" ? data.style : "flow";
          const centerTitle = typeof data.center_title === "string" ? data.center_title : "";
          const centerSubtitle =
            typeof data.center_subtitle === "string" ? data.center_subtitle : "";
          if (nodes.length === 0) return null;
          if (style === "cycle" && nodes.length >= 3) {
            const top = nodes[0];
            const right = nodes[1];
            const bottom = nodes[2];
            const left = nodes[3] || "";
            return (
              <section key={key} className="diary-diagram-section">
                {block.title && <h3 className="diary-subheading">{block.title}</h3>}
                {block.caption && <p className="diary-diagram-lead">{block.caption}</p>}
                <div className="diary-cycle-diagram" role="img" aria-label={centerTitle || "循环关系图"}>
                  <svg className="diary-cycle-ring" viewBox="0 0 360 220" aria-hidden="true">
                    <ellipse
                      cx="180"
                      cy="110"
                      rx="116"
                      ry="78"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeDasharray="6 6"
                    />
                  </svg>
                  <span className="diary-cycle-node is-top">{top}</span>
                  <span className="diary-cycle-node is-right">{right}</span>
                  <span className="diary-cycle-node is-bottom">{bottom}</span>
                  {left && <span className="diary-cycle-node is-left">{left}</span>}
                  {(centerTitle || centerSubtitle) && (
                    <div className="diary-cycle-center">
                      {centerTitle && <div className="diary-cycle-center-title">{centerTitle}</div>}
                      {centerSubtitle && (
                        <div className="diary-cycle-center-sub">{centerSubtitle}</div>
                      )}
                    </div>
                  )}
                </div>
                {block.markdown && (
                  <div className="diary-prose-markdown mt-3">
                    <IncrementalMarkdown text={block.markdown} />
                  </div>
                )}
              </section>
            );
          }
          return (
            <section key={key} className="diary-diagram-section">
              {block.title && <h3 className="diary-subheading">{block.title}</h3>}
              {block.caption && <p className="diary-diagram-lead">{block.caption}</p>}
              <div className="diary-flow-wrap">
                <div className="diary-flow-nodes">
                  {nodes.map((label, idx) => (
                    <div key={`${label}-${idx}`} className="diary-flow-step">
                      <span className="diary-flow-node">{label}</span>
                      {idx < nodes.length - 1 && (
                        <span className="diary-flow-connector" aria-hidden="true" />
                      )}
                    </div>
                  ))}
                </div>
                {loopLabel && (
                  <div className="diary-flow-loop">
                    <svg
                      className="diary-flow-loop-svg"
                      viewBox="0 0 480 26"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <path
                        d="M 432 2 L 432 20 L 48 20 L 48 5"
                        fill="none"
                        stroke="#8fa391"
                        strokeWidth="1.5"
                        strokeDasharray="4 4"
                        vectorEffect="non-scaling-stroke"
                      />
                      <path
                        d="M 43 10 L 48 3 L 53 10"
                        fill="none"
                        stroke="#6f8773"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>
                    <span className="diary-flow-loop-label">{loopLabel}</span>
                  </div>
                )}
              </div>
              {block.markdown && (
                <div className="diary-prose-markdown mt-3">
                  <IncrementalMarkdown text={block.markdown} />
                </div>
              )}
            </section>
          );
        }

        if (block.kind === "autonomous_plan") {
          const planTitle =
            typeof data.title === "string" && data.title.trim()
              ? data.title
              : block.markdown || "";
          const statusLabel =
            typeof data.status_label === "string" && data.status_label.trim()
              ? data.status_label
              : "待执行";
          const decision = typeof data.decision === "string" ? data.decision : "pending";
          const note =
            typeof data.motivation_note === "string" ? data.motivation_note : "";
          return (
            <section key={key} className="diary-plan-card">
              <div className="diary-plan-header">
                <Target className="h-4 w-4 text-muted-foreground" />
                <span>{block.title || "自主计划"}</span>
              </div>
              {planTitle && <p className="diary-plan-goal">{planTitle}</p>}
              {note && <p className="diary-plan-note">{note}</p>}
              <div className="diary-plan-footer">
                <span className={`diary-status-pill is-${decision}`}>{statusLabel}</span>
                {block.caption && (
                  <span className="diary-plan-caption">{block.caption}</span>
                )}
              </div>
            </section>
          );
        }

        if (block.kind === "strategy_proposal") {
          const csId = typeof data.changeset_id === "string" ? data.changeset_id : "";
          const live = csId ? strategyById.get(csId) : undefined;
          const status = live?.status || (typeof data.status === "string" ? data.status : "validated");
          const title = live?.title || block.title || "候选行为策略";
          const summary = live?.summary || block.markdown || "";
          const isBusy = Boolean(csId && strategyBusyId === csId);
          return (
            <section key={key} className="diary-strategy-card">
              <div className="diary-strategy-top">
                <div className="diary-plan-header">
                  <Box className="h-4 w-4 text-muted-foreground" />
                  <span>{title}</span>
                </div>
                <span className={`diary-status-pill is-${status}`}>
                  {status === "applied"
                    ? translateUi("已启用", "Enabled")
                    : status === "rolled_back"
                      ? "已回滚"
                      : "候选策略"}
                </span>
              </div>
              {summary && <p className="diary-plan-goal">{summary}</p>}
              {csId && (onApplyStrategy || onRollbackStrategy) && (
                <div className="diary-strategy-actions">
                  {status !== "applied" && onApplyStrategy && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => onApplyStrategy(csId)}
                    >
                      {isBusy ? (
                        <LoaderCircle className="mr-1 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="mr-1 h-3.5 w-3.5" />
                      )}
                      启用此策略
                    </Button>
                  )}
                  {status === "applied" && onRollbackStrategy && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={isBusy}
                      onClick={() => onRollbackStrategy(csId)}
                    >
                      <RotateCcw className="mr-1 h-3.5 w-3.5" />
                      回滚策略
                    </Button>
                  )}
                </div>
              )}
            </section>
          );
        }

        return null;
      })}
    </div>
  );
}
