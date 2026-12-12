import { useState } from "react";
import { Library, Pencil, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { tx, useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { PaperSearchRequest } from "@/types/papers";
import { PAPER_CHANNEL_LIMIT, paperSearchSignature, usePaperChannels, type PaperChannel } from "./paper-channels";

function channelSummary(request: PaperSearchRequest) {
  return [request.provider === "arxiv" ? "arXiv" : "OpenAlex", request.query,
    request.author, request.year_from || request.year_to ? `${request.year_from ?? "…"}–${request.year_to ?? "…"}` : "",
    request.open_access_only ? tx("开放获取", "Open access") : "", request.sort === "newest" ? tx("最新优先", "Newest first") : ""].filter(Boolean).join(" · ");
}

export function PaperChannelControls({ workspaceId, getRequest, onRun, busy }: {
  workspaceId: string;
  getRequest: () => PaperSearchRequest | undefined;
  onRun: (request: PaperSearchRequest) => void;
  busy: boolean;
}) {
  useI18n();
  const { channels, saveChannel, removeChannel } = usePaperChannels(workspaceId);
  const [draft, setDraft] = useState<{ id?: string; name: string; request: PaperSearchRequest }>();
  const [deleting, setDeleting] = useState<PaperChannel>();
  const [error, setError] = useState("");

  return <section aria-label={tx("论文渠道", "Paper channels")} className="min-w-0 space-y-2 border-b pb-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2 text-sm"><Library className="size-4 text-muted-foreground" /><h3 className="font-medium">{tx("论文渠道", "Paper channels")}</h3><span className="text-xs text-muted-foreground">{tx("本机", "This device")} · {channels.length}/{PAPER_CHANNEL_LIMIT}</span></div>
      <Button type="button" size="sm" variant="ghost" aria-label={tx("保存为论文渠道", "Save as paper channel")} onClick={() => {
        const request = getRequest();
        if (!request) return;
        const existing = channels.find(channel => paperSearchSignature(channel.request) === paperSearchSignature(request));
        setError("");
        setDraft(existing ?? { name: request.query.slice(0, 60), request });
      }}><Plus className="size-4" />{tx("保存渠道", "Save channel")}</Button>
    </div>
    {channels.length > 0 ? <ul className="max-h-48 divide-y overflow-y-auto overscroll-contain" aria-label={tx("已保存论文渠道", "Saved paper channels")}>
      {channels.map(channel => <li key={channel.id} className="flex min-w-0 items-center gap-1 py-1">
        <button type="button" disabled={busy} aria-label={`${tx("打开渠道", "Open channel")} ${channel.name}`} title={channelSummary(channel.request)} onClick={() => onRun(channel.request)} className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-2 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
          <Search className="size-3.5 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{channel.name}</span><span className="shrink-0 text-xs text-muted-foreground">{channel.request.provider === "arxiv" ? "arXiv" : "OpenAlex"}</span>
        </button>
        <Button type="button" size="icon-sm" variant="ghost" title={tx("编辑渠道", "Edit channel")} aria-label={`${tx("编辑渠道", "Edit channel")} ${channel.name}`} onClick={() => { setError(""); setDraft(channel); }}><Pencil className="size-3.5" /></Button>
        <Button type="button" size="icon-sm" variant="ghost" title={tx("删除渠道", "Delete channel")} aria-label={`${tx("删除渠道", "Delete channel")} ${channel.name}`} onClick={() => { setError(""); setDeleting(channel); }}><Trash2 className="size-3.5" /></Button>
      </li>)}
    </ul> : null}
    <Dialog open={Boolean(draft)} onOpenChange={open => { if (!open) setDraft(undefined); }}>
      <DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>{draft?.id ? tx("编辑论文渠道", "Edit paper channel") : tx("保存论文渠道", "Save paper channel")}</DialogTitle><DialogDescription>{tx("本机保存的检索条件", "Search criteria saved on this device")}</DialogDescription></DialogHeader>
        <form className="min-w-0 space-y-4" onSubmit={event => {
          event.preventDefault();
          if (draft) { const message = saveChannel(draft); if (message) setError(message); else setDraft(undefined); }
        }} onKeyDown={event => { if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }}>
          <div className="space-y-2"><Label htmlFor="paper-channel-name">{tx("渠道名称", "Channel name")}</Label><Input id="paper-channel-name" autoFocus maxLength={60} value={draft?.name ?? ""} onChange={event => setDraft(current => current ? { ...current, name: event.target.value } : current)} /></div>
          {draft ? <p className="break-words text-xs leading-5 text-muted-foreground">{channelSummary(draft.request)}</p> : null}
          {draft?.id ? <Button type="button" variant="ghost" size="sm" onClick={() => { const request = getRequest(); if (request) { setDraft(current => current ? { ...current, request } : current); setError(""); } else setError(tx("请先在搜索表单中填写有效条件", "Enter valid search criteria first")); }}><RefreshCw className="size-3.5" />{tx("替换为当前筛选", "Use current filters")}</Button> : null}
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          <DialogFooter><Button type="button" variant="outline" onClick={() => setDraft(undefined)}>{tx("取消", "Cancel")}</Button><Button type="submit">{tx("保存渠道", "Save channel")}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(deleting)} onOpenChange={open => { if (!open) setDeleting(undefined); }}>
      <DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>{tx("删除论文渠道", "Delete paper channel")}</DialogTitle><DialogDescription className="break-words">{deleting?.name} · {tx("仅移除此检索渠道，已收藏的论文不受影响。", "Only this saved search will be removed. Saved papers are not affected.")}</DialogDescription></DialogHeader>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <DialogFooter><Button type="button" variant="outline" onClick={() => setDeleting(undefined)}>{tx("取消", "Cancel")}</Button><Button type="button" variant="destructive" aria-label={tx("确认删除渠道", "Confirm channel deletion")} onClick={() => { if (deleting) { const message = removeChannel(deleting.id); if (message) setError(message); else setDeleting(undefined); } }}><Trash2 className="size-4" />{tx("删除渠道", "Delete channel")}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </section>;
}
