import { useId, useState, type ComponentProps } from "react";
import { Check, CircleAlert, Eraser, Hand, Highlighter, MousePointer2, Paintbrush, Pencil, Redo2, SlidersHorizontal, Trash2, Type, Undo2, HardDrive, Timer } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { tx } from "@/lib/i18n";
import { type PdfInkController, type PdfReaderTool, type usePdfInk } from "./pdf-ink";

export function PdfToolButton({ label, children, ...props }: ComponentProps<typeof Button> & { label: string }) {
  return <Tooltip><TooltipTrigger asChild><Button {...props} aria-label={label} size="icon-sm" type="button" variant="ghost">{children}</Button></TooltipTrigger><TooltipContent side="bottom" container={document.fullscreenElement as HTMLElement | null}>{label}</TooltipContent></Tooltip>;
}

export function PdfAnnotationToolbar({ ink, store, page, ready, onToolChange, onColorChange, onSizeChange }: {
  ink: PdfInkController;
  store: ReturnType<typeof usePdfInk>;
  page: number;
  ready: boolean;
  onToolChange: (tool: PdfReaderTool) => void;
  onColorChange: (color: string) => void;
  onSizeChange: (size: number) => void;
}) {
  const [clearOpen, setClearOpen] = useState(false);
  const sizeId = useId();
  const container = document.fullscreenElement as HTMLElement | null;
  const drawing = ink.tool === "pen" || ink.tool === "marker";
  const textTool = ink.tool === "text";
  const styling = drawing || textTool;
  const tools = [
    ["select", tx("选择文本", "Select text"), MousePointer2],
    ["hand", tx("手形拖动", "Pan document"), Hand],
    ["pen", tx("画笔", "Pen"), Pencil],
    ["marker", tx("荧光笔", "Highlighter"), Highlighter],
    ["text", tx("文字批注", "Text annotation"), Type],
    ["eraser", tx("橡皮擦（整笔擦除）", "Eraser (whole stroke)"), Eraser],
  ] as const;
  const hasAnnotations = Boolean(ink.strokesByPage[page]?.length || ink.textsByPage?.[page]?.length);
  const saveLabel = !store.writable ? tx("笔迹存储不可用，未覆盖本机记录", "Ink storage unavailable. Local data is unchanged.")
    : store.persistent ? tx("笔迹保存在本机，不修改原 PDF", "Ink is saved on this device. The original PDF is unchanged.")
      : tx("临时笔迹，关闭预览后不保留", "Temporary ink. It is not retained after closing the preview.");
  const SaveIcon = !store.writable ? CircleAlert : store.persistent ? HardDrive : Timer;
  return <>
    <div className="pdf-annotation-toolbar" role="toolbar" aria-label={tx("PDF 标注工具", "PDF annotation tools")}>
      <div className="pdf-annotation-toolbar__group" role="group" aria-label={tx("阅读工具", "Reading tools")}>
        {tools.map(([tool, label, Icon]) => <PdfToolButton key={tool} label={label} aria-pressed={ink.tool === tool}
          disabled={!ready || (!store.writable && tool !== "select" && tool !== "hand")}
          onClick={() => onToolChange(tool)}><Icon /></PdfToolButton>)}
      </div>
      <span className="pdf-toolbar-divider" />
      <div className="pdf-annotation-toolbar__group" role="group" aria-label={tx("笔迹历史", "Ink history")}>
        <PdfToolButton label={tx("撤销笔迹", "Undo ink")} disabled={!store.canUndo || !store.writable} onClick={store.undo}><Undo2 /></PdfToolButton>
        <PdfToolButton label={tx("重做笔迹", "Redo ink")} disabled={!store.canRedo || !store.writable} onClick={store.redo}><Redo2 /></PdfToolButton>
      </div>
      <span className="pdf-toolbar-divider" />
      <Popover><PopoverTrigger asChild><Button className="pdf-ink-color-trigger" size="icon-sm" variant="ghost" type="button" disabled={!styling || !store.writable} aria-label={textTool ? tx("文字颜色", "Text color") : tx("笔迹颜色", "Ink color")} title={textTool ? tx("文字颜色", "Text color") : tx("笔迹颜色", "Ink color")}><Paintbrush /><span style={{ backgroundColor: ink.color }} /></Button></PopoverTrigger>
        <PopoverContent container={container} className="pdf-ink-palette" aria-label={textTool ? tx("选择文字颜色", "Choose text color") : tx("选择笔迹颜色", "Choose ink color")}>
          {([["#202124", tx("墨黑", "Black")], ["#dc2626", tx("红色", "Red")], ["#2563eb", tx("蓝色", "Blue")], ["#15803d", tx("绿色", "Green")], ["#eab308", tx("黄色", "Yellow")]] as const).map(([color, label]) =>
            <button key={color} type="button" aria-label={label} title={label} aria-pressed={ink.color === color} style={{ backgroundColor: color }} onClick={() => onColorChange(color)}>{ink.color === color ? <Check className="size-4" /> : null}</button>)}
        </PopoverContent>
      </Popover>
      <Popover><PopoverTrigger asChild><Button size="icon-sm" variant="ghost" type="button" disabled={!styling || !store.writable} aria-label={textTool ? tx("文字字号", "Font size") : tx("笔迹粗细", "Ink thickness")} title={textTool ? tx("文字字号", "Font size") : tx("笔迹粗细", "Ink thickness")}><SlidersHorizontal /></Button></PopoverTrigger>
        <PopoverContent container={container} className="pdf-ink-size" aria-label={textTool ? tx("调整文字字号", "Adjust font size") : tx("调整笔迹粗细", "Adjust ink thickness")}>
          <label htmlFor={sizeId}>{textTool ? tx("字号", "Font size") : tx("粗细", "Thickness")}<output>{ink.size} pt</output></label>
          <input id={sizeId} aria-label={textTool ? tx("文字字号", "Font size") : tx("笔迹粗细", "Ink thickness")} type="range" min={textTool ? 10 : ink.tool === "marker" ? 8 : 1} max={textTool ? 28 : ink.tool === "marker" ? 28 : 8} step={ink.tool === "marker" ? 2 : 1} value={ink.size} onChange={event => onSizeChange(Number(event.target.value))} />
          {textTool ? (
            <div className="flex h-8 items-center justify-center font-medium leading-none" style={{ color: ink.color, fontSize: `${ink.size}px` }} aria-hidden="true">Aa</div>
          ) : (
            <svg width="176" height="32" aria-hidden="true"><path d="M12 16 H164" stroke={ink.color} strokeWidth={ink.size} strokeLinecap="round" opacity={ink.tool === "marker" ? 0.35 : 1} /></svg>
          )}
        </PopoverContent>
      </Popover>
      <PdfToolButton label={tx("清除本页批注", "Clear page annotations")} disabled={!ready || !hasAnnotations || !store.writable} onClick={() => setClearOpen(true)}><Trash2 /></PdfToolButton>
      <Tooltip><TooltipTrigger asChild><span className="pdf-ink-save-state" tabIndex={0} role="status" aria-label={saveLabel}><SaveIcon className="size-3.5" /></span></TooltipTrigger><TooltipContent container={container} side="bottom">{saveLabel}</TooltipContent></Tooltip>
    </div>
    <AlertDialog open={clearOpen} onOpenChange={setClearOpen}>
      <AlertDialogContent container={container}><AlertDialogHeader><AlertDialogTitle>{tx(`清除第 ${page} 页批注？`, `Clear annotations on page ${page}?`)}</AlertDialogTitle>
        <AlertDialogDescription>{tx("仅清除本页画笔、荧光笔和文字批注，不影响原 PDF、文本高亮或书签。", "Only pen strokes, highlighter strokes and text annotations on this page will be cleared. The original PDF, text highlights and bookmarks are unchanged.")}</AlertDialogDescription>
      </AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{tx("取消", "Cancel")}</AlertDialogCancel><AlertDialogAction onClick={event => { if (!store.clearPage(page)) event.preventDefault(); }}>{tx("确认清除", "Clear page")}</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
    </AlertDialog>
  </>;
}
