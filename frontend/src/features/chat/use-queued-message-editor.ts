import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, type RefObject, type SetStateAction } from "react";
import { type listQueuedTurns, updateQueuedTurn } from "@/api/queued-turns";
import { tx as translateUi } from "@/lib/i18n";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import { useComposerField } from "./composer-session-state";
import type { PendingSendItem } from "./queued-turn-sync";

interface QueueEditorOptions {
  workspaceId: string;
  sessionId: string;
  scope: string;
  viewingScope: RefObject<string>;
  textarea: RefObject<HTMLTextAreaElement | null>;
  items: PendingSendItem[];
  setItems: (update: SetStateAction<PendingSendItem[]>) => void;
}

/** Edits share the textarea, but never replace the independent unsent draft. */
export function useQueuedMessageEditor({
  workspaceId, sessionId, scope, viewingScope, textarea, items, setItems,
}: QueueEditorOptions) {
  const queryClient = useQueryClient();
  const [queueEdit, setQueueEdit] = useComposerField(scope, "queueEdit", { itemId: "", text: "" });
  const queueEditing = Boolean(queueEdit.itemId);
  const queueEditItem = items.find(item => item.id === queueEdit.itemId);
  const [queueEditSaving, setQueueEditSaving] = useState(false);
  const saving = useRef(false);
  const focus = useCallback(() => {
    window.requestAnimationFrame(() => textarea.current?.focus({ preventScroll: true }));
  }, [textarea]);

  const handleEditQueued = useCallback((item: PendingSendItem) => {
    if (item.workspaceId !== workspaceId || item.sessionId !== sessionId) return;
    if (item.dispatching || item.saving || queueEditing || saving.current) return;
    setQueueEdit({ itemId: item.id, text: item.text });
    focus();
  }, [workspaceId, sessionId, queueEditing, setQueueEdit, focus]);

  const cancelQueueEdit = useCallback(() => {
    if (saving.current) return;
    setQueueEdit({ itemId: "", text: "" });
    focus();
  }, [setQueueEdit, focus]);

  const saveQueueEdit = useCallback(async () => {
    if (!queueEditing || saving.current) return;
    const item = queueEditItem;
    if (!item || item.dispatching || item.saving) {
      toast.error(translateUi("这条消息已发送或移除，请先复制需要保留的编辑内容。", "This message was sent or removed. Copy any edits you want to keep."));
      return;
    }
    const queryKey = workspaceQueryKey(workspaceId, "queued-turns", sessionId);
    saving.current = true;
    setQueueEditSaving(true);
    try {
      if (item.serverTurnId && sessionId !== "new") {
        const saved = await updateQueuedTurn(sessionId, item.serverTurnId, { content: queueEdit.text });
        // Fence stale polling results before updating the local queue.
        await queryClient.cancelQueries({ queryKey });
        queryClient.setQueryData<Awaited<ReturnType<typeof listQueuedTurns>>>(queryKey, current => current && ({
          ...current,
          items: current.items.map(entry => entry.id === item.serverTurnId ? saved : entry),
        }));
      }
      setItems(current => current.map(entry => entry.id === item.id ? { ...entry, text: queueEdit.text } : entry));
      setQueueEdit({ itemId: "", text: "" });
      if (viewingScope.current === scope) focus();
    } catch {
      toast.error(translateUi("待发消息修改未保存，编辑内容已保留，请重试。", "Edit not saved. Your changes were kept; try again."));
    } finally {
      saving.current = false;
      setQueueEditSaving(false);
      if (item.serverTurnId) void queryClient.invalidateQueries({ queryKey });
    }
  }, [queueEditing, queueEditItem, queueEdit.text, sessionId, workspaceId, scope, viewingScope, queryClient, setItems, setQueueEdit, focus]);

  return { queueEdit, setQueueEdit, queueEditing, queueEditItem, queueEditSaving, handleEditQueued, cancelQueueEdit, saveQueueEdit };
}
