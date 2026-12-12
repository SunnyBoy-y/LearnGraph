import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Box, Code2, Download, LoaderCircle, Sparkles } from "lucide-react";
import { ContentTextDialog, downloadContentSource } from "@/components/chat/content-source";
import { InlineContent, type ContentAction } from "@/components/chat/inline-content";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FullscreenPreview } from "@/components/chat/fullscreen-preview";
import { apiClient } from "@/api/client";
import { sandboxedHtmlPreviewDocument } from "@/lib/sandboxed-html-preview";
import { isAnimatedPreviewHtml, isHeavy3DPreviewHtml } from "@/lib/runtime-libs";
import {
  extractCommitPayloadFromHtml,
  readHostThemeTokens,
  streamingHtmlShellDocument,
  type StreamHtmlLifecycleState,
  type StreamHtmlPatchOp,
} from "@/lib/streaming-html-runtime";
import {
  resolveArtifactFramePolicy,
  useArtifactFrameHeight,
} from "@/lib/artifact-frame-size";
import {
  createSubappChannel,
  subappFailureText,
  subappSessionTrigger,
} from "@/lib/subapp-bridge";
import type { SubappChannel } from "@/lib/subapp-bridge";
import { createSandboxRuntimeBridge } from "@/lib/sandbox-runtime-bridge";
import { useMessageHistory } from "./message-history-context";
import type { SandboxRuntimeBridge } from "@/lib/sandbox-runtime-bridge";
import { useDesktopDeployment } from "@/lib/deployment-profile";
import { NATIVE_PREVIEW_RUNTIME, nativePreviewUrl } from "@/lib/native-preview";

type MagicCardData = {
  card_instance_id?: string;
  card_id?: string;
  version?: number | string;
  runtime?: string;
  fallback_text?: string;
  title?: string;
  status?: string;
  reason?: string;
  origin_verified?: boolean;
  artifact_url?: string;
  bundle_id?: string;
  preview_html?: string;
  stream_state?: string;
  stream_preview_id?: string;
  stream_sequence?: number;
  stream_styles?: string;
  stream_body_html?: string;
  stream_patches?: StreamHtmlPatchOp[];
  has_pending_script?: boolean;
  preferred_height?: number;
  max_height?: number;
  height_mode?: string;
  aspect_ratio?: string | number;
  viewport?: {
    mode?: string;
    height_mode?: string;
    aspect_ratio?: string | number;
    preferred_height?: number;
    max_height?: number;
  };
};

function asRecord(value: unknown): MagicCardData {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as MagicCardData)
    : {};
}

/** Reasons persisted by the backend for cards without an executable preview. */
const CARD_REASON_TEXT: Record<string, string> = {
  get isolated_browser_renderer_not_configured() { return translateUi("这张卡片没有随消息保存可执行的隔离预览内容，无法重新运行。", "No executable isolated preview was saved with this card. It cannot be run again.") },
  get magic_card_preview_required() { return translateUi("这张卡片没有随消息保存可执行的隔离预览内容，无法重新运行。", "No executable isolated preview was saved with this card. It cannot be run again.") },
};
const EMPTY_STREAM_PATCHES: StreamHtmlPatchOp[] = [];

function MagicCardFallback({
  title,
  reason,
}: {
  title: string;
  reason: string;
}) {
  useUiLocale();
  return (
    <section
      aria-live="polite"
      className="magic-card magic-card--failed"
      role="alert"
    >
      <div className="magic-card__heading">
        <AlertTriangle className="size-4" />
        <div>
          <strong>{translateUi("卡片渲染失败", "Failed to render card")}</strong>
          <span>{title}</span>
        </div>
        <Badge variant="secondary">fallback</Badge>
      </div>
      <p className="magic-card__reason">{reason}</p>
    </section>
  );
}

type MagicCardHostProps = {
  data: Record<string, unknown>;
  hideHeader?: boolean;
  fillContainer?: boolean;
  fitArtifact?: boolean;
  expandedArtifact?: boolean;
  streaming?: boolean;
  displayMode?: "inline" | "artifact";
  onContentSize?: (size: { height: number; contentWidth?: number }) => void;
};

/** Native live previews resolve host capabilities before opening their loopback URL. */
export function MagicCardHost(props: MagicCardHostProps) {
  return props.data.runtime === NATIVE_PREVIEW_RUNTIME
    ? <NativeMagicCardHost {...props} />
    : <MagicCardRuntime {...props} />;
}

function NativeMagicCardHost(props: MagicCardHostProps) {
  const deployment = useDesktopDeployment();
  return <MagicCardRuntime {...props}
    nativeRuntime={deployment.data?.native_runtime === "windows"}
    nativePending={deployment.isPending} />;
}

/** Host shell for isolated inline, bundled, remote, and native micro-app previews. */
function MagicCardRuntime({
  data,
  hideHeader = false,
  fillContainer = false,
  fitArtifact = false,
  expandedArtifact = false,
  streaming = false,
  displayMode = "artifact",
  onContentSize,
  nativeRuntime = false,
  nativePending = false,
}: MagicCardHostProps & { nativeRuntime?: boolean; nativePending?: boolean }) {
  useUiLocale();
  const history = useMessageHistory();
  const card = useMemo(() => asRecord(data), [data]);
  const contentFirst = !hideHeader && !fillContainer && !fitArtifact;
  const title =
    (typeof card.title === "string" && card.title) ||
    (typeof card.fallback_text === "string" && card.fallback_text) ||
    (typeof card.card_id === "string" && card.card_id) ||
    translateUi("交互卡片", "Interactive card");
  const framePolicy = useMemo(
    () => resolveArtifactFramePolicy(data, { defaultMode: "auto", minContentHeight: fillContainer || hideHeader ? undefined : 1 }),
    [data, fillContainer, hideHeader],
  );
  const artifactUrl =
    typeof card.artifact_url === "string" ? card.artifact_url : "";
  const bundleId = typeof card.bundle_id === "string" ? card.bundle_id : "";
  const previewHtml =
    typeof card.preview_html === "string" ? card.preview_html : "";
  const streamStyles =
    typeof card.stream_styles === "string" ? card.stream_styles : "";
  const streamBodyHtml =
    typeof card.stream_body_html === "string" ? card.stream_body_html : "";
  const streamSequence =
    typeof card.stream_sequence === "number" ? card.stream_sequence : 0;
  const streamPatches = useMemo(
    () => (Array.isArray(card.stream_patches) ? card.stream_patches : EMPTY_STREAM_PATCHES),
    [card.stream_patches],
  );
  const originVerified = card.origin_verified === true;
  const nativeUrl = history ? null : nativePreviewUrl(data, nativeRuntime);
  const canRenderRemote = card.runtime === NATIVE_PREVIEW_RUNTIME
    ? Boolean(nativeUrl)
    : originVerified && /^https:\/\//i.test(artifactUrl.trim());
  const [failed, setFailed] = useState(false);
  const [failureReason, setFailureReason] = useState(translateUi("卡片运行时不可用。", "Card runtime unavailable."));
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const lastHeartbeatRef = useRef(Date.now());
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  // T2.6 interactive sub-application mode: an artifact carrying a sub-app session
  // marker (or an interactive contract/version) runs the bidirectional
  // user → component.event → AI → renderer.state → render loop instead of the
  // static card host below. Absent the marker, the existing card paths are
  // untouched.
  const subappTrigger = useMemo(() => history ? null : subappSessionTrigger(data), [data, history]);
  const isIncomingStreamingHtml =
    !subappTrigger &&
    !canRenderRemote &&
    !bundleId &&
    (card.stream_state === "streaming" ||
      card.status === "streaming" ||
      (Boolean(streamBodyHtml || streamStyles || streamPatches.length) && !previewHtml));
  const isStreamError =
    card.stream_state === "error" || card.status === "error";
  // Latch persistent streaming iframe mode for this mounted instance so the
  // iframe stays alive from mount -> streaming -> patch -> commit -> ready
  // without ever reloading srcDoc. History restore (mounted already completed
  // with preview_html) skips this path and renders the final snapshot directly.
  const persistentStreamRef = useRef(isIncomingStreamingHtml);
  if (isIncomingStreamingHtml) {
    persistentStreamRef.current = true;
  }
  const usePersistentStream =
    persistentStreamRef.current && !subappTrigger && !canRenderRemote && !bundleId;
  const streamMountedRef = useRef(false);
  const committedHtmlRef = useRef<string | null>(null);
  const sentPatchCountRef = useRef(0);
  const [streamLifecycle, setStreamLifecycle] = useState<StreamHtmlLifecycleState>(
    () => (isIncomingStreamingHtml ? "streaming" : "restore"),
  );
  const chatSessionId = useMemo(
    () => (typeof data.chat_session_id === "string" ? data.chat_session_id : null),
    [data],
  );
  const subappIframeRef = useRef<HTMLIFrameElement | null>(null);
  const subappLoadedRef = useRef(false);
  const subappChannelRef = useRef<SubappChannel | null>(null);
  const [subappFailed, setSubappFailed] = useState<string | null>(null);
  const [consentRequest, setConsentRequest] = useState<{
    pendingConsentId: string
    triggers: string[]
  } | null>(null);
  const [consentPending, setConsentPending] = useState(false);
  const [agentStatus, setAgentStatus] = useState<'idle' | 'queued' | 'processing' | 'failed'>('idle');
  const [agentError, setAgentError] = useState<string | null>(null);
  const [bundlePreviewUrl, setBundlePreviewUrl] = useState<string | null>(null);
  const [bundleLoading, setBundleLoading] = useState(Boolean(bundleId));
  const runtimeIframeRef = useRef<HTMLIFrameElement | null>(null);
  const runtimeBridgeRef = useRef<SandboxRuntimeBridge | null>(null);
  const cardContainerRef = useRef<HTMLElement | null>(null);
  const isExpanded = expandedArtifact || previewExpanded;
  const isHeavy3D = useMemo(() => isHeavy3DPreviewHtml(previewHtml), [previewHtml]);
  const isAnimatedCard = useMemo(() => isAnimatedPreviewHtml(previewHtml), [previewHtml]);
  // Avoid initializing every historical 3D/WebGL card simultaneously in long
  // chat histories: defer heavy 3D iframes until they approach the viewport.
  const [heavy3DActivated, setHeavy3DActivated] = useState(
    () => !isHeavy3D || usePersistentStream || fillContainer || typeof IntersectionObserver === "undefined",
  );
  const canMeasureSrcDoc =
    (Boolean(previewHtml) || usePersistentStream) &&
    (Boolean(subappTrigger) || (!canRenderRemote && !bundleId));
  const autoSizeEnabled =
    canMeasureSrcDoc &&
    (!fillContainer || fitArtifact) &&
    (framePolicy.mode === "auto" || framePolicy.mode === "bounded");
  const initialStreamShellDocRef = useRef<string | null>(null);
  if (usePersistentStream && initialStreamShellDocRef.current === null) {
    initialStreamShellDocRef.current = streamingHtmlShellDocument({
      runtimeShim: true,
      measureArtifact: autoSizeEnabled,
      transparentBackground: contentFirst && displayMode === "inline",
      boundedScroll: contentFirst && framePolicy.mode === "bounded",
      initialTheme: readHostThemeTokens(),
    });
  }
  const srcDoc = useMemo(
    () =>
      !usePersistentStream && previewHtml
        ? sandboxedHtmlPreviewDocument(previewHtml, {
            runtimeShim: !subappTrigger,
            subappClient: Boolean(subappTrigger),
            measureArtifact: autoSizeEnabled,
            transparentBackground: contentFirst && displayMode === "inline",
            boundedScroll: contentFirst && framePolicy.mode === "bounded",
          })
        : "",
    [usePersistentStream, previewHtml, subappTrigger, autoSizeEnabled, contentFirst, displayMode, framePolicy.mode],
  );
  const adaptiveHeight = useArtifactFrameHeight(
    autoSizeEnabled,
    isExpanded,
    subappTrigger ? subappIframeRef : runtimeIframeRef,
    {
      mode: framePolicy.mode,
      minHeight: framePolicy.minHeight,
      maxHeight: framePolicy.maxHeight,
      measureKey: usePersistentStream
        ? `${streamLifecycle}:${streamSequence}:${previewHtml.length}`
        : streaming
          ? "streaming"
          : srcDoc.length,
      onMeasure: onContentSize,
    },
  );
  const subappFrameSourceKey = subappTrigger
    ? `${srcDoc || ""}|${!previewHtml ? (bundlePreviewUrl || (canRenderRemote ? artifactUrl : "")) : ""}`
    : "";
  const prevSubappSourceKeyRef = useRef(subappFrameSourceKey);
  if (prevSubappSourceKeyRef.current !== subappFrameSourceKey) {
    prevSubappSourceKeyRef.current = subappFrameSourceKey;
    subappLoadedRef.current = false;
  }
  const [sourceOpen, setSourceOpen] = useState(false);
  const canShowSource = contentFirst && Boolean(previewHtml) && !bundleId && !canRenderRemote;
  const capabilities = data.capabilities as { pause?: boolean; fullscreen?: boolean; source?: boolean; download?: boolean } | undefined;
  const inlineActions: ContentAction[] = [];
  if (canShowSource && capabilities?.source !== false) {
    inlineActions.push({ id: "source", label: translateUi("源码", "Source code"), icon: <Code2 />, onSelect: () => setSourceOpen(true) });
  }
  if (canShowSource && capabilities?.download !== false) {
    inlineActions.push({ id: "download", label: translateUi("下载", "Download"), icon: <Download />, onSelect: () => downloadContentSource(previewHtml, title, "html") });
  }
  const canPause = !contentFirst || (Boolean(previewHtml || bundlePreviewUrl) && (Boolean(subappTrigger) || !canRenderRemote) && (
    capabilities?.pause === true ||
    (capabilities?.pause !== false && (/<(?:audio|video)\b/i.test(previewHtml) || isAnimatedCard))
  ));
  const inlinePresentation = contentFirst ? { actions: inlineActions, contentType: "magic-card" } : undefined;
  const hideExpand = fitArtifact || (contentFirst && capabilities?.fullscreen === false);
  const inlineLoading = (message: string) => (
    <InlineContent as="div" title={title}>
      <div className="unified-artifact-card__state" role="status" style={framePolicy.mode === "aspect-ratio" ? { aspectRatio: framePolicy.aspectRatio } : { minHeight: framePolicy.initialHeight }}>
        <LoaderCircle className="size-4 animate-spin" />
        <span>{message}</span>
      </div>
    </InlineContent>
  );
  const sourceDialog = canShowSource && capabilities?.source !== false ? <ContentTextDialog title={`${title} · 源码`} text={previewHtml} open={sourceOpen} onOpenChange={setSourceOpen} /> : null;
  const sectionClass = contentFirst
    ? "magic-card magic-card--content-first"
    : fitArtifact
    ? "magic-card magic-card--fill magic-card--fit"
    : fillContainer
      ? "magic-card magic-card--fill flex h-full min-h-0 flex-1 flex-col"
      : "magic-card";
  const wrapClass = fitArtifact
    ? "magic-card__frame-wrap magic-card__frame-wrap--fit"
    : fillContainer
      ? "magic-card__frame-wrap flex min-h-0 flex-1 flex-col"
      : "magic-card__frame-wrap";
  const frameClass = fitArtifact
    ? "magic-card__frame magic-card__frame--fit"
    : fillContainer
      ? "magic-card__frame min-h-[420px] flex-1"
      : "magic-card__frame";
  const frameStyle =
    fillContainer && !fitArtifact
      ? undefined
      : framePolicy.mode === "aspect-ratio"
        ? { aspectRatio: framePolicy.aspectRatio, height: "auto" as const }
        : {
            height:
              (autoSizeEnabled ? adaptiveHeight : undefined) ??
              framePolicy.initialHeight,
          };

  useEffect(() => {
    if (!isHeavy3D || usePersistentStream || fillContainer || isExpanded) {
      setHeavy3DActivated(true);
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      setHeavy3DActivated(true);
      return;
    }
    const target = cardContainerRef.current;
    if (!target) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (entry.isIntersecting) {
          setHeavy3DActivated(true);
        }
        const frame = runtimeIframeRef.current ?? subappIframeRef.current;
        if (!frame || frame.dataset.previewPaused === "true") return;
        try {
          frame.contentWindow?.postMessage(
            {
              lg: 1,
              kind: "preview.control",
              action: entry.isIntersecting ? "resume" : "pause",
              requestId: Date.now(),
            },
            "*",
          );
        } catch {
          // Ignore detached frames during route transitions.
        }
      },
      { rootMargin: "200px 0px", threshold: 0.01 },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [isHeavy3D, usePersistentStream, fillContainer, isExpanded]);

  useEffect(() => {
    return () => {
      const frames = [runtimeIframeRef.current, subappIframeRef.current, iframeRef.current];
      for (const frame of frames) {
        try {
          frame?.contentWindow?.postMessage(
            { lg: 1, kind: "preview.dispose", requestId: Date.now() },
            "*",
          );
        } catch {
          // Ignore already-unloaded frames.
        }
      }
    };
  }, []);

  useEffect(() => {
    if (!subappTrigger) return;
    setSubappFailed(null);
    const channel = createSubappChannel({
      getIframe: () => subappIframeRef.current,
      getIframeLoaded: () => subappLoadedRef.current,
      artifactVersionId:
        subappTrigger.kind === "instantiate" ? subappTrigger.artifactVersionId : undefined,
      provisioned:
        subappTrigger.kind === "provisioned"
          ? {
              sessionId: subappTrigger.sessionId,
              token: subappTrigger.token,
              unlockMessage: subappTrigger.unlockMessage,
            }
          : undefined,
      chatSessionId,
      onFailed: (reason) => setSubappFailed(reason),
      onConsentRequired: (info) => setConsentRequest(info),
      onEventQueued: () => setConsentRequest(null),
      onAgentStatus: (status) => {
        setAgentStatus(status.agentStatus)
        setAgentError(status.error ?? null)
      },
    });
    subappChannelRef.current = channel;
    return () => {
      channel.destroy();
      subappChannelRef.current = null;
    };
  }, [subappTrigger, chatSessionId]);

  const handleSubappLoad = () => {
    subappLoadedRef.current = true;
    subappChannelRef.current?.handleIframeLoad();
  };

  const handleConsentDecision = async (
    decision: 'allow_session' | 'allow_app' | 'allow_global' | 'deny',
  ) => {
    if (consentPending || !subappChannelRef.current) return;
    setConsentPending(true);
    try {
      const ok = await subappChannelRef.current.decideConsent(decision);
      if (ok) {
        setConsentRequest(null);
      }
    } finally {
      setConsentPending(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setBundlePreviewUrl(null);
    if (!bundleId) {
      setBundleLoading(false);
      return () => { cancelled = true; };
    }
    setBundleLoading(true);
    void apiClient
      .get<{ url: string }>(`/subapps/bundles/${bundleId}/preview`)
      .then((response) => {
        if (!cancelled && typeof response?.url === "string") {
          setBundlePreviewUrl(response.url);
        }
      })
      .catch(() => {
        if (!cancelled) setBundlePreviewUrl(null);
      })
      .finally(() => {
        if (!cancelled) setBundleLoading(false);
      });
    return () => { cancelled = true; };
  }, [bundleId]);

  // Browser-sandbox runtime bridge: relays vfs.read (multi-file) and
  // net.fetch (approval-free networking) between the sandbox shim and the
  // backend. Mounted for every non-subapp preview (srcDoc or bundle URL).
  const runtimePreviewActive =
    !history && !subappTrigger && Boolean(previewHtml || bundlePreviewUrl || usePersistentStream || nativeUrl);
  useEffect(() => {
    if (!runtimePreviewActive) return;
    const bridge = createSandboxRuntimeBridge(nativeUrl ? iframeRef.current : runtimeIframeRef.current, {
      bundleId: bundleId || null,
      bundlePreviewUrl,
      nativePreviewUrl: nativeUrl,
    });
    runtimeBridgeRef.current = bridge;
    return () => {
      bridge.destroy();
      runtimeBridgeRef.current = null;
    };
  }, [runtimePreviewActive, bundleId, bundlePreviewUrl, subappTrigger, nativeUrl]);

  // Persistent Streaming HTML bridge: delivers theme tokens, incremental HTML
  // chunks, DOM patch ops, and final JS commit over `lg:1` postMessage without
  // ever reloading the iframe's srcDoc.
  useEffect(() => {
    if (!usePersistentStream) return;

    const postToStreamFrame = (payload: Record<string, unknown>) => {
      const win = runtimeIframeRef.current?.contentWindow;
      if (!win) return;
      try {
        win.postMessage({ lg: 1, ...payload }, "*");
      } catch {
        // Ignore transient detached iframe windows.
      }
    };

    const syncTheme = () => {
      const theme = readHostThemeTokens();
      postToStreamFrame({ kind: "html.theme", dark: theme.dark, vars: theme.vars });
    };

    const flushLatest = () => {
      if (!streamMountedRef.current) return;
      syncTheme();
      if (isStreamError) {
        postToStreamFrame({ kind: "html.stream.error" });
        setStreamLifecycle("error");
        return;
      }
      if (previewHtml) {
        if (committedHtmlRef.current !== previewHtml) {
          committedHtmlRef.current = previewHtml;
          const commitPayload = extractCommitPayloadFromHtml(previewHtml);
          setStreamLifecycle("commit");
          postToStreamFrame({ kind: "html.stream.commit", ...commitPayload });
        }
      } else if (streamStyles || streamBodyHtml) {
        setStreamLifecycle("streaming");
        postToStreamFrame({
          kind: "html.stream.update",
          styles: streamStyles,
          bodyHtml: streamBodyHtml,
          sequence: streamSequence,
        });
      }
      if (streamPatches.length > sentPatchCountRef.current) {
        const deltaOps = streamPatches.slice(sentPatchCountRef.current);
        sentPatchCountRef.current = streamPatches.length;
        postToStreamFrame({ kind: "html.stream.patch", ops: deltaOps });
      }
    };

    const onMessage = (event: MessageEvent) => {
      const frame = runtimeIframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || (msg as { lg?: unknown }).lg !== 1) return;
      const kind = (msg as { kind?: unknown }).kind;
      if (kind === "html.stream.mounted") {
        streamMountedRef.current = true;
        flushLatest();
      } else if (kind === "html.stream.ready") {
        setStreamLifecycle("ready");
      }
    };

    window.addEventListener("message", onMessage);
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            if (streamMountedRef.current) syncTheme();
          })
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-color-mode", "style"],
    });

    if (streamMountedRef.current) {
      flushLatest();
    }

    return () => {
      window.removeEventListener("message", onMessage);
      observer?.disconnect();
    };
  }, [
    usePersistentStream,
    streamStyles,
    streamBodyHtml,
    streamSequence,
    streamPatches,
    previewHtml,
    isStreamError,
  ]);

  useEffect(() => {
    setFailed(false);
    setFailureReason(translateUi("卡片运行时不可用。", "Card runtime unavailable."));
    lastHeartbeatRef.current = Date.now();
  }, [artifactUrl, previewHtml, originVerified]);

  useEffect(() => {
    if (!canRenderRemote || failed || nativeUrl) return;

    function onMessage(event: MessageEvent) {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const payload = event.data;
      if (!payload || typeof payload !== "object") return;
      const method =
        typeof (payload as { method?: unknown }).method === "string"
          ? (payload as { method: string }).method
          : typeof (payload as { type?: unknown }).type === "string"
            ? (payload as { type: string }).type
            : "";
      if (
        method === "card/heartbeat" ||
        method === "card/ready" ||
        method === "card/initialize/result"
      ) {
        lastHeartbeatRef.current = Date.now();
        return;
      }
      if (
        method === "card/runtime-error" ||
        method === "card/fatal" ||
        method === "error"
      ) {
        const message =
          typeof (payload as { message?: unknown }).message === "string"
            ? (payload as { message: string }).message
            : typeof (payload as { params?: { message?: unknown } }).params
                  ?.message === "string"
              ? String(
                  (payload as { params: { message: string } }).params.message,
                )
              : translateUi("卡片内部运行异常", "Card runtime error");
        setFailureReason(message);
        setFailed(true);
      }
    }

    window.addEventListener("message", onMessage);
    const timer = window.setInterval(() => {
      if (iframeRef.current?.dataset.previewPaused === "true" || runtimeIframeRef.current?.dataset.previewPaused === "true" || subappIframeRef.current?.dataset.previewPaused === "true") {
        lastHeartbeatRef.current = Date.now();
        return;
      }
      if (Date.now() - lastHeartbeatRef.current > 20_000) {
        setFailureReason(translateUi("卡片长时间无响应，已自动隔离。", "The card stopped responding and was isolated automatically."));
        setFailed(true);
      }
    }, 5_000);
    return () => {
      window.removeEventListener("message", onMessage);
      window.clearInterval(timer);
    };
  }, [canRenderRemote, failed, nativeUrl]);

  if (card.runtime === NATIVE_PREVIEW_RUNTIME && nativePending) {
    return inlineLoading(translateUi("正在检查本机预览环境…", "Checking native preview capabilities…"));
  }

  if (subappTrigger) {
    const hasSubappContent = Boolean(previewHtml || bundlePreviewUrl || canRenderRemote);
    const subappHeader = !hideHeader && !contentFirst ? (
      <div className="magic-card__heading">
        <Sparkles className="size-4 shrink-0" />
        <div>
          <strong>{title}</strong>
          <span>{translateUi("双向交互子应用", "Interactive sub-application")}</span>
        </div>
        <Badge variant="secondary">subapp</Badge>
      </div>
    ) : undefined;
    return (
      <section aria-label={title} className={sectionClass} data-display-mode={displayMode} data-height-mode={framePolicy.mode}>
        {hasSubappContent ? (
          <FullscreenPreview
            className={wrapClass}
            header={subappHeader}
            hideExpand={hideExpand} hidePause={!canPause}
            label={title}
            onExpandedChange={setPreviewExpanded}
            inline={inlinePresentation}
            contextType="magic-card"
          >
            <iframe loading="lazy"
              allow="fullscreen"
              className={frameClass}
              onLoad={handleSubappLoad}
              ref={subappIframeRef}
              referrerPolicy="no-referrer"
              sandbox="allow-scripts allow-pointer-lock"
              srcDoc={srcDoc || undefined}
              src={
                !previewHtml
                  ? (bundlePreviewUrl || (canRenderRemote ? artifactUrl : undefined))
                  : undefined
              }
              style={frameStyle}
              title={`${title} 子应用`}
            />
          </FullscreenPreview>
        ) : bundleLoading && contentFirst ? inlineLoading(translateUi("正在加载子应用预览…", "Loading sub-application preview…")) : bundleLoading ? (
          <>
            {subappHeader ? <div className="magic-card__header-bar">{subappHeader}</div> : null}
            <div className="magic-card__loading flex items-center gap-2 p-4 text-sm text-muted-foreground" role="status">
              <LoaderCircle className="size-4 animate-spin" />
              <span>{translateUi("正在加载子应用预览…", "Loading sub-application preview…")}</span>
            </div>
          </>
        ) : (
          <MagicCardFallback
            reason={translateUi("子应用尚未准备好，没有可加载的交互式页面内容。", "The sub-application is not ready. No interactive page is available.")}
            title={title}
          />
        )}
        {sourceDialog}
        {consentRequest ? (
          <div className="magic-card__consent" role="region" aria-label={translateUi("Agent 协同模式授权", "Agent collaboration permission")}>
            <p>{translateUi("AI建议采用Agent协同模式，是否开启？", "AI suggests enabling agent collaboration. Allow it?")}</p>
            <div className="magic-card__consent-actions">
              <Button
                disabled={consentPending}
                size="sm"
                type="button"
                variant="default"
                onClick={() => void handleConsentDecision('allow_session')}
              >
                {translateUi("允许本次", "Allow this time")}
              </Button>
              <Button
                disabled={consentPending}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void handleConsentDecision('allow_app')}
              >
                {translateUi("加入白名单", "Add to allowlist")}
              </Button>
              <Button
                disabled={consentPending}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void handleConsentDecision('allow_global')}
              >
                {translateUi("全局允许", "Always allow")}
              </Button>
              <Button
                disabled={consentPending}
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => void handleConsentDecision('deny')}
              >
                {translateUi("暂不开启", "Not now")}
              </Button>
            </div>
          </div>
        ) : null}
        {agentStatus === 'processing' || agentStatus === 'queued' ? (
          <p className="magic-card__agent-status" role="status">
            {translateUi("AI 正在处理子应用事件…", "AI is processing the sub-application event…")}
          </p>
        ) : null}
        {agentStatus === 'failed' ? (
          <div className="magic-card__agent-error" role="alert">
            <span>{agentError || translateUi("子应用 Agent 处理失败。", "The sub-application agent failed.")}</span>
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => void subappChannelRef.current?.retryAgentTask()}
            >
              {translateUi("重试", "Retry")}
            </Button>
          </div>
        ) : null}
        {subappFailed ? (
          <p className="magic-card__reason" role="status">
            {subappFailureText(subappFailed)}
          </p>
        ) : null}
      </section>
    );
  }

  if (failed) {
    return <MagicCardFallback reason={failureReason} title={title} />;
  }

  if (canRenderRemote) {
    const remoteHeader = !hideHeader && !contentFirst ? (
      <div className="magic-card__heading">
        <Sparkles className="size-4 shrink-0" />
        <div>
          <strong>{title}</strong>
          <span>
            {typeof card.card_id === "string" ? card.card_id : "magic-card"}
            {card.version != null ? ` · v${card.version}` : ""}
          </span>
        </div>
        <Badge variant="secondary">
          {typeof card.runtime === "string"
            ? card.runtime
            : "react-sandbox-v1"}
        </Badge>
      </div>
    ) : undefined;
    return (
      <section
        aria-label={title}
        className={sectionClass}
        data-display-mode={displayMode} data-height-mode={framePolicy.mode}
        style={fillContainer || framePolicy.mode === "auto" ? undefined : { maxHeight: framePolicy.maxHeight }}
      >
        <FullscreenPreview
          className={wrapClass}
          header={remoteHeader}
          hideExpand={hideExpand} hidePause={!canPause}
          label={title}
          onExpandedChange={setPreviewExpanded}
          inline={inlinePresentation}
            contextType="magic-card"
        >
          <iframe loading="lazy"
            allow=""
            className={frameClass}
            onError={() => {
              setFailureReason(translateUi("卡片 iframe 加载失败。", "Failed to load the card iframe."));
              setFailed(true);
            }}
            ref={iframeRef}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts"
            src={nativeUrl ?? artifactUrl}
            style={frameStyle}
            title={`${title} 隔离运行时`}
          />
        </FullscreenPreview>
        {sourceDialog}
      </section>
    );
  }

  if (bundlePreviewUrl) {
    // Multi-file bundle mode: the iframe loads the immutable bundle through
    // the capability-gated preview gateway; relative-path resources resolve
    // natively. The gateway injects the runtime shim, and the host bridge
    // relays vfs.read / net.fetch for dynamic access.
    const bundleHeader = !hideHeader && !contentFirst ? (
      <div className="magic-card__heading">
        <Box className="size-4 shrink-0" />
        <div>
          <strong>{title}</strong>
        </div>
      </div>
    ) : undefined;
    return (
      <section aria-label={title} className={sectionClass} data-display-mode={displayMode} data-height-mode={framePolicy.mode}>
        <FullscreenPreview
          className={wrapClass}
          header={bundleHeader}
          hideExpand={hideExpand} hidePause={!canPause}
          label={title}
          onExpandedChange={setPreviewExpanded}
          inline={inlinePresentation}
            contextType="magic-card"
        >
          <iframe loading="lazy"
            allow="fullscreen"
            className={frameClass}
            ref={runtimeIframeRef}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-pointer-lock"
            src={bundlePreviewUrl}
            style={frameStyle}
            title={`${title} 多文件沙箱`}
          />
        </FullscreenPreview>
        {sourceDialog}
      </section>
    );
  }

  if (usePersistentStream || previewHtml) {
    // Dynamic preview: allow scripts inside an opaque-origin sandbox (no
    // allow-same-origin) so agent HTML/canvas/animation can run without
    // host-DOM access. The host owns the CSP; network, frames, and forms stay
    // blocked even if the card ships its own policy. The runtime shim is
    // inlined so sandbox code can still reach multi-file VFS reads and the
    // approval-free network relay through the host bridge.
    const frameSrcDoc = usePersistentStream
      ? (initialStreamShellDocRef.current ?? "")
      : srcDoc;
    const showStreamBar =
      usePersistentStream &&
      (streamLifecycle === "mount" ||
        streamLifecycle === "streaming" ||
        streamLifecycle === "commit" ||
        streamLifecycle === "error");
    const dynamicHeader = !hideHeader && !contentFirst ? (
      <div className="magic-card__heading">
        <Box className="size-4 shrink-0" />
        <div>
          <strong>{title}</strong>
        </div>
      </div>
    ) : undefined;
    return (
      <section
        ref={cardContainerRef}
        aria-busy={usePersistentStream && streamLifecycle !== "ready" && streamLifecycle !== "error" ? "true" : undefined}
        aria-label={title}
        className={sectionClass}
        data-display-mode={displayMode}
        data-height-mode={framePolicy.mode}
        data-stream-state={usePersistentStream ? streamLifecycle : undefined}
      >
        {showStreamBar ? (
          <div className="magic-card__stream-bar" role="status">
            <span
              className={
                streamLifecycle === "error"
                  ? "magic-card__stream-dot magic-card__stream-dot--error"
                  : "magic-card__stream-dot"
              }
            />
            <span>
              {streamLifecycle === "error"
                ? translateUi("流式生成已中断，保留当前已渲染内容", "Generation interrupted. Rendered content was kept")
                : streamLifecycle === "commit"
                  ? translateUi("正在初始化交互…", "Initializing interaction…")
                  : translateUi("正在流式构建界面…", "Building interface…")}
            </span>
          </div>
        ) : null}
        <FullscreenPreview
          className={wrapClass}
          header={dynamicHeader}
          hideExpand={hideExpand} hidePause={!canPause}
          label={title}
          onExpandedChange={setPreviewExpanded}
          inline={inlinePresentation}
            contextType="magic-card"
        >
          {isHeavy3D && !heavy3DActivated ? (
            <div
              className="magic-card__loading flex flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground"
              role="status"
              style={frameStyle}
            >
              <Box className="size-5 opacity-70" />
              <span>{translateUi("3D 交互场景已按需休眠，进入视口后自动启动", "The 3D scene is idle and will start when visible")}</span>
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={() => setHeavy3DActivated(true)}
              >
                {translateUi("立即启动 3D 场景", "Start 3D scene now")}
              </Button>
            </div>
          ) : (
            <iframe loading="lazy"
              allow="fullscreen"
              className={frameClass}
              ref={runtimeIframeRef}
              referrerPolicy="no-referrer"
              sandbox="allow-scripts allow-pointer-lock"
              srcDoc={frameSrcDoc}
              style={frameStyle}
              title={`${title} 动态预览`}
            />
          )}
        </FullscreenPreview>
        {sourceDialog}
      </section>
    );
  }

  if (bundleLoading && !previewHtml) {
    if (contentFirst) return inlineLoading(translateUi("正在加载沙箱预览…", "Loading sandbox preview…"));
    return (
      <section aria-label={title} className={sectionClass} data-display-mode={displayMode} data-height-mode={framePolicy.mode}>
        {!hideHeader && !contentFirst ? (
          <div className="magic-card__header-bar">
            <div className="magic-card__heading">
              <Box className="size-4 shrink-0" />
              <div>
                <strong>{title}</strong>
              </div>
            </div>
          </div>
        ) : null}
        <div className="magic-card__loading flex items-center gap-2 p-4 text-sm text-muted-foreground" role="status">
          <LoaderCircle className="size-4 animate-spin" />
          <span>{translateUi("正在加载沙箱预览…", "Loading sandbox preview…")}</span>
        </div>
      </section>
    );
  }

  if (card.status === "building") {
    return <MagicCardFallback reason={translateUi("卡片仍在构建，尚未产出可运行内容。", "The card is still being built. No runnable content is available yet.")} title={title} />;
  }

  const mappedReason =
    (typeof card.reason === "string" ? CARD_REASON_TEXT[card.reason] : "") ||
    (typeof card.fallback_text === "string" ? card.fallback_text.trim() : "") ||
    translateUi("这张卡片没有随消息保存可执行的隔离预览内容，无法重新运行。", "No executable isolated preview was saved with this card. It cannot be run again.");
  return <MagicCardFallback reason={mappedReason} title={title} />;
}


