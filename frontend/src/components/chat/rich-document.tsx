import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { Component, createContext, createElement, memo, useContext, useEffect, useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { TextWithCitations } from "./message-part-renderer";
import { mathMarkdown } from "@/lib/markdown";
import { Button } from "@/components/ui/button";
import { ImageLightbox } from "./image-lightbox";
import { ImageBlock, type ImageFollowUp } from "./image-block";
import { SvgIllustration } from "./svg-illustration";
import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import { StreamUI } from "./stream-ui";
import type { DocumentNode, UISnapshot } from "@/lib/stream-ui";
import type { MessagePart } from "@/types/sessions";
import { StreamUIStateScope, useStreamUIState } from "@/lib/stream-ui-local-state";
import { useBoundText } from "@/lib/data-model-store";
import { simplifyDocument } from "@/genui/presentation-simplifier";
import { DocumentTOC } from "@/genui/document-toc";
import { MessageReadingContext } from "./message-reading";
import { RailList } from "@/genui/rail-list";
import { AnswerIcon } from "./answer-icon";
import "./rich-document.css";

// Rich documents use the existing Markdown/math/code pipeline. Images are
// exclusively resource nodes; raw HTML and HTML previews are never executed.
const ImageActionsContext = createContext<{ followUp?: ImageFollowUp; canSave?: boolean }>({});
const InterruptedContext = createContext(false);
const SiblingPartsContext = createContext<MessagePart[] | undefined>(undefined);
const BlockActionContext = createContext<((blockId: string, payload: Record<string, unknown>) => void) | undefined>(undefined);
class NodeBoundary extends Component<{children: ReactNode}, {failed: boolean}> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p role="alert">{translateUi("此内容暂时无法显示。", "This content is unavailable.")}</p> : this.props.children; }
}
const Markdown = memo(function Markdown({ text }: { text: string }) {
  const siblingParts = useContext(SiblingPartsContext);
  return <TextWithCitations safeDocument content={text} siblingParts={siblingParts} />;
});

function AccordionItem({ node, children }: {node: DocumentNode; children: ReactNode}) {
  useUiLocale();
  const [open, setOpen] = useStreamUIState(`${node.id}:open`, false);
  const label = useBoundText(node.label);
  return <details open={open} onToggle={event => { if (event.currentTarget.open !== open) setOpen(event.currentTarget.open); }}>
    <summary>{node.icon && <AnswerIcon name={node.icon} />}{label || translateUi("展开内容", "Expand content")}</summary>{children}
  </details>;
}

function ResourceImage({ media, fallbackAlt, fallbackSvg, imageVariant = "default", fit = "contain" }: {
  media: DocumentNode["media"][number];
  fallbackAlt: string;
  fallbackSvg: string;
  imageVariant?: DocumentNode["image_variant"];
  fit?: DocumentNode["fit"];
}) {
  useUiLocale();
  const { source, failed: fileFailed } = useFileStreamUrl(media.file_id ?? undefined);
  const src = media.file_id ? source : media.url;
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  // Also protects historical snapshots whose pre-search alt/caption described
  // an intended scene. Every actual photo, including a gallery item, owns its
  // accessible label and caption through the metadata returned with that file.
  const alt = media.title || translateUi("检索图片", "Search images");
  if ((failed || fileFailed) && fallbackSvg) return <SvgIllustration svg={fallbackSvg} alt={fallbackAlt || translateUi("内容示意", "Illustration")} />;
  return <figure className="rich-doc__image" data-image-variant={imageVariant !== "default" ? imageVariant : undefined} data-fit={fit !== "contain" ? fit : undefined}>
    {failed || fileFailed ? <p className="rich-doc__fallback">{alt || media.title} {translateUi("· 图片暂时无法加载", "· Image unavailable")}</p> :
      <button type="button" disabled={!src} className="rich-doc__image-button" onClick={() => setOpen(true)} aria-label={`放大图片：${alt || media.title}`}>
        {!loaded && <span className="rich-doc__image-loading" role="status">{translateUi("正在加载图片…", "Loading image…")}</span>}
        {src && <img src={src} alt={alt || media.title} loading="lazy" decoding="async" referrerPolicy="no-referrer"
          onLoad={() => setLoaded(true)} onError={() => setFailed(true)} />}
      </button>}
    {(media.title || media.attribution || media.source_url) && <figcaption>
      <span>{translateUi("来源标题：", "Source title: ")}</span>
      {media.source_url ? <a href={media.source_url} target="_blank" rel="noopener noreferrer">{media.title || translateUi("图片来源", "Image source")}</a> : media.title}
      {media.attribution && <span> · {media.attribution}</span>}
    </figcaption>}
    {open && src && <ImageLightbox src={src} alt={alt || media.title} dialogTitle={translateUi("图片预览", "Image preview")} open={open} onOpenChange={setOpen} />}
  </figure>;
}

function DocumentImageBlock({ node }: { node: DocumentNode }) {
  const { followUp, canSave } = useContext(ImageActionsContext);
  const settled = useContext(InterruptedContext);
  return <ImageBlock blockId={node.id} layout={node.image_layout ?? undefined} ratio={node.aspect_ratio}
    fit={node.fit} title={node.label} description={node.text} caption={node.caption} maxImages={node.max_images}
    items={node.image_items} media={node.media} state={node.resource_state} reason={node.resource_reason}
    settled={settled} fallbackSvg={node.fallback_svg} onFollowUp={followUp} canSave={canSave} />;
}

function Images({ node }: { node: DocumentNode }) {
  useUiLocale();
  const interrupted = useContext(InterruptedContext);
  const pending = node.resource_state === "pending" && !interrupted;
  const reason = {
    no_results: translateUi("未找到相关图片", "No related images found"), search_failed: translateUi("图片检索暂时失败", "Image search is temporarily unavailable"), download_failed: translateUi("候选图片暂时无法获取", "Candidate images are unavailable"),
    timeout: translateUi("图片检索或获取超时", "Image search or download timed out"), disabled: translateUi("本轮未开启联网检索", "Web search is disabled for this turn"), provider_unavailable: translateUi("尚未配置图片搜索", "Image search is not configured"),
    capacity: translateUi("图片任务繁忙", "Image service is busy"), storage_failed: translateUi("图片暂时无法保存", "Unable to save image right now"), ready: "", "": translateUi("暂无可用图片", "No images available"),
  }[node.resource_reason];
  if (!node.media.length && !pending && node.fallback_svg) return <div>
    <SvgIllustration svg={node.fallback_svg} alt={node.alt || node.label || translateUi("内容示意", "Illustration")} />
  </div>;
  if (!node.media.length) return <figure className="rich-doc__resource" aria-busy={pending}>
    <p role="status">{pending ? translateUi("正在查找相关图片…", "Finding related images…") : node.alt || node.label || translateUi("暂无可用图片", "No images available")}</p>
    {!pending && <p className="rich-doc__fallback">{reason}</p>}
    {!pending && node.caption && <figcaption>{node.caption}</figcaption>}
  </figure>;
  const media = node.type === "image" ? node.media.slice(0, 1) : node.media;
  return <div>
    <div className={node.type === "gallery" ? "rich-doc__gallery" : "rich-doc__image-group"}
      data-image-variant={node.image_variant !== "default" ? node.image_variant : undefined}
      data-fit={node.fit !== "contain" ? node.fit : undefined}>
      {media.map(image => <ResourceImage key={`${image.file_id ?? ""}:${image.url}`} media={image} fallbackAlt={node.alt} fallbackSvg={node.fallback_svg} imageVariant={node.image_variant} fit={node.fit} />)}
    </div>
  </div>;
}

/** Predefined calculations only: no eval, parser-supplied code or network calls. */
function Simulation({ node }: { node: DocumentNode }) {
  useUiLocale();
  const [parameter, setParameter] = useStreamUIState(`${node.id}:parameter`, node.engine === "chase" ? 2 : 1);
  const [step, setStep] = useStreamUIState(`${node.id}:step`, 0);
  const [playing, setPlaying] = useState(false);
  const sorting = node.engine === "sort_steps";
  const frames = useMemo(() => {
    const values = node.values.length ? [...node.values] : [5, 2, 8, 1, 4];
    const states = [[...values]];
    // Bounded insertion-sort trace, intentionally named in the UI.
    for (let i = 1; i < values.length; i++) {
      for (let j = i; j > 0 && values[j - 1] > values[j]; j--) {
        [values[j - 1], values[j]] = [values[j], values[j - 1]];
        states.push([...values]);
      }
    }
    return states;
  }, [node.values]);
  const maxStep = sorting ? frames.length - 1 : 100;
  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => setStep(value => value >= maxStep ? 0 : value + 1), 180);
    return () => window.clearInterval(timer);
  }, [playing, maxStep, setStep]);
  const currentStep = Math.min(step, maxStep);
  const time = currentStep / 10;
  const path = Array.from({ length: 81 }, (_, i) => {
    const x = (i - 40) / 10;
    return `${i ? "L" : "M"}${40 + i * 7},${Math.max(12, Math.min(228, 190 - parameter * x * x * 8))}`;
  }).join(" ");
  return <figure className="rich-doc__simulation">
    {node.label && <figcaption>{node.label}</figcaption>}
    {sorting ? <>
      <p className="rich-doc__caption">{translateUi("插入排序 · 第", "Insertion sort · Step ")} {currentStep} / {maxStep} {translateUi("步", " steps")}{!node.values.length && " · 示例数组"}</p>
      <ol className="rich-doc__array" aria-label={translateUi("当前数组", "Current array")}>{frames[currentStep].map((value, index) => <li key={index}>{value}</li>)}</ol>
    </> : node.engine === "quadratic" ? <>
      <p aria-live="polite">y = {parameter.toFixed(1)}x²</p>
      <svg viewBox="0 0 640 240" role="img" aria-label={translateUi("二次函数图像", "Quadratic function graph")}><path d="M40 190H610 M320 12V228" stroke="currentColor" opacity=".25" /><path d={path} fill="none" stroke="var(--chart-1)" strokeWidth="3" /></svg>
    </> : <>
      <p className="rich-doc__caption">{translateUi("示意模型：领先距离 10，慢者速度 1，追赶者速度可调。", "Example model: lead distance 10, slower speed 1, adjustable chasing speed.")}</p>
      <svg viewBox="0 0 640 160" role="img" aria-label={translateUi("追赶演示", "Chase simulation")}>
        <path d="M32 54H600 M32 112H600" stroke="currentColor" opacity=".2" />
        <circle cx={32 + Math.min(560, time * parameter * 12)} cy="54" r="10" fill="var(--chart-1)" />
        <circle cx={32 + Math.min(560, (10 + time) * 12)} cy="112" r="10" fill="var(--chart-2)" />
        <text x="32" y="28" fill="currentColor">{translateUi("追赶者", "Chaser")}</text><text x="32" y="91" fill="currentColor">{translateUi("领先者", "Leader")}</text>
      </svg>
      <p aria-live="polite">{translateUi("时间", "Time")} {time.toFixed(1)} · {parameter > 1 ? `相遇时间 ${(10 / (parameter - 1)).toFixed(2)}` : translateUi("当前速度无法追上", "Cannot catch up at this speed")}</p>
    </>}
    <div className="rich-doc__controls">
      {!sorting && <>
        <label className="flex items-center gap-2">{node.engine === "quadratic" ? translateUi("系数 a", "Coefficient a") : translateUi("追赶速度", "Chasing speed")}
          <input type="range" min={node.engine === "quadratic" ? -3 : 1} max={node.engine === "quadratic" ? 3 : 5} step="0.1" value={parameter}
            onChange={event => setParameter(Number(event.target.value))} />
        </label>
        <output className="rich-doc__caption">{parameter.toFixed(1)}</output>
      </>}
      {node.engine !== "quadratic" && <>
        <Button type="button" variant="outline" size="sm" onClick={() => setPlaying(value => !value)}>{playing ? translateUi("暂停", "Pause") : "播放"}</Button>
        <Button type="button" variant="ghost" size="sm" disabled={currentStep >= maxStep} onClick={() => setStep(value => Math.min(maxStep, value + 1))}>{translateUi("下一步", "Next")}</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => { setPlaying(false); setStep(0); }}>{translateUi("重置", "Reset")}</Button>
        <label className="flex items-center gap-2">{translateUi("进度", "Progress")}<input type="range" min="0" max={maxStep} value={currentStep} onChange={event => setStep(Number(event.target.value))} /></label>
      </>}
    </div>
    {node.caption && <p className="rich-doc__caption">{node.caption}</p>}
  </figure>;
}

function TabLabel({ child }: { child: DocumentNode }) {
  useUiLocale();
  const label = useBoundText(child.label);
  return <>{child.icon && <AnswerIcon name={child.icon} />}{label || translateUi("内容", "Content")}</>;
}

function Tabs({ node, nodes, render }: { node: DocumentNode; nodes: DocumentNode[]; render: (node: DocumentNode) => React.ReactNode }) {
  useUiLocale();
  const domId = useId();
  const [selected, setSelected] = useStreamUIState(`${node.id}:tab`, "");
  const tabListLabel = useBoundText(node.label);
  const active = nodes.some(child => child.id === selected) ? selected : nodes[0]?.id;
  return <div><div className="rich-doc__tablist" role="tablist" aria-label={tabListLabel || translateUi("内容分组", "Content group")}>
    {nodes.map(child => <button type="button" role="tab" id={`${domId}-${child.id}-tab`} aria-selected={active === child.id}
      aria-controls={`${domId}-${child.id}-panel`} tabIndex={active === child.id ? 0 : -1} key={child.id}
      onClick={() => setSelected(child.id)} onKeyDown={event => {
        const index = nodes.findIndex(item => item.id === active);
        const next = event.key === "ArrowRight" ? (index + 1) % nodes.length : event.key === "ArrowLeft" ? (index + nodes.length - 1) % nodes.length : event.key === "Home" ? 0 : event.key === "End" ? nodes.length - 1 : -1;
        if (next >= 0) { event.preventDefault(); setSelected(nodes[next].id); event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus(); }
      }}><TabLabel child={child} /></button>)}
  </div>{nodes.map(child => <div key={child.id} role="tabpanel" id={`${domId}-${child.id}-panel`} aria-labelledby={`${domId}-${child.id}-tab`} hidden={active !== child.id}>{render(child)}</div>)}</div>;
}

const EmbeddedVisualNode = memo(function EmbeddedVisualNode({
  node,
  scope,
}: {
  node: DocumentNode;
  scope: string;
}) {
  useUiLocale();
  const onBlockExplain = useContext(BlockActionContext);
  const embeddedData = useMemo(
    () =>
      node.visual
        ? {
            ...node.visual,
            protocol: "suip/0.1",
            component: node.type === "diagram" ? "graph" : node.type,
            block_id: node.id,
            revision: 0,
            state: "completed",
          }
        : null,
    [node.visual, node.type, node.id],
  );
  if (!embeddedData) return <p role="status">{node.label || translateUi("等待数据填充…", "Waiting for data…")}</p>;
  return (
    <StreamUI
      embedded
      partId={`${scope}:${node.id}`}
      onAction={onBlockExplain ? (action) => onBlockExplain(node.id, action.payload) : undefined}
      data={embeddedData}
    />
  );
});

const LEAF_NODE_TYPES = new Set([
  "paragraph", "heading", "list", "quote", "code", "math", "divider", "caption",
  "icon", "svg", "image", "image_group", "gallery", "simulation", "interactive",
  "chart", "table", "graph", "diagram", "timeline", "metric", "rail_item",
]);

function sameChildrenList(a: DocumentNode[] | undefined, b: DocumentNode[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const NodeContent = memo(function NodeContent({ node, childrenByParent, scope }: {
  node: DocumentNode; childrenByParent: Map<string | null, DocumentNode[]>; scope: string;
}) {
  useUiLocale();
  const interrupted = useContext(InterruptedContext);
  const boundText = useBoundText(node.type === "code" ? "" : node.text);
  const nodeText = node.type === "code" ? node.text : boundText;
  const nodeLabel = useBoundText(node.label);
  const nodeCaption = useBoundText(node.caption);
  const nodeAlt = useBoundText(node.alt);
  const children = childrenByParent.get(node.id) ?? [];
  const render = (child: DocumentNode) => <div key={child.id} className="rich-doc__node" data-width={child.width}
    data-weight={child.weight > 1 ? child.weight : undefined}
    style={child.weight > 1 ? ({ "--rich-weight": child.weight } as CSSProperties) : undefined}>
    <NodeBoundary><NodeView node={child} childrenByParent={childrenByParent} scope={scope} /></NodeBoundary>
  </div>;
  const body = children.map(render);
  if (node.state === "error") return <p role="alert">{nodeLabel || nodeAlt || translateUi("此内容生成失败，请重试。", "Content generation failed. Please retry.")}</p>;
  if (node.state === "pending" && !nodeText && !body.length && !["feature_list", "step_list", "status_list", "icon", "image_block"].includes(node.type)) return <p className={`rich-doc__resource rich-doc__resource--${node.type}`} role="status">{nodeLabel || translateUi("正在准备内容…", "Preparing content…")}</p>;
  switch (node.type) {
    case "feature_list": case "step_list": case "status_list":
      return <RailList node={node} items={children} interrupted={interrupted} renderText={text => <Markdown text={text} />} />;
    case "icon": return <div className="rich-doc__standalone-icon" data-align={node.align}><AnswerIcon name={node.icon} size="large" label={nodeAlt || nodeLabel} /></div>;
    case "heading": return createElement(`h${node.level}`, {id: `${scope}-${node.id}`, tabIndex: -1, "data-outline-heading": true}, node.icon && <AnswerIcon name={node.icon} />, nodeText || nodeLabel);
    case "caption": return <p className="rich-doc__caption">{nodeText || nodeCaption || nodeLabel}</p>;
    case "paragraph": case "list": return node.icon ? <div className="rich-doc__icon-copy"><AnswerIcon name={node.icon} /><div><Markdown text={nodeText} /></div></div> : <Markdown text={nodeText} />;
    case "quote": return <blockquote><Markdown text={nodeText} /></blockquote>;
    case "code": {
      const fence = "`".repeat(Math.max(3, ...Array.from(nodeText.matchAll(/`+/g), match => match[0].length + 1)));
      return <Markdown text={`${fence}${node.language}\n${nodeText}\n${fence}`} />;
    }
    case "math": return <Markdown text={mathMarkdown(nodeText, node.inline)} />;
    case "divider": return <hr />;
    case "svg":
      return node.svg ? <SvgIllustration alt={nodeAlt || nodeLabel || translateUi("SVG 图形", "SVG graphic")} caption={nodeCaption} displayMode={node.display_mode} label={nodeLabel} svg={node.svg} variant="node" />
        : <p className="rich-doc__resource rich-doc__resource--svg" role="status">{nodeLabel || nodeAlt || translateUi("正在准备图形…", "Preparing graphic…")}</p>;
    case "image_block": return <DocumentImageBlock node={node} />;
    case "image": case "image_group": case "gallery": return <Images node={node} />;
    case "simulation": case "interactive": return <Simulation node={node} />;
    case "chart": case "table": case "graph": case "diagram": case "timeline": case "metric":
      return <EmbeddedVisualNode node={node} scope={scope} />;
    case "tabs": return <Tabs node={node} nodes={children} render={render} />;
    case "accordion": return <div className="rich-doc__stack">{children.map(child => <AccordionItem key={child.id} node={child}>{render(child)}</AccordionItem>)}</div>;
    case "figure": {
      const hasImage = (child: DocumentNode): boolean => ["image", "image_group", "gallery"].includes(child.type)
        || (childrenByParent.get(child.id) ?? []).some(hasImage);
      return <figure data-image-variant={node.image_variant !== "default" ? node.image_variant : undefined}
        data-fit={node.fit !== "contain" ? node.fit : undefined}>{body}{nodeCaption && !children.some(hasImage) && <figcaption>{nodeCaption}</figcaption>}</figure>;
    }
    default: return <section className={`rich-doc__layout rich-doc__${node.type}`} data-align={node.align} data-width={node.width}
      style={{ "--rich-columns": Math.min(node.columns, Math.max(1, children.filter(child => child.width !== "full").length)) } as CSSProperties}>
      {nodeLabel ? <h3 className="rich-doc__section-title">{node.icon && <AnswerIcon name={node.icon} />}{nodeLabel}</h3> : node.icon && <AnswerIcon name={node.icon} />}{nodeText && <Markdown text={nodeText} />}{body}
    </section>;
  }
});

// Keep every node's explicit icon visible, including content without a title slot.
// Stable node keys and the shared state scope preserve controls across patches.
const fallbackIconTypes = new Set(["caption", "quote", "code", "math", "divider", "svg", "image", "image_group", "gallery", "simulation", "interactive", "chart", "table", "graph", "diagram", "timeline", "metric", "tabs", "accordion", "figure"]);
const NodeView = memo(function NodeView(props: {node: DocumentNode; childrenByParent: Map<string | null, DocumentNode[]>; scope: string}) {
  const content = <NodeContent {...props} />;
  return <>{props.node.icon && fallbackIconTypes.has(props.node.type) &&
    <div className="rich-doc__node-icon"><AnswerIcon name={props.node.icon} /></div>}{content}</>;
}, (prev, next) => {
  if (prev.node !== next.node || prev.scope !== next.scope) return false;
  if (LEAF_NODE_TYPES.has(prev.node.type)) return true;
  return sameChildrenList(prev.childrenByParent.get(prev.node.id), next.childrenByParent.get(next.node.id));
});

export default function RichDocument({ snapshot, siblingParts, failed = false, settled = false, onBlockExplain, onImageFollowUp, canSaveImages }: { snapshot: UISnapshot; siblingParts?: MessagePart[]; failed?: boolean; settled?: boolean; onBlockExplain?: (blockId: string, payload: Record<string, unknown>) => void; onImageFollowUp?: ImageFollowUp; canSaveImages?: boolean }) {
  useUiLocale();
  const scope = useContext(StreamUIStateScope);
  const messageOwnsOutline = useContext(MessageReadingContext);
  const sourceSiblingParts = useMemo(() => {
    const sources = siblingParts?.filter((part) => part.type === "source_list");
    return sources && sources.length > 0 ? sources : undefined;
  }, [siblingParts]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const [wasStreamed] = useState(snapshot.state === "streaming" || Boolean(snapshot.preview));
  const blocks = useMemo(() => wasStreamed || snapshot.blocks?.some(node => node.icon) ? snapshot.blocks ?? [] : simplifyDocument(snapshot), [snapshot.blocks, snapshot.state, snapshot.preview, wasStreamed]);
  const headings = blocks.filter(node => node.type === "heading" && node.state !== "pending");
  const childrenByParent = useMemo(() => {
    const result = new Map<string | null, DocumentNode[]>();
    for (const node of blocks) {
      const key = node.parent_id ?? null;
      const siblings = result.get(key) ?? [];
      siblings.push(node); result.set(key, siblings);
    }
    return result;
  }, [blocks]);
  const roots = childrenByParent.get(null) ?? [];
  return <ImageActionsContext.Provider value={{ followUp: onImageFollowUp, canSave: canSaveImages }}><BlockActionContext.Provider value={onBlockExplain}><SiblingPartsContext.Provider value={sourceSiblingParts}><InterruptedContext.Provider value={failed || settled}><div className="rich-doc rich-doc__flow">
    {snapshot.props.icon && <AnswerIcon name={snapshot.props.icon} size="small" label={snapshot.props.title} />}
    {!messageOwnsOutline && headings.length >= 2 && (snapshot.props.toc || snapshot.props.density === "editorial") && <DocumentTOC headings={headings} scope={scope} />}
    {snapshot.props.description && <p>{snapshot.props.description}</p>}
    {roots.length ? roots.map(node => <div key={node.id} className="rich-doc__node" data-width={node.width}
      data-weight={node.weight > 1 ? node.weight : undefined}
      style={node.weight > 1 ? ({ "--rich-weight": node.weight } as CSSProperties) : undefined}>
      <NodeBoundary><NodeView node={node} scope={scope} childrenByParent={childrenByParent} /></NodeBoundary>
    </div>) :
    <p className="rich-doc__resource" role="status">{snapshot.state === "streaming" && !failed && !settled ? translateUi("正在组织内容…", "Organizing content…") : translateUi("暂无可显示的内容", "No content to display")}</p>}
    {snapshot.props.source_note && <p className="rich-doc__caption">{snapshot.props.source_note}</p>}
    {snapshot.props.data_kind === "example" && <p className="rich-doc__caption">{translateUi("示例数据，仅用于说明", "Example data for illustration only")}</p>}
  </div></InterruptedContext.Provider></SiblingPartsContext.Provider></BlockActionContext.Provider></ImageActionsContext.Provider>;
}
