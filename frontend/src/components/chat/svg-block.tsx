import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { createElement, memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import { NATIVE_SVG_LIMITS, parseNativeSvg, type IllustrationNode } from "@/lib/safe-illustration";
import { extractSvgMetricsFromTree } from "@/components/chat/svg-readability";
import { SvgResponsiveStage } from "@/components/chat/svg-responsive-stage";
import "./svg-block.css";

const ID = /^[a-zA-Z0-9_-]{1,70}$/;
const SAFE_NAME = /^[a-zA-Z][a-zA-Z0-9-]*$/;
const PARENTS = new Set(["g", "text", "tspan"]);
const encoder = new TextEncoder();
const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s: string) => escapeText(s).replace(/"/g, "&quot;").replace(/\r/g, "&#13;").replace(/\n/g, "&#10;").replace(/\t/g, "&#09;");
const opening = (viewBox: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${escapeAttr(viewBox)}">`;

type CanvasNode = { id: string; tag: string; attrs: IllustrationNode["attrs"]; text: string[]; children: CanvasNode[]; depth: number; source: string };

type ParsedNode = { tag: string; parsed: IllustrationNode; source: string; bytes: number; textSize: number };
const parsedNodes = new WeakMap<object, ParsedNode | null>();

function parseNode(value: object): ParsedNode | null {
  if (parsedNodes.has(value)) return parsedNodes.get(value) ?? null;
  const parse = () => {
    const { tag, attrs, text } = value as { tag: unknown; attrs: unknown; text: unknown };
    if (typeof tag !== "string" || !SAFE_NAME.test(tag) || tag === "svg") return null;
    if (!attrs || typeof attrs !== "object" || Array.isArray(attrs) || typeof text !== "string" || text.length > 8000) return null;
    const entries = Object.entries(attrs);
    if (entries.length > 24 || entries.some(([name, content]) => !SAFE_NAME.test(name) || name === "id" || name === "xmlns" || typeof content !== "string" || content.length > NATIVE_SVG_LIMITS.maxBytes)) return null;
    const attributes = entries.map(([name, content]) => ` ${name}="${escapeAttr(content as string)}"`).join("");
    const source = `<${tag}${attributes}>${escapeText(text)}`;
    const markup = `${source}</${tag}>`;
    const parsed = parseNativeSvg(`<svg viewBox="0 0 80 80"><rect/>${markup}</svg>`)?.children[1];
    if (!parsed || typeof parsed === "string") return null;
    return { tag, parsed, source, bytes: encoder.encode(markup).length, textSize: Array.from(text).length };
  };
  const result = parse();
  parsedNodes.set(value, result);
  return result;
}

function svgTree(viewBox: string, incoming: unknown) {
  if (viewBox.length > 256) return null;
  const box = parseNativeSvg(`${opening(viewBox)}<rect/></svg>`);
  if (!box) return null;
  const roots: CanvasNode[] = [];
  const nodes = new Map<string, CanvasNode>();
  let bytes = encoder.encode(`${opening(viewBox)}</svg>`).length, textSize = 0;
  for (const value of Array.isArray(incoming) ? incoming.slice(0, NATIVE_SVG_LIMITS.maxNodes) : []) {
    if (!value || typeof value !== "object") continue;
    const { id, parent_id } = value;
    if (typeof id !== "string" || !ID.test(id) || nodes.has(id)) continue;
    const valid = parseNode(value);
    if (!valid) continue;
    const { tag, parsed, source } = valid;
    const parent = typeof parent_id === "string" ? nodes.get(parent_id) : undefined;
    if (parent_id != null && (!parent || !PARENTS.has(parent.tag) || (parent.tag !== "g" && tag !== "tspan"))) continue;
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > 8 || bytes + valid.bytes > NATIVE_SVG_LIMITS.maxBytes || textSize + valid.textSize > 4000) continue;
    bytes += valid.bytes;
    textSize += valid.textSize;
    const node: CanvasNode = { id, tag, attrs: parsed.attrs, text: parsed.children.filter((child): child is string => typeof child === "string"), children: [], depth, source };
    nodes.set(id, node);
    (parent?.children ?? roots).push(node);
  }
  return { viewBox: box.attrs.viewBox, roots };
}

export function nativeSvgSource(viewBox: unknown, nodes: unknown) {
  const tree = typeof viewBox === "string" ? svgTree(viewBox, nodes) : null;
  if (!tree?.roots.length) return undefined;
  const serialize = (node: CanvasNode): string => `${node.source}${node.children.map(serialize).join("")}</${node.tag}>`;
  const source = `${opening(tree.viewBox)}${tree.roots.map(serialize).join("")}</svg>`;
  return parseNativeSvg(source) ? source : undefined;
}

function renderNode(node: CanvasNode): ReactNode {
  return createElement(node.tag, { ...node.attrs, key: node.id, "data-svg-node": node.id }, ...node.text, ...node.children.map(renderNode));
}

/** Parse "minX minY width height" into a CSS aspect-ratio string. */
export function parseViewBoxAspectRatio(viewBox: unknown): string | undefined {
  if (typeof viewBox !== "string") return undefined;
  const parts = viewBox.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4) return undefined;
  const [, , w, h] = parts;
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return `${w} / ${h}`;
  }
  return undefined;
}

/** One stable SVG canvas; keying by protocol IDs preserves existing DOM nodes. */
export const SVGBlock = memo(function SVGBlock({
  viewBox,
  nodes,
  label,
  className = "unified-artifact-card__native-svg",
  streaming = false,
  onOpenViewer,
}: {
  viewBox: unknown;
  nodes: unknown;
  label: string;
  className?: string;
  streaming?: boolean;
  onOpenViewer?: () => void;
}) {
  useUiLocale();
  const tree = useMemo(() => typeof viewBox === "string" ? svgTree(viewBox, nodes) : null, [viewBox, nodes]);
  const aspectRatio = useMemo(() => parseViewBoxAspectRatio(tree?.viewBox), [tree?.viewBox]);
  const metrics = useMemo(
    () => (tree ? extractSvgMetricsFromTree(tree.viewBox, tree.roots) : null),
    [tree],
  );
  const canvas = useRef<SVGSVGElement>(null);
  const viewportId = useId();
  const [isTall, setIsTall] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const svg = canvas.current;
    if (!svg) return;
    const measure = () => setIsTall(svg.getBoundingClientRect().height > NATIVE_SVG_LIMITS.maxInlineHeight);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(svg);
    return () => observer?.disconnect();
  }, [aspectRatio]);
  if (!tree) return null;
  return <div className="native-svg" data-collapsed={isTall && !expanded || undefined}>
    <SvgResponsiveStage
      className="native-svg__viewport"
      label={label}
      metrics={metrics}
      onOpenViewer={onOpenViewer}
      streaming={streaming}
      viewportId={viewportId}
      viewportStyle={!expanded ? { maxHeight: NATIVE_SVG_LIMITS.maxInlineHeight } : undefined}
    >
      <svg
        aria-label={label}
        className={className}
        preserveAspectRatio="xMidYMid meet"
        ref={canvas}
        role="img"
        style={aspectRatio ? { aspectRatio } : undefined}
        viewBox={tree.viewBox}
      >{tree.roots.map(renderNode)}</svg>
    </SvgResponsiveStage>
    {isTall && <div className="native-svg__footer">
      <button aria-controls={viewportId} aria-expanded={expanded} className="native-svg__toggle" onClick={() => setExpanded(!expanded)} type="button">
        {expanded ? translateUi("收起完整图", "Collapse full diagram") : translateUi("展开完整图", "Expand full diagram")}
      </button>
    </div>}
  </div>;
});
