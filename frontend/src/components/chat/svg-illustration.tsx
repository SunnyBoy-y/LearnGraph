import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { createElement, useMemo, useState, type ReactNode } from "react";
import { Code2, Eye, ImageIcon, Maximize2 } from "lucide-react";

import { ImageLightbox } from "@/components/chat/image-lightbox";
import { InlineContent, type ContentAction } from "@/components/chat/inline-content";
import { parseViewBoxAspectRatio } from "@/components/chat/svg-block";
import { extractSvgMetricsFromTree } from "@/components/chat/svg-readability";
import { SvgResponsiveStage } from "@/components/chat/svg-responsive-stage";
import { downloadSvgImageBlob, svgImageActions, SvgDownloadButtons } from "@/components/chat/svg-image-actions";
import { parseIllustrationSvg, type IllustrationNode } from "@/lib/safe-illustration";
import type { RichContentDisplayMode } from "@/features/chat/response-composer";

function element(node: IllustrationNode | string, key: number): ReactNode {
  return typeof node === "string"
    ? node
    : createElement(node.tag, { ...node.attrs, key }, ...node.children.map(element));
}

export function SvgIllustration({
  svg,
  alt,
  label,
  caption,
  displayMode = "inline",
  variant = "fallback",
}: {
  svg: string;
  alt: string;
  label?: string;
  caption?: string;
  displayMode?: RichContentDisplayMode;
  variant?: "fallback" | "node";
}) {
  useUiLocale();
  const tree = useMemo(() => parseIllustrationSvg(svg), [svg]);
  const metrics = useMemo(
    () => (tree ? extractSvgMetricsFromTree(tree.attrs.viewBox, [tree]) : null),
    [tree],
  );
  const [showSource, setShowSource] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const svgDataUrl = useMemo(
    () => (tree ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : ""),
    [svg, tree],
  );
  const aspectRatio = parseViewBoxAspectRatio(tree?.attrs.viewBox);
  const title = (label || alt || translateUi("SVG 图形", "SVG graphic")).trim() || translateUi("SVG 图形", "SVG graphic");
  const figureLabel = variant === "fallback" ? `${alt}（SVG 示意图）` : title;
  const svgAriaLabel = alt || label || translateUi("SVG 示意图", "SVG illustration");
  if (!tree) return null;
  const name = title.replace(/[\\/:*?"<>|]+/g, "_").trim() || "artifact";
  const filename = /\.svg$/i.test(name) ? name : `${name}.svg`;
  const { copy, download } = svgImageActions({
    source: svgDataUrl, title, filename,
    downloadOriginal: () => downloadSvgImageBlob(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }), filename),
  });
  const actions: ContentAction[] = [
    { id: "source", label: showSource ? translateUi("预览", "Preview") : translateUi("源码", "Source code"), ariaLabel: showSource ? translateUi("预览 {v0}", "Preview {v0}", { v0: String(title) }) : `查看源码 ${title}`, icon: showSource ? <Eye /> : <Code2 />, onSelect: () => setShowSource((prev) => !prev) },
    { id: "fullscreen", label: "全屏", ariaLabel: `全屏查看 ${title}`, icon: <Maximize2 />, onSelect: () => setLightboxOpen(true) },
    copy,
    download,
  ];
  const svgElement = createElement(
    "svg",
    {
      ...tree.attrs,
      role: "img",
      "aria-label": svgAriaLabel,
      preserveAspectRatio: "xMidYMid meet",
      style: aspectRatio ? { aspectRatio } : undefined,
    },
    ...tree.children.map(element),
  );

  return (
    <InlineContent
      as="figure"
      title={title}
      label={figureLabel}
      className="rich-doc__illustration"
      stageClassName="rich-doc__illustration-stage"
      mode={displayMode}
      data-artifact-type="svg"
      icon={<ImageIcon className="size-4" />}
      sourceOpen={showSource}
      actions={actions}
      caption={variant === "node" ? caption : undefined}
      overlay={
        <ImageLightbox
          actions={<SvgDownloadButtons action={download} />}
          alt={svgAriaLabel}
          dialogTitle={title}
          onOpenChange={setLightboxOpen}
          open={lightboxOpen}
          src={svgDataUrl}
          surfaceTone="canvas"
        />
      }
    >
      {showSource ? (
        <pre className="unified-artifact-card__source"><code>{svg}</code></pre>
      ) : (
        <SvgResponsiveStage
          label={title}
          metrics={metrics}
          onOpenViewer={() => setLightboxOpen(true)}
        >
          {svgElement}
        </SvgResponsiveStage>
      )}
    </InlineContent>
  );
}
