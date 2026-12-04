import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ChevronLeft,
  Download,
  Info,
  Maximize2,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Sparkles,
  X,
} from "lucide-react";
import { createPortal } from "react-dom";
import { toast } from "@/lib/notifications";

import { FilePreviewContent } from "@/components/resources/file-preview-content";
import type { DocumentLocatorHint } from "@/components/resources/document-previewers";
import { LoadingState } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import type { FileRecord } from "@/types/files";
import type { PendingDocumentSelection } from "./document-chat-panel";
import { createSelectionMark, useReaderMarks, type ReaderMark } from "./reader-marks";

const DocumentChatPanel = lazy(() =>
  import("./document-chat-panel").then((module) => ({
    default: module.DocumentChatPanel,
  })),
);

export type FileWorkspaceView = "preview" | "chat";

const MIN_CHAT_WIDTH = 280;
const MAX_CHAT_WIDTH = 560;

interface FileWorkspaceProps {
  workspaceId: string;
  inspectedFile?: FileRecord;
  chatFiles: FileRecord[];
  chatOpen: boolean;
  activeView: FileWorkspaceView;
  chatSessionId: string;
  chatWidth: number;
  listCollapsed: boolean;
  downloadPending: boolean;
  dragType: string;
  allFiles: FileRecord[];
  closeButtonRef?: React.RefObject<HTMLButtonElement | null>;
  previewContextMenuProps?: Record<string, unknown>;
  moreTriggerProps?: Record<string, unknown>;
  onActiveViewChange: (view: FileWorkspaceView) => void;
  onBack: () => void;
  onClosePreview: () => void;
  onCloseChat: () => void;
  onOpenChatForFile: (file: FileRecord) => void;
  onSessionChange: (sessionId: string) => void;
  onPickSession: () => void;
  onAddFilesToChat: () => void;
  onRemoveChatFile: (fileId: string) => void;
  onDropLibraryFiles: (fileIds: string[]) => void;
  onIndexFile: (file: FileRecord) => void;
  onOpenFullReader: (file: FileRecord) => void;
  onShowInfo: (file: FileRecord) => void;
  onDownload: (file: FileRecord) => void;
  onToggleListCollapsed: () => void;
  onChatWidthChange: (width: number) => void;
}

export function FileWorkspace({
  workspaceId,
  inspectedFile,
  chatFiles,
  chatOpen,
  activeView,
  chatSessionId,
  chatWidth,
  listCollapsed,
  downloadPending,
  dragType,
  allFiles,
  closeButtonRef,
  previewContextMenuProps,
  moreTriggerProps,
  onActiveViewChange,
  onBack,
  onClosePreview,
  onCloseChat,
  onOpenChatForFile,
  onSessionChange,
  onPickSession,
  onAddFilesToChat,
  onRemoveChatFile,
  onDropLibraryFiles,
  onIndexFile,
  onOpenFullReader,
  onShowInfo,
  onDownload,
  onToggleListCollapsed,
  onChatWidthChange,
}: FileWorkspaceProps) {
  const workspaceRef = useRef<HTMLDivElement>(null);
  const previewScrollRef = useRef<HTMLDivElement>(null);
  const savedScrollByFileRef = useRef<Map<string, number>>(new Map());
  const [selectionDraft, setSelectionDraft] = useState<PendingDocumentSelection | null>(null);
  const [selectionAnchor, setSelectionAnchor] = useState<DOMRect>();
  const selectionToolbarRef = useRef<HTMLDivElement>(null);
  const [activeSelection, setActiveSelection] = useState<PendingDocumentSelection | null>(null);
  const [questionSeed, setQuestionSeed] = useState<{ id: string; text: string } | undefined>();
  const [autoSubmitSeed, setAutoSubmitSeed] = useState(false);
  const [noteDraft, setNoteDraft] = useState<{ mark: ReaderMark; text: string }>();
  const { highlightsByPage, saveMarks } = useReaderMarks(workspaceId, inspectedFile?.id ?? "");

  const hasChat = chatFiles.length > 0;
  const primaryFile = inspectedFile ?? chatFiles[0];
  const effectiveView: FileWorkspaceView =
    inspectedFile && hasChat
      ? activeView
      : inspectedFile
        ? activeView
        : "chat";
  const primaryTitle =
    inspectedFile?.original_name ??
    (chatFiles.length > 1
      ? `${chatFiles[0].original_name} 等 ${chatFiles.length} 个文件`
      : chatFiles[0]?.original_name ?? "文件工作台");

  // Save preview scroll position before switching away or switching files, and restore when returning.
  const handlePreviewScroll = useCallback(() => {
    if (!inspectedFile || !previewScrollRef.current) return;
    savedScrollByFileRef.current.set(inspectedFile.id, previewScrollRef.current.scrollTop);
  }, [inspectedFile]);

  useLayoutEffect(() => {
    if (effectiveView !== "preview" || !inspectedFile || !previewScrollRef.current) return;
    const saved = savedScrollByFileRef.current.get(inspectedFile.id);
    if (saved !== undefined) {
      previewScrollRef.current.scrollTop = saved;
    }
  }, [effectiveView, inspectedFile?.id]);

  // Clear stale text selection draft when switching the previewed file.
  useEffect(() => {
    setSelectionDraft(null);
    setSelectionAnchor(undefined);
    setNoteDraft(undefined);
  }, [inspectedFile?.id]);

  useEffect(() => {
    setActiveSelection((current) => current && chatFiles.some((file) => file.id === current.file_id) ? current : null);
  }, [chatFiles]);

  const handleTextSelection = useCallback(
    (selectedText: string, locatorHint?: DocumentLocatorHint, firstLineRect?: DOMRect) => {
      if (!inspectedFile) return;
      const text = selectedText.trim();
      const selection = window.getSelection();
      const rect = firstLineRect ?? (selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : undefined);
      if (!text || !rect) return;
      const page = typeof locatorHint?.page === "number" ? `第 ${locatorHint.page} 页` : "";
      const sheet = typeof locatorHint?.sheet === "string" ? `工作表 ${locatorHint.sheet}` : "";
      const slide = typeof locatorHint?.slide === "number" ? `第 ${locatorHint.slide} 页` : "";
      const locatorLabel = page || sheet || slide || "选中内容";
      setSelectionDraft({
        file_id: inspectedFile.id,
        document_revision_id: "",
        chunk_id: null,
        locator: locatorHint ?? {},
        locator_label: locatorLabel,
        selected_text: text,
      });
      setSelectionAnchor(rect);
    },
    [inspectedFile],
  );

  const quoteSelectionToChat = useCallback(
    (explainImmediately: boolean) => {
      if (!selectionDraft || selectionDraft.file_id !== inspectedFile?.id) return;
      setActiveSelection(selectionDraft);
      onOpenChatForFile(inspectedFile);
      onActiveViewChange("chat");
      if (explainImmediately) {
        setQuestionSeed({
          id: `explain-${Date.now()}`,
          text: "请结合这份资料解释引用的原文。",
        });
        setAutoSubmitSeed(true);
      } else {
        setAutoSubmitSeed(false);
        setQuestionSeed(undefined);
      }
      if (previewScrollRef.current?.contains(window.getSelection()?.anchorNode ?? null)) {
        window.getSelection()?.removeAllRanges();
      }
      setSelectionDraft(null);
      setSelectionAnchor(undefined);
    },
    [inspectedFile, onActiveViewChange, onOpenChatForFile, selectionDraft],
  );

  const copySelection = useCallback(async () => {
    if (!selectionDraft) return;
    try {
      await navigator.clipboard.writeText(selectionDraft.selected_text);
      toast.success("已复制选中内容");
    } catch {
      toast.error("复制失败，请使用浏览器的复制功能重试。");
    }
  }, [selectionDraft]);

  const dismissSelection = useCallback(() => {
    if (previewScrollRef.current?.contains(window.getSelection()?.anchorNode ?? null)) {
      window.getSelection()?.removeAllRanges();
    }
    setSelectionDraft(null);
    setSelectionAnchor(undefined);
  }, []);

  useLayoutEffect(() => {
    const toolbar = selectionToolbarRef.current;
    if (!toolbar || !selectionDraft || !selectionAnchor) return;
    const viewport = window.visualViewport;
    const gap = 8;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const right = left + (viewport?.width ?? window.innerWidth);
    const bottom = top + (viewport?.height ?? window.innerHeight);
    toolbar.style.maxWidth = `${right - left - gap * 2}px`;
    const { offsetWidth: width, offsetHeight: height } = toolbar;
    const x = (selectionAnchor.left + selectionAnchor.right - width) / 2;
    const above = selectionAnchor.top - height - gap;
    const y = above >= top + gap ? above : selectionAnchor.bottom + gap;
    toolbar.style.left = `${Math.max(left + gap, Math.min(x, right - width - gap))}px`;
    toolbar.style.top = `${Math.max(top + gap, Math.min(y, bottom - height - gap))}px`;

    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    window.addEventListener("pointerdown", (event) => {
      if (!toolbar.contains(event.target as Node)) dismissSelection();
    }, options);
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        dismissSelection();
      }
    }, options);
    window.addEventListener("scroll", dismissSelection, options);
    window.addEventListener("resize", dismissSelection, options);
    viewport?.addEventListener("resize", dismissSelection, options);
    viewport?.addEventListener("scroll", dismissSelection, options);
    return () => listeners.abort();
  }, [dismissSelection, selectionAnchor, selectionDraft]);

  function markSelection(kind: "highlight" | "note") {
    if (!selectionDraft || selectionDraft.file_id !== inspectedFile?.id) return;
    const mark = createSelectionMark(kind, selectionDraft.selected_text, selectionDraft.locator);
    if (!mark) return;
    if (kind === "note") {
      setNoteDraft({ mark, text: "" });
      dismissSelection();
    } else if (saveMarks((current) => [...current, mark])) {
      dismissSelection();
      toast.success("已保存高亮");
    }
  }

  const clearSelection = useCallback(() => {
    setActiveSelection(null);
  }, []);

  // Desktop chat column drag resize.
  const beginChatResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startWidth = chatWidth;
      const previousSelect = document.body.style.userSelect;
      document.body.style.userSelect = "none";
      document.body.classList.add("is-resizing");

      const clamp = (value: number) => {
        const containerWidth = workspaceRef.current?.clientWidth ?? 960;
        const dynamicMax = Math.min(MAX_CHAT_WIDTH, Math.max(MIN_CHAT_WIDTH, containerWidth - 320));
        return Math.max(MIN_CHAT_WIDTH, Math.min(dynamicMax, Math.round(value)));
      };

      const onMove = (native: globalThis.PointerEvent) => {
        if (native.pointerId !== pointerId) return;
        const next = clamp(startWidth + (startX - native.clientX));
        workspaceRef.current?.style.setProperty("--library-chat-width", `${next}px`);
      };
      const finish = (native?: globalThis.PointerEvent) => {
        if (native && native.pointerId !== pointerId) return;
        document.body.style.userSelect = previousSelect;
        document.body.classList.remove("is-resizing");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        if (native) {
          onChatWidthChange(clamp(startWidth + (startX - native.clientX)));
        }
      };
      const cancel = () => {
        document.body.style.userSelect = previousSelect;
        document.body.classList.remove("is-resizing");
        workspaceRef.current?.style.setProperty("--library-chat-width", `${startWidth}px`);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
    },
    [chatWidth, onChatWidthChange],
  );

  const onChatResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 48 : 16;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onChatWidthChange(Math.min(MAX_CHAT_WIDTH, chatWidth + step));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onChatWidthChange(Math.max(MIN_CHAT_WIDTH, chatWidth - step));
      }
    },
    [chatWidth, onChatWidthChange],
  );

  const handleSelectCompactTab = (view: FileWorkspaceView) => {
    if (view === "chat") {
      if (inspectedFile && !chatFiles.some((item) => item.id === inspectedFile.id)) {
        onOpenChatForFile(inspectedFile);
      } else if (!hasChat && inspectedFile) {
        onOpenChatForFile(inspectedFile);
      }
    }
    onActiveViewChange(view);
  };

  const draft = selectionDraft?.file_id === inspectedFile?.id ? selectionDraft : null;
  const canMark = draft && inspectedFile && resolveFilePreviewKind(inspectedFile.original_name, inspectedFile.mime_type) === "pdf"
    && Array.isArray(draft.locator.bounding_rects) && draft.locator.bounding_rects.length > 0;
  const selectionToolbar = draft && selectionAnchor ? createPortal(
    <div aria-label="选区操作" className="file-workspace-selection-toolbar" role="toolbar" ref={selectionToolbarRef}
      onMouseDown={(event) => event.preventDefault()}>
        <Button onClick={() => void copySelection()} size="xs" type="button" variant="ghost">复制</Button>
        <Button onClick={() => quoteSelectionToChat(false)} size="xs" type="button" variant="ghost">引用到对话</Button>
        <Button onClick={() => quoteSelectionToChat(true)} size="xs" type="button" variant="ghost"><Sparkles className="size-3" /> 解释</Button>
        {canMark ? <>
          <Button onClick={() => markSelection("highlight")} size="xs" type="button" variant="ghost">高亮</Button>
          <Button onClick={() => markSelection("note")} size="xs" type="button" variant="ghost">批注</Button>
        </> : null}
        <Button aria-label="清除选区提示" onClick={dismissSelection} size="icon-xs" type="button" variant="ghost"><X className="size-3" /></Button>
    </div>, document.body,
  ) : null;

  return (
    <div
      className="file-workspace"
      data-active-view={effectiveView}
      data-chat-open={chatOpen && hasChat}
      data-has-chat={hasChat}
      data-has-preview={Boolean(inspectedFile)}
      ref={workspaceRef}
      style={{ "--library-chat-width": `${chatWidth}px` } as CSSProperties}
    >
      {/* Unified compact top bar + segmented view switcher (< 1024px: mobile full-screen & tablet right pane) */}
      <div className="file-workspace-compact-chrome">
        <header className="file-workspace-compact-header">
          <Button
            aria-label="返回资料库"
            className="file-workspace-back-btn shrink-0"
            onClick={onBack}
            ref={closeButtonRef}
            size="icon-sm"
            title="返回资料库"
            type="button"
            variant="ghost"
          >
            <ChevronLeft className="size-5" />
          </Button>
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={primaryTitle}>
            {primaryTitle}
          </h2>
          {primaryFile && moreTriggerProps ? (
            <Button
              {...moreTriggerProps}
              aria-label={`打开 ${primaryFile.original_name} 的更多操作`}
              className="shrink-0"
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <MoreHorizontal className="size-4" />
            </Button>
          ) : (
            <Button
              aria-label="关闭工作台"
              className="shrink-0"
              onClick={onBack}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <X className="size-4" />
            </Button>
          )}
        </header>

        {primaryFile ? (
          <div className="file-workspace-switcher-wrap">
            <div aria-label="工作台视图" className="file-workspace-switcher" role="tablist">
              <button
                aria-selected={effectiveView === "preview"}
                className="file-workspace-switcher__tab"
                onClick={() => handleSelectCompactTab("preview")}
                role="tab"
                type="button"
              >
                文件预览
              </button>
              <button
                aria-selected={effectiveView === "chat"}
                className="file-workspace-switcher__tab"
                onClick={() => handleSelectCompactTab("chat")}
                role="tab"
                type="button"
              >
                AI 对话
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Main split panes: both Preview & Chat stay mounted to preserve state, scroll position, and active streams */}
      <div className="file-workspace-panes">
        {inspectedFile ? (
          <aside
            aria-label="快速预览"
            className="file-library-preview"
            data-pane-active={effectiveView === "preview"}
            {...previewContextMenuProps}
          >
            <header className="file-library-pane-header file-workspace-desktop-header">
              <Button
                aria-label={listCollapsed ? "展开文件列表" : "折叠文件列表"}
                className="shrink-0"
                onClick={onToggleListCollapsed}
                size="icon-sm"
                title={listCollapsed ? "展开文件列表" : "折叠文件列表"}
                type="button"
                variant="ghost"
              >
                {listCollapsed ? (
                  <PanelLeftOpen className="size-4" />
                ) : (
                  <PanelLeftClose className="size-4" />
                )}
              </Button>
              <h2
                className="min-w-0 flex-1 truncate text-sm font-semibold"
                title={inspectedFile.original_name}
              >
                {inspectedFile.original_name}
              </h2>
              <Button
                aria-label={chatOpen && hasChat ? "收起文件对话" : "围绕此文件提问"}
                aria-pressed={chatOpen && hasChat}
                onClick={() =>
                  chatOpen && hasChat ? onCloseChat() : onOpenChatForFile(inspectedFile)
                }
                size="icon-sm"
                title={chatOpen && hasChat ? "收起文件对话" : "围绕此文件提问"}
                type="button"
                variant={chatOpen && hasChat ? "secondary" : "ghost"}
              >
                <Sparkles className="size-4" />
              </Button>
              <Button
                aria-label="完整阅读"
                onClick={() => onOpenFullReader(inspectedFile)}
                size="icon-sm"
                title="完整阅读"
                type="button"
                variant="ghost"
              >
                <Maximize2 className="size-4" />
              </Button>
              <Button
                aria-label="文件信息"
                onClick={() => onShowInfo(inspectedFile)}
                size="icon-sm"
                title="文件信息"
                type="button"
                variant="ghost"
              >
                <Info className="size-4" />
              </Button>
              <Button
                aria-label="下载"
                disabled={downloadPending}
                onClick={() => onDownload(inspectedFile)}
                size="icon-sm"
                title="下载"
                type="button"
                variant="ghost"
              >
                <Download className="size-4" />
              </Button>
              <Button
                aria-label="关闭快速预览"
                onClick={onClosePreview}
                size="icon-sm"
                title="关闭预览"
                type="button"
                variant="ghost"
              >
                <X className="size-4" />
              </Button>
            </header>

            <div
              className="file-library-preview-content"
              onScroll={handlePreviewScroll}
              ref={previewScrollRef}
            >
              <FilePreviewContent
                fileId={inspectedFile.id}
                fileSize={inspectedFile.size_bytes}
                filename={inspectedFile.original_name}
                htmlCompactHeader
                imageInteractive
                mimeType={inspectedFile.mime_type}
                onPdfPageChange={dismissSelection}
                onTextSelection={handleTextSelection}
                pdfHighlightsByPage={highlightsByPage}
              />
            </div>

          </aside>
        ) : null}

        {inspectedFile && hasChat && chatOpen ? (
          <div
            aria-label="调整文件对话栏宽度"
            aria-orientation="vertical"
            aria-valuemax={MAX_CHAT_WIDTH}
            aria-valuemin={MIN_CHAT_WIDTH}
            aria-valuenow={Math.round(chatWidth)}
            className="file-library-resizer file-library-resizer--chat"
            onKeyDown={onChatResizeKeyDown}
            onPointerDown={beginChatResize}
            role="separator"
            tabIndex={0}
          />
        ) : null}

        {hasChat ? (
          <aside
            aria-label="文件对话"
            className="file-library-chat"
            data-desktop-open={chatOpen}
            data-pane-active={effectiveView === "chat"}
            hidden={!chatOpen}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes(dragType)) {
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
              }
            }}
            onDrop={(event) => {
              const data = event.dataTransfer.getData(dragType);
              if (!data) return;
              event.preventDefault();
              try {
                const ids: unknown = JSON.parse(data);
                if (Array.isArray(ids)) {
                  const validIds = allFiles
                    .filter((file) => ids.includes(file.id))
                    .map((file) => file.id);
                  if (validIds.length) onDropLibraryFiles(validIds);
                }
              } catch {
                /* Ignore invalid drag data. */
              }
            }}
          >
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <Suspense fallback={<LoadingState />}>
                <DocumentChatPanel
                  additionalFiles={chatFiles.slice(1)}
                  autoSubmitSeed={autoSubmitSeed}
                  closeClassName="hidden lg:inline-flex"
                  compactHeader
                  file={chatFiles[0]}
                  libraryLayout
                  onAddFiles={onAddFilesToChat}
                  onClearSelection={clearSelection}
                  onClose={onCloseChat}
                  onIndexFile={onIndexFile}
                  onPickSession={onPickSession}
                  onRemoveFile={onRemoveChatFile}
                  onSessionChange={onSessionChange}
                  questionSeed={questionSeed}
                  selection={activeSelection}
                  sessionId={chatSessionId}
                  workspaceId={workspaceId}
                />
              </Suspense>
            </div>
          </aside>
        ) : null}
      </div>
      {selectionToolbar}
      <Dialog open={Boolean(noteDraft)} onOpenChange={(open) => { if (!open) setNoteDraft(undefined); }}>
        {noteDraft ? <DialogContent className="sm:max-w-md">
          <DialogTitle>添加阅读批注</DialogTitle>
          <DialogDescription>第 {noteDraft.mark.page} 页</DialogDescription>
          <blockquote className="max-h-32 overflow-auto border-l-2 pl-3 text-sm whitespace-pre-wrap text-muted-foreground">{noteDraft.mark.text}</blockquote>
          <form className="grid gap-3" onSubmit={(event) => {
            event.preventDefault();
            const note = noteDraft.text.trim();
            if (!note || !saveMarks((current) => [...current, { ...noteDraft.mark, note }])) return;
            setNoteDraft(undefined);
            dismissSelection();
            toast.success("已保存批注，可在完整阅读的标记列表中查看");
          }}>
            <Textarea aria-label="批注内容" placeholder="写下你的想法…" value={noteDraft.text} onChange={(event) => setNoteDraft({ ...noteDraft, text: event.currentTarget.value })} />
            <div className="flex justify-end gap-2">
              <Button onClick={() => setNoteDraft(undefined)} size="sm" type="button" variant="outline">取消</Button>
              <Button disabled={!noteDraft.text.trim()} size="sm" type="submit">保存批注</Button>
            </div>
          </form>
        </DialogContent> : null}
      </Dialog>
    </div>
  );
}
