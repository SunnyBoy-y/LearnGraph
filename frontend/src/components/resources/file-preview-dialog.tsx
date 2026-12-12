import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import type { ComponentProps, ReactNode } from "react";
import { Link, useInRouterContext, useLocation, useParams } from "react-router-dom";
import { Maximize2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";

import { WorkspaceFileLink } from "./workspace-file-link";
import { FilePreviewContent } from "./file-preview-content";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type FilePreviewDialogProps = ComponentProps<typeof FilePreviewContent> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  description?: ReactNode;
};

function StoredFileActions({ fileId, onClose }: { fileId: string; onClose: () => void }) {
  useUiLocale();
  const { workspaceId, sessionId } = useParams();
  const { pathname, search, hash } = useLocation();
  if (!workspaceId) return null;
  const reader = `/w/${encodeURIComponent(workspaceId)}/documents/${encodeURIComponent(fileId)}`;
  const reading = new URLSearchParams({ fromPreview: pathname + search + hash });
  const chat = new URLSearchParams(reading);
  chat.set("panel", "chat");
  if (sessionId && sessionId !== "new") chat.set("chat", sessionId);
  return <div className="flex gap-1">
    <WorkspaceFileLink fileId={fileId} onOpen={onClose} />
    <Button asChild size="xs" variant="ghost"><Link to={`${reader}?${reading}`} onClick={onClose}><Maximize2 />{translateUi("完整阅读", "Read full document")}</Link></Button>
    <Button asChild size="xs" variant="outline"><Link to={`${reader}?${chat}`} onClick={onClose}><Sparkles />{translateUi("提问", "Ask")}</Link></Button>
  </div>;
}

export function FilePreviewDialog({ open, onOpenChange, description = translateUi("内置文件预览", "Built-in file preview"), ...props }: FilePreviewDialogProps) {
  useUiLocale();
  const inRouter = useInRouterContext();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(92svh,58rem)] w-full max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl" showCloseButton>
        <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12">
          <DialogTitle className="truncate">{props.filename}</DialogTitle>
          <DialogDescription className="truncate">{description}</DialogDescription>
          {inRouter && props.fileId ? <StoredFileActions fileId={props.fileId} onClose={() => onOpenChange(false)} /> : null}
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-auto bg-muted/15">
          {open ? <FilePreviewContent {...props} imageZoom={props.imageZoom ?? true} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
