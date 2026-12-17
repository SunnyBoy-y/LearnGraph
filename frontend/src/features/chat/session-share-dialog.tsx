import { useStopSharing } from "@/components/shared/stop-sharing-dialog";
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useCallback, useEffect, useState } from "react";
import { toast } from '@/lib/notifications';
import { Check, Copy, Link2, Trash2 } from "lucide-react";

import {
  createSessionShare,
  listSessionShares,
  revokeSessionShare,
  revokeSessionShareToken,
  sessionShareUrl,
  type SessionShareCreate,
  type SessionShareDetailView,
  type SessionShareTokenCreated,
} from "@/api/session-sharing";
import { listSessionMessages } from "@/api/sessions";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { Message } from "@/types/sessions";

const SCOPE_OPTIONS: Array<{ value: "full" | "range" | "answers"; label: string; hint: string }> = [
  { value: "full", get label() { return translateUi("整段对话", "Entire conversation") }, get hint() { return translateUi("分享全部消息", "Share all messages") } },
  { value: "range", label: "区间", get hint() { return translateUi("只分享选定的消息范围", "Share selected message range") } },
  { value: "answers", label: "仅回答", get hint() { return translateUi("只分享 AI 回答，不含你的提问", "Share AI responses only, without your questions") } },
];

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function messageSummary(message: Message): string {
  const text = (message.content || "").replace(/\s+/g, " ").trim();
  return text.length > 42 ? `${text.slice(0, 42)}…` : text || translateUi("(空消息)", "(Empty message)");
}

export function SessionShareDialog({
  sessionId,
  sessionTitle,
  open,
  onOpenChange,
}: {
  sessionId: string;
  sessionTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  useUiLocale();
  const [scope, setScope] = useState<"full" | "range" | "answers">("full");
  const [label, setLabel] = useState("");
  const [maxViews, setMaxViews] = useState("");
  const [fromId, setFromId] = useState("");
  const [toId, setToId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [shares, setShares] = useState<SessionShareDetailView[]>([]);
  const [created, setCreated] = useState<SessionShareTokenCreated | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const reloadShares = useCallback(() => {
    listSessionShares(sessionId)
      // Revoked snapshots remain in the database for audit/history, but a
      // cancelled share should disappear from the active management surface.
      .then((items) => setShares(items.filter((item) => item.status === "active")))
      .catch(() => setShares([]));
  }, [sessionId]);

  useEffect(() => {
    if (!open) return;
    setCreated(null);
    setCopied(false);
    reloadShares();
  }, [open, reloadShares]);

  useEffect(() => {
    if (!open || scope !== "range") return;
    listSessionMessages(sessionId, { compact: false })
      .then(setMessages)
      .catch(() => setMessages([]));
  }, [open, scope, sessionId]);

  const handleCreate = async () => {
    setBusy(true);
    try {
      const payload: SessionShareCreate = { scope };
      if (scope === "range") {
        if (!fromId || !toId) {
          toast.error(translateUi("请选择区间的起点和终点消息", "Select the first and last messages in the range"));
          return;
        }
        payload.from_message_id = fromId;
        payload.to_message_id = toId;
      }
      if (scope === "answers") payload.answers_only = true;
      if (label.trim()) payload.label = label.trim();
      const parsed = Number(maxViews);
      if (Number.isFinite(parsed) && parsed > 0) payload.max_views = parsed;
      const token = await createSessionShare(sessionId, payload);
      setCreated(token);
      toast.success(translateUi("分享已创建", "Share created"));
      reloadShares();
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("创建分享失败", "Failed to create share"));
    } finally {
      setBusy(false);
    }
  };

  const stopSharing = useStopSharing();
  const handleRevokeShare = async (shareId: string) => {
    try {
      await revokeSessionShare(shareId);
      toast.success(translateUi("分享已撤销", "Share revoked"));
      reloadShares();
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("撤销分享失败", "Failed to revoke share"));
    }
  };

  const handleRevokeToken = async (shareId: string, tokenId: string) => {
    try {
      await revokeSessionShareToken(shareId, tokenId);
      toast.success(translateUi("链接已撤销", "Link revoked"));
      reloadShares();
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("撤销链接失败", "Failed to revoke link"));
    }
  };

  const copyLink = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}${sessionShareUrl(created.token)}`,
      );
      setCopied(true);
      toast.success(translateUi("分享链接已复制", "Share link copied"));
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error(translateUi("无法复制链接", "Unable to copy link"));
    }
  };

  const shareLink = created
    ? `${window.location.origin}${sessionShareUrl(created.token)}`
    : "";

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{translateUi("分享对话 ·", "Share conversation · ")} {sessionTitle || translateUi("未命名会话", "Untitled chat")}</DialogTitle>
          <DialogDescription>
            {translateUi("分享会生成一个不可变的只读快照，不包含记忆、文件或其他会话内容。", "Sharing creates an immutable read-only snapshot. Memory, files and other conversations are excluded.")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div>
            <Label className="mb-2 block text-xs font-semibold">{translateUi("分享范围", "Share scope")}</Label>
            <div className="grid gap-2">
              {SCOPE_OPTIONS.map((option) => (
                <button
                  className={
                    "flex items-start gap-3 rounded-lg border p-3 text-left transition-colors " +
                    (scope === option.value
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-muted/40")
                  }
                  key={option.value}
                  onClick={() => setScope(option.value)}
                  type="button"
                >
                  <span className="flex-1">
                    <span className="block text-sm font-medium">{option.label}</span>
                    <span className="block text-xs text-muted-foreground">
                      {option.hint}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>

          {scope === "range" ? (
            <div className="grid gap-3">
              <div>
                <Label htmlFor="share-from">{translateUi("起点消息", "First message")}</Label>
                <Select value={fromId || "__none__"} onValueChange={(v) => setFromId(v === "__none__" ? "" : v)}>
                  <SelectTrigger id="share-from" className="mt-1 h-9 w-full">
                    <SelectValue placeholder={translateUi("选择起点", "Select start")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">{translateUi("选择起点", "Select start")}</SelectItem>
                    {messages.map((message, index) => (
                      <SelectItem key={message.id} value={message.id}>
                        #{index + 1} · {message.role === "user" ? "我" : "AI"} ·{" "}
                        {messageSummary(message)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="share-to">{translateUi("终点消息", "Last message")}</Label>
                <Select value={toId || "__none__"} onValueChange={(v) => setToId(v === "__none__" ? "" : v)}>
                  <SelectTrigger id="share-to" className="mt-1 h-9 w-full">
                    <SelectValue placeholder={translateUi("选择终点", "Select end")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">{translateUi("选择终点", "Select end")}</SelectItem>
                    {messages.map((message, index) => (
                      <SelectItem key={message.id} value={message.id}>
                        #{index + 1} · {message.role === "user" ? "我" : "AI"} ·{" "}
                        {messageSummary(message)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="share-label">{translateUi("备注（可选）", "Note (optional)")}</Label>
              <Input
                className="mt-1"
                id="share-label"
                maxLength={120}
                onChange={(event) => setLabel(event.target.value)}
                placeholder={translateUi("例如：给朋友看的重点", "For example: highlights for a friend")}
                value={label}
              />
            </div>
            <div>
              <Label htmlFor="share-max-views">{translateUi("查看次数上限（可选）", "View limit (optional)")}</Label>
              <Input
                className="mt-1"
                id="share-max-views"
                inputMode="numeric"
                onChange={(event) => setMaxViews(event.target.value)}
                placeholder="不限"
                value={maxViews}
              />
            </div>
          </div>

          {created ? (
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-3">
              <p className="text-xs font-semibold text-primary">{translateUi("分享链接已生成", "Share link ready")}</p>
              <p className="mt-1 break-all font-mono text-xs">{shareLink}</p>
              <Button className="mt-2" onClick={() => void copyLink()} size="sm" variant="outline">
                {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                {copied ? translateUi("已复制", "Copied") : translateUi("复制链接", "Copy link")}
              </Button>
            </div>
          ) : null}

          {shares.length ? (
            <div className="space-y-2">
              <p className="text-xs font-semibold">{translateUi("已有的分享", "Existing shares")}</p>
              {shares.map((share) => (
                <div className="rounded-lg border p-3" key={share.id}>
                  <div className="flex items-center gap-2">
                    <Badge variant="outline">
                      {share.scope === "range"
                        ? "区间"
                        : share.scope === "answers"
                          ? "仅回答"
                          : "整段"}
                    </Badge>
                    <span className="flex-1 text-xs text-muted-foreground">
                      {share.message_count} {translateUi("条消息 ·", " messages · ")} {formatDate(share.created_at)}
                    </span>
                    {share.status === "revoked" ? (
                      <Badge variant="secondary">已撤销</Badge>
                    ) : (
                      <Button
                        onClick={() => stopSharing.request(formatDate(share.created_at), () => void handleRevokeShare(share.id), true)}
                        size="xs"
                        variant="ghost"
                      >
                        <Trash2 className="size-3.5" />
                        停止分享全部链接
                      </Button>
                    )}
                  </div>
                  {share.tokens.length ? (
                    <div className="mt-2 space-y-1">
                      {share.tokens.map((token) => (
                        <div
                          className="flex items-center gap-2 text-xs"
                          key={token.id}
                        >
                          <Link2 className="size-3 text-muted-foreground" />
                          <span className="font-mono text-muted-foreground">
                            {token.token_prefix}…
                          </span>
                          <span className="flex-1 text-muted-foreground">
                            {token.label || "无备注"} · {token.view_count}
                            {token.max_views ? `/${token.max_views}` : ""} 次查看
                          </span>
                          {token.revoked_at ? (
                            <Badge variant="secondary">已撤销</Badge>
                          ) : (
                            <Button
                              onClick={() =>
                                stopSharing.request(token.label || token.token_prefix + "…", () => void handleRevokeToken(share.id, token.id))
                              }
                              size="xs"
                              variant="ghost"
                            >
                              停止分享此链接
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button disabled={busy} onClick={() => void handleCreate()} type="button">
            {busy ? translateUi("创建中…", "Creating…") : translateUi("创建分享", "Create share")}
          </Button>
        </DialogFooter>
        {stopSharing.dialog}
      </DialogContent>
    </Dialog>
  );
}
