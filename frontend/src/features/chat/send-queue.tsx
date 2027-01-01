import { Paperclip, Pencil, Send, Smile, X } from "lucide-react";
import { tx as translateUi } from "@/lib/i18n";
import type { PendingSendItem } from "./queued-turn-sync";

interface SendQueueProps {
  items: PendingSendItem[];
  editingId: string;
  saving: boolean;
  onEdit: (item: PendingSendItem) => void;
  onCancelEdit: () => void;
  onInterrupt: (item: PendingSendItem) => void;
  onRemove: (id: string) => void;
}

export function SendQueue({ items, editingId, saving, onEdit, onCancelEdit, onInterrupt, onRemove }: SendQueueProps) {
  const busy = Boolean(editingId) || saving;
  return (
    <div aria-label={translateUi("待发送队列", "Send queue")} className="chat-send-queue" role="region">
      {items.map(item => {
        const attachmentCount = item.files.length + item.pendingFiles.length;
        const editing = editingId === item.id;
        const editLabel = editing ? translateUi("取消编辑", "Cancel edit") : translateUi("重新编辑", "Edit again");
        return (
          <div className="chat-send-queue__item" key={item.id}>
            <span className="chat-send-queue__badge">{item.dispatching ? translateUi("发送中", "Sending") : item.saving ? translateUi("保存中", "Saving") : translateUi("待发送", "Queued")}</span>
            <span className="chat-send-queue__text" title={item.text}>
              {attachmentCount ? (
                <span className="chat-send-queue__files">
                  <Paperclip className="size-3" />
                  {attachmentCount}
                </span>
              ) : null}
              {item.stickers.length ? <span aria-label={translateUi("{v0} 张表情", "{v0} stickers", { v0: String(item.stickers.length) })} className="chat-send-queue__files"><Smile className="size-3" />{item.stickers.length}</span> : null}
              {item.text || (attachmentCount || item.longPaste !== null ? translateUi("附件消息", "Attachment message") : translateUi("表情消息", "Sticker message"))}
            </span>
            {!item.dispatching && !item.saving && <span className="chat-send-queue__actions">
              <button aria-label={editLabel} aria-pressed={editing} className="chat-send-queue__action"
                disabled={saving || (Boolean(editingId) && !editing)}
                onClick={() => editing ? onCancelEdit() : onEdit(item)} title={editLabel} type="button">
                <Pencil className="size-3.5" />
              </button>
              <button aria-label={translateUi("打断当前回复并发送", "Interrupt and send")}
                className="chat-send-queue__action chat-send-queue__action--send" disabled={busy}
                onClick={() => void onInterrupt(item)} title={translateUi("打断当前回复并立即发送", "Interrupt and send now")} type="button">
                <Send className="size-3.5" />
              </button>
              <button aria-label={translateUi("取消发送", "Cancel sending")} className="chat-send-queue__action"
                disabled={busy} onClick={() => onRemove(item.id)} title={translateUi("取消发送", "Cancel sending")} type="button">
                <X className="size-3.5" />
              </button>
            </span>}
          </div>
        );
      })}
    </div>
  );
}
