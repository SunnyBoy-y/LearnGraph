import { useEffect, useMemo, useRef } from "react";

import { sandboxedHtmlPreviewDocument } from "@/lib/sandboxed-html-preview";
import { createSandboxRuntimeBridge } from "@/lib/sandbox-runtime-bridge";
import { useMessageHistory } from "@/components/chat/message-history-context";
import { usePreviewPause } from "@/lib/preview-pause-controller";
import {
  useArtifactFrameHeight,
  type HeightMode,
} from "@/lib/artifact-frame-size";

/** Shared single-document HTML runtime. Bundle/subapp hosts retain their own channels. */
export function SandboxedHtmlFrame({
  html,
  title,
  className,
  wrapperClassName,
  network = false,
  offline = false,
  scripts = true,
  autoHeight = false,
  heightMode = "auto",
  initialHeight = 320,
  maxHeight,
  expanded = false,
}: {
  html: string;
  title: string;
  className?: string;
  wrapperClassName?: string;
  network?: boolean;
  offline?: boolean;
  scripts?: boolean;
  autoHeight?: boolean;
  heightMode?: HeightMode;
  initialHeight?: number;
  maxHeight?: number;
  expanded?: boolean;
}) {
  const history = useMessageHistory();
  const networkAllowed = network && !history;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const measureArtifact =
    autoHeight && scripts && (heightMode === "auto" || heightMode === "bounded");
  const document = useMemo(
    () =>
      sandboxedHtmlPreviewDocument(html, {
        runtimeShim: networkAllowed && !offline && scripts,
        offline,
        scripts,
        measureArtifact,
      }),
    [html, networkAllowed, offline, scripts, measureArtifact],
  );
  const adaptiveHeight = useArtifactFrameHeight(
    measureArtifact,
    expanded,
    iframeRef,
    {
      mode: heightMode,
      maxHeight,
      measureKey: document.length,
    },
  );
  usePreviewPause(rootRef);
  useEffect(() => {
    if (!networkAllowed || offline || !scripts) return;
    const bridge = createSandboxRuntimeBridge(iframeRef.current, {});
    return () => bridge.destroy();
  }, [document, networkAllowed, offline, scripts]);
  const frameStyle =
    measureArtifact && !expanded
      ? { height: adaptiveHeight ?? initialHeight }
      : undefined;
  return (
    <div className={wrapperClassName ?? "flex min-h-0 min-w-0 flex-1 flex-col"} ref={rootRef}>
      <iframe
        className={className}
        ref={iframeRef}
        referrerPolicy="no-referrer"
        sandbox={scripts ? "allow-scripts" : ""}
        srcDoc={document}
        style={frameStyle}
        title={title}
      />
    </div>
  );
}
