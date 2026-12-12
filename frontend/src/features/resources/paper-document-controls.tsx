import { lazy, Suspense, useContext, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileDown, FileSearch, LoaderCircle, RefreshCw } from "lucide-react";

import { ApiError } from "@/api/client";
import { importPaperDocument, listPaperDocuments } from "@/api/papers";
import { pdfInkStorageKey } from "@/components/resources/pdf-ink";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AuthContext } from "@/features/auth/auth-context-value";
import { tx, useI18n } from "@/lib/i18n";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { Paper, PaperDocument, PaperImportResponse } from "@/types/papers";
import type { SourceRecord } from "@/types/workflow";

type PaperTarget = Pick<Paper, "provider" | "paper_id" | "title" | "pdf_url" | "open_access">;
type Props = { workspaceId: string; paper?: PaperTarget; source?: SourceRecord; onImported?: (source: SourceRecord) => void };
const FilePreviewDialog = lazy(() => import("@/components/resources/file-preview-dialog").then(module => ({ default: module.FilePreviewDialog })));

function sourceTarget(source?: SourceRecord): PaperTarget | undefined {
  const value = source?.metadata_json.paper;
  if (!value || typeof value !== "object") return;
  const paper = value as Partial<Paper>;
  if (!["arxiv", "openalex"].includes(paper.provider ?? "") || typeof paper.paper_id !== "string" || !paper.paper_id) return;
  return { provider: paper.provider!, paper_id: paper.paper_id, title: source!.title,
    pdf_url: typeof paper.pdf_url === "string" ? paper.pdf_url : null, open_access: paper.open_access === true };
}

function publicHost(paper?: PaperTarget) {
  try {
    const url = new URL(paper?.pdf_url ?? "");
    return paper?.open_access && ["https:", "http:"].includes(url.protocol) ? url.hostname : "";
  } catch { return ""; }
}

function validDocument(value: unknown, workspaceId: string): value is PaperDocument {
  if (!value || typeof value !== "object") return false;
  const document = value as Partial<PaperDocument>;
  const file = document.file;
  return Boolean(file && typeof file.id === "string" && file.id && file.workspace_id === workspaceId &&
    file.mime_type === "application/pdf" && file.storage_status === "stored" && typeof file.original_name === "string" &&
    ["arxiv", "openalex"].includes(document.provider ?? "") && typeof document.paper_id === "string" && document.paper_id &&
    typeof document.source_id === "string" && document.source_id && typeof document.document_sha256 === "string" &&
    /^[a-f\d]{64}$/i.test(document.document_sha256) && document.document_sha256 === file.sha256);
}

function redirectHost(error: unknown) {
  if (!(error instanceof ApiError) || !["paper_redirect_authorization_required", "paper_domain_authorization_required"].includes(error.code)) return;
  const host = (error.details as { hostname?: unknown } | undefined)?.hostname;
  return typeof host === "string" && host ? host : undefined;
}

function samePaper(document: Pick<PaperDocument, "provider" | "paper_id">, target?: PaperTarget) {
  if (!target || document.provider !== target.provider) return false;
  const resolved = target.provider === "arxiv" && !/v\d+$/.test(target.paper_id) ? document.paper_id.replace(/v\d+$/, "") : document.paper_id;
  return resolved === target.paper_id;
}

export function PaperDocumentControls(props: Props) {
  const auth = useContext(AuthContext);
  const target = props.paper ?? sourceTarget(props.source);
  const key = JSON.stringify([auth?.userId, props.workspaceId, props.source?.id, target?.provider, target?.paper_id]);
  return <ScopedPaperDocumentControls key={key} {...props} paper={target} />;
}

function ScopedPaperDocumentControls({ workspaceId, paper, source, onImported }: Props) {
  useI18n();
  const auth = useContext(AuthContext);
  const canRead = auth?.workspaceId === workspaceId && auth.effectivePermissions.includes("workspace.read");
  const canImport = auth?.workspaceId === workspaceId && auth.effectivePermissions.includes("workspace.write");
  const host = publicHost(paper);
  const client = useQueryClient();
  const alive = useRef(true);
  const controller = useRef<AbortController | undefined>(undefined);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [approved, setApproved] = useState<string[]>([]);
  const [imported, setImported] = useState<PaperImportResponse>();
  const [preview, setPreview] = useState<PaperDocument>();
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; controller.current?.abort(); };
  }, []);

  const originals = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "paper-documents", source?.id),
    queryFn: ({ signal }) => listPaperDocuments(source!.id, { signal, headers: { "X-Workspace-ID": workspaceId } }),
    enabled: Boolean(source?.id && canRead), retry: false,
  });
  const received = Array.isArray(originals.data) ? originals.data : [];
  const invalid = originals.data !== undefined && (!Array.isArray(originals.data) || received.some(item => !validDocument(item, workspaceId) || item.source_id !== source?.id));
  const documents = invalid ? [] : received;
  const available = imported && !documents.some(item => item.file.id === imported.file.id) ? [imported, ...documents] : documents;
  const hasCurrent = available.some(item => samePaper(item, paper));

  const save = useMutation({
    mutationFn: async (domains: string[]) => {
      if (!alive.current) throw new DOMException("Paper import is no longer active", "AbortError");
      if (!canImport || !paper || !host) throw new Error(tx("当前账号不能保存此论文 PDF", "This account cannot save this paper PDF."));
      const request = new AbortController();
      controller.current = request;
      try {
        const result = await importPaperDocument({ provider: paper.provider, paper_id: paper.paper_id, authorized_domains: domains }, { signal: request.signal, headers: { "X-Workspace-ID": workspaceId } });
        if (!validDocument(result, workspaceId) || !samePaper(result, paper) ||
            result.source?.workspace_id !== workspaceId || result.source.id !== result.source_id) {
          throw new Error(tx("PDF 返回的论文版本或工作区信息不一致，未打开文件", "The returned paper version or workspace does not match. The file was not opened."));
        }
        return result;
      } finally { if (controller.current === request) controller.current = undefined; }
    },
    onSuccess: (result) => {
      if (!alive.current) return;
      setImported(result);
      setConfirmOpen(false);
      client.setQueryData<PaperDocument[]>(workspaceQueryKey(workspaceId, "paper-documents", result.source_id), current =>
        [result, ...(current ?? []).filter(item => item.file.id !== result.file.id)]);
      void client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
      void client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "paper-library") });
      void client.invalidateQueries({ queryKey: ["source-records"] });
      onImported?.(result.source);
      toast.success(result.reused ? tx("已复用资料库中的 PDF", "Reused the library PDF.") : tx("原始 PDF 已保存到资料库", "The original PDF was saved to the library."));
    },
  });
  const challenge = redirectHost(save.error);
  const title = !canImport ? tx("需要当前工作区的写入权限", "Workspace write permission is required.") : !host ? tx("未提供可公开获取的 PDF", "No publicly accessible PDF is available.") : undefined;
  const start = (domains: string[]) => { setApproved(domains); save.mutate(domains); };
  return <div className="min-w-0 space-y-2" role="region" aria-label={tx("论文 PDF", "Paper PDF")}>
    <div className="flex flex-wrap items-center gap-2">
      {!hasCurrent ? <Button type="button" size="sm" variant="outline" disabled={!canImport || !host || originals.isFetching || invalid} title={title}
        onClick={() => { save.reset(); setApproved([]); setConfirmOpen(true); }}><FileDown className="size-4" />{tx("保存 PDF 到资料库", "Save PDF to library")}</Button> : <span className="text-xs text-muted-foreground">{tx("PDF 已入库", "PDF saved")}</span>}
      {source && canRead && originals.isPending ? <span className="flex items-center gap-1 text-xs text-muted-foreground" role="status"><LoaderCircle className="size-3 animate-spin" />{tx("查询已保存 PDF…", "Checking saved PDFs…")}</span> : null}
      {originals.isError || invalid ? <>
        <p className="text-xs text-destructive" role="alert">{invalid ? tx("PDF 关联记录异常，未打开文件", "The PDF reference is invalid. No file was opened.") : tx("无法查询已保存 PDF", "Could not check saved PDFs.")}</p>
        <Button type="button" size="sm" variant="ghost" onClick={() => void originals.refetch()} disabled={originals.isFetching}><RefreshCw className="size-3.5" />{tx("重试查询", "Retry lookup")}</Button>
      </> : null}
    </div>
    {available.map(item => <div key={item.file.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-b py-2 text-sm">
      <span className="min-w-0 flex-1 basis-40 break-words text-xs text-muted-foreground">{item.file.original_name}</span>
      <Button type="button" size="sm" variant="outline" onClick={() => setPreview(item)} disabled={!canRead}><FileSearch className="size-4" />{tx("打开 PDF", "Open PDF")}</Button>
    </div>)}
    <Dialog open={confirmOpen} onOpenChange={open => { if (!save.isPending) setConfirmOpen(open); }}>
      <DialogContent showCloseButton={!save.isPending} aria-busy={save.isPending} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md"><DialogHeader>
        <DialogTitle>{tx("保存论文 PDF", "Save paper PDF")}</DialogTitle>
        <DialogDescription>{tx("将原始 PDF 保存到当前工作区资料库，不自动建立索引或发送对话。", "Save the original PDF to this workspace without automatically indexing it or sending a message.")}</DialogDescription>
      </DialogHeader>
        <p className="break-words text-sm font-medium">{paper?.title}</p>
        <dl className="space-y-2 text-sm"><div><dt className="text-xs text-muted-foreground">{tx("请求访问的域名", "Domain to access")}</dt><dd className="break-all font-medium">{host}</dd></div>
          {approved.filter(domain => domain !== host).map(domain => <div key={domain}><dt className="text-xs text-muted-foreground">{tx("已确认的跳转域名", "Approved redirect domain")}</dt><dd className="break-all">{domain}</dd></div>)}
        </dl>
        {save.error ? <p role="alert" className="break-words text-sm text-destructive">{save.error instanceof Error ? save.error.message : tx("PDF 保存失败", "Could not save the PDF.")}</p> : null}
        {challenge ? <p className="break-all text-sm">{tx("另需访问", "Additional domain")}: <strong>{challenge}</strong></p> : null}
        <DialogFooter><Button type="button" variant="outline" disabled={save.isPending} onClick={() => setConfirmOpen(false)}>{tx("取消", "Cancel")}</Button>
          <Button type="button" disabled={save.isPending || !canImport || !host} onClick={() => start(Array.from(new Set(challenge ? [...approved, host, challenge] : [host, ...approved])))}>
            {save.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <FileDown className="size-4" />}
            {save.isPending ? tx("正在保存…", "Saving…") : challenge ? tx("授权此域名并重试", "Approve domain and retry") : tx("确认保存 PDF", "Confirm PDF save")}
          </Button></DialogFooter>
      </DialogContent>
    </Dialog>
    {preview ? <Suspense fallback={<p role="status" className="text-xs text-muted-foreground">{tx("正在打开 PDF…", "Opening PDF…")}</p>}><FilePreviewDialog open onOpenChange={open => { if (!open) setPreview(undefined); }} fileId={preview.file.id} fileSize={preview.file.size_bytes}
      filename={preview.file.original_name} mimeType="application/pdf" pdfInkKey={pdfInkStorageKey(workspaceId, preview.file.id)}
      description={tx("已保存的论文原始 PDF", "Saved original paper PDF")}
      className="flex h-[min(66svh,42rem,calc(92svh_-_10rem))] flex-col overflow-hidden [&>.document-pdf-surface--continuous]:h-auto [&>.document-pdf-surface--continuous]:min-h-0 [&>.document-pdf-surface--continuous]:flex-1" /></Suspense> : null}
  </div>;
}
