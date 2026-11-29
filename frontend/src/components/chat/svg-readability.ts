export interface SvgViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SvgMetrics {
  viewBox: SvgViewBox;
  fontSizes: number[];
  hasText: boolean;
}

export interface SvgReadability {
  viewBoxWidth: number;
  viewBoxHeight: number;
  fitScale: number;
  effectiveFontSize: number | null;
  renderedFontSize: number | null;
  minReadableWidth: number;
  isConstrained: boolean;
}

export interface SvgTreeLikeNode {
  tag: string;
  attrs: Record<string, string>;
  text?: readonly string[];
  children?: readonly (SvgTreeLikeNode | string)[];
}

/** Minimum comfortable rendered font size (px) for diagram labels on screen. */
export const SVG_MIN_READABLE_FONT_PX = 11;
/** Upper bound on forced readable width so giant canvases stay practical. */
export const SVG_MAX_READABLE_WIDTH_PX = 1200;
/** Hysteresis (px) to avoid oscillating between fit and scrollable modes. */
const CONSTRAINT_HYSTERESIS_PX = 8;
const DEFAULT_SVG_FONT_SIZE = 16;

export function parseSvgViewBox(viewBox: unknown): SvgViewBox | null {
  if (typeof viewBox !== "string") return null;
  const parts = viewBox.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [x, y, width, height] = parts;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function parseNumericFontSize(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:\s*px)?$/i.exec(raw.trim());
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function parseFontSizeFromStyle(style: string | null | undefined): number | null {
  if (!style) return null;
  const match = /(?:^|;)\s*font-size\s*:\s*([^;]+)/i.exec(style);
  return parseNumericFontSize(match?.[1]);
}

function readNodeFontSize(attrs: Record<string, string>): number | null {
  return (
    parseNumericFontSize(attrs.fontSize ?? attrs["font-size"]) ??
    parseFontSizeFromStyle(attrs.style)
  );
}

function nodeHasVisibleText(node: SvgTreeLikeNode): boolean {
  if (node.text?.some((chunk) => chunk.trim().length > 0)) return true;
  if (node.children?.some((child) => typeof child === "string" && child.trim().length > 0)) {
    return true;
  }
  return false;
}

/** Walk a sanitized SVG node tree and collect effective font sizes for text nodes. */
export function extractSvgMetricsFromTree(
  viewBox: unknown,
  roots: readonly SvgTreeLikeNode[] | null | undefined,
): SvgMetrics | null {
  const parsedBox = parseSvgViewBox(viewBox);
  if (!parsedBox) return null;
  const fontSizes: number[] = [];

  const visit = (node: SvgTreeLikeNode, inheritedSize: number) => {
    const ownSize = readNodeFontSize(node.attrs);
    const activeSize = ownSize ?? inheritedSize;
    if ((node.tag === "text" || node.tag === "tspan") && nodeHasVisibleText(node)) {
      fontSizes.push(activeSize);
    }
    if (node.children) {
      for (const child of node.children) {
        if (typeof child !== "string") visit(child, activeSize);
      }
    }
  };

  if (roots) {
    for (const root of roots) visit(root, DEFAULT_SVG_FONT_SIZE);
  }

  return {
    viewBox: parsedBox,
    fontSizes,
    hasText: fontSizes.length > 0,
  };
}

/** Extract viewBox and text font sizes from raw SVG markup without DOM mutation. */
export function extractSvgMetricsFromMarkup(markup: string | undefined): SvgMetrics | null {
  if (!markup) return null;

  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
      const root = doc.documentElement;
      if (!doc.querySelector("parsererror") && root?.localName === "svg") {
        const parsedBox = parseSvgViewBox(root.getAttribute("viewBox"));
        if (parsedBox) {
          const fontSizes: number[] = [];
          const visit = (el: Element, inheritedSize: number) => {
            const ownSize =
              parseNumericFontSize(el.getAttribute("font-size") ?? undefined) ??
              parseFontSizeFromStyle(el.getAttribute("style"));
            const activeSize = ownSize ?? inheritedSize;
            const tag = el.localName;
            if (tag === "text" || tag === "tspan") {
              const hasOwnText = Array.from(el.childNodes).some(
                (child) => child.nodeType === 3 && (child.textContent?.trim().length ?? 0) > 0,
              );
              if (hasOwnText) fontSizes.push(activeSize);
            }
            for (const child of Array.from(el.children)) {
              visit(child, activeSize);
            }
          };
          visit(root, DEFAULT_SVG_FONT_SIZE);
          return {
            viewBox: parsedBox,
            fontSizes,
            hasText: fontSizes.length > 0,
          };
        }
      }
    } catch {
      // Fall back to lightweight regex extraction below.
    }
  }

  const vbMatch = /viewBox\s*=\s*["']([^"']+)["']/i.exec(markup);
  const parsedBox = parseSvgViewBox(vbMatch?.[1]);
  if (!parsedBox) return null;

  const fontSizes: number[] = [];
  const textTagRegex = /<(text|tspan)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = textTagRegex.exec(markup)) !== null) {
    const attrs = match[2] ?? "";
    const inner = (match[3] ?? "").replace(/<[^>]+>/g, "").trim();
    if (!inner) continue;
    const fsMatch = /font-size\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const styleMatch = /style\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const parsed =
      parseNumericFontSize(fsMatch?.[1]) ?? parseFontSizeFromStyle(styleMatch?.[1]);
    fontSizes.push(parsed ?? DEFAULT_SVG_FONT_SIZE);
  }

  return {
    viewBox: parsedBox,
    fontSizes,
    hasText: fontSizes.length > 0,
  };
}

/**
 * Use the 20th-percentile font size (clamped to [8, 24]) so small body/caption
 * labels drive readability without a single tiny decorative superscript forcing
 * an extreme horizontal scroll width.
 */
function pickEffectiveFontSize(fontSizes: readonly number[]): number | null {
  if (!fontSizes.length) return null;
  const sorted = [...fontSizes].sort((a, b) => a - b);
  const index = Math.floor((sorted.length - 1) * 0.2);
  const picked = sorted[index] ?? sorted[0];
  return Math.min(24, Math.max(8, picked));
}

export function computeSvgReadability(
  metrics: SvgMetrics | null,
  containerWidth: number,
): SvgReadability | null {
  if (!metrics || !Number.isFinite(containerWidth) || containerWidth <= 0) return null;
  const { width: viewBoxWidth, height: viewBoxHeight } = metrics.viewBox;
  const fitScale = containerWidth / viewBoxWidth;
  const effectiveFontSize = pickEffectiveFontSize(metrics.fontSizes);

  if (!metrics.hasText || effectiveFontSize == null) {
    return {
      viewBoxWidth,
      viewBoxHeight,
      fitScale,
      effectiveFontSize: null,
      renderedFontSize: null,
      minReadableWidth: Math.min(viewBoxWidth, containerWidth),
      isConstrained: false,
    };
  }

  const renderedFontSize = effectiveFontSize * Math.min(1, fitScale);
  const requiredScale = Math.min(1, SVG_MIN_READABLE_FONT_PX / effectiveFontSize);
  const minReadableWidth = Math.min(
    viewBoxWidth,
    SVG_MAX_READABLE_WIDTH_PX,
    Math.ceil(viewBoxWidth * requiredScale),
  );
  const isConstrained = minReadableWidth > containerWidth + CONSTRAINT_HYSTERESIS_PX;

  return {
    viewBoxWidth,
    viewBoxHeight,
    fitScale,
    effectiveFontSize,
    renderedFontSize,
    minReadableWidth,
    isConstrained,
  };
}
