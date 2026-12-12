import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from "react";

import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useSessionPicker } from "@/lib/session-queries";

export function FileSessionPicker({ workspaceId, onClose, onPick }: {
  workspaceId: string;
  onClose: () => void;
  onPick: (sessionId: string) => void;
}) {
  useUiLocale();
  const [search, setSearch] = useState("");
  const sessions = useSessionPicker(workspaceId, search, true);
  const available = sessions.data.filter((session) => !["archived", "closed"].includes(session.status));
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>添加到会话</DialogTitle>
          <DialogDescription>选择会话后，文件会出现在输入框旁，发送消息时才会加入会话。</DialogDescription>
        </DialogHeader>
        <ClearableSearchInput aria-label={translateUi("搜索会话", "Search conversations")} value={search} onChange={setSearch} placeholder="搜索会话标题" />
        <div className="max-h-[45svh] space-y-1 overflow-auto">
          {sessions.waiting || sessions.isPending ? <p role="status">正在加载会话…</p> : sessions.isError ? <p role="alert">无法加载会话 <Button onClick={() => void sessions.refetch()} size="xs" variant="ghost">{translateUi("重试", "Retry")}</Button></p> : !available.length ? <p className="text-sm text-muted-foreground">{translateUi("没有匹配的会话", "No matching conversations")}</p> : null}
          {sessions.waiting ? null : available.map((session) => (
            <Button className="w-full justify-start" key={session.id} onClick={() => { onPick(session.id); onClose(); }} variant="ghost"><span className="truncate">{session.title}</span></Button>
          ))}
          {!sessions.waiting && sessions.hasNextPage ? <Button disabled={sessions.isFetchingNextPage} onClick={() => void sessions.fetchNextPage()} variant="ghost">{translateUi("加载更多", "Load more")}</Button> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
