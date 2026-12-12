import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowRight, Check, LoaderCircle, Sparkles } from "lucide-react";
import { applyLibraryOrganization, previewLibraryOrganization, type LibraryFolder, type OrganizationEntry } from "@/api/file-library";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/lib/notifications";
import type { FileRecord } from "@/types/files";

export function LibraryAiDialog({ files, folders, renameOnly = false, onClose, onChanged }: { files: FileRecord[]; folders: LibraryFolder[]; renameOnly?: boolean; onClose: () => void; onChanged: () => Promise<void> }) {
  useUiLocale();
  const folderListId = useId();
  const [rename, setRename] = useState(true);
  const [categorize, setCategorize] = useState(!renameOnly);
  const [instruction, setInstruction] = useState("");
  const [items, setItems] = useState<OrganizationEntry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const preview = useMutation({
    mutationFn: () => previewLibraryOrganization({ file_ids: files.map(file => file.id), rename, categorize, instruction }),
    onSuccess: result => { setItems(result.items); setSelected(new Set(result.items.map(item => item.file_id))); },
  });
  const apply = useMutation({ mutationFn: () => applyLibraryOrganization(items.filter(item => selected.has(item.file_id))), onSuccess: async result => { await onChanged(); toast.success(`已整理 ${result.length} 个文件`); onClose(); } });
  const busy = preview.isPending || apply.isPending;
  const invalidate = () => { setItems([]); setSelected(new Set()); preview.reset(); apply.reset(); };
  const update = (id: string, patch: Partial<OrganizationEntry>) => { setItems(current => current.map(item => item.file_id === id ? { ...item, ...patch } : item)); apply.reset(); };
  const invalid = items.some(item => selected.has(item.file_id) && !item.name.trim());
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="library-ai-dialog rounded-lg sm:max-w-3xl" showCloseButton={!busy}>
      <DialogHeader><DialogTitle className="flex items-center gap-2"><Sparkles className="size-5" />{renameOnly ? "AI 重命名" : "AI 整理"}</DialogTitle><DialogDescription>{translateUi("已选", "Selected ")} {files.length} 个文件。确认前不会修改文件。</DialogDescription></DialogHeader>
      <div className="library-ai-dialog__body">
        <div className="flex flex-wrap gap-x-5 gap-y-3">
          <label className="flex items-center gap-2 text-sm"><Switch aria-label="自动重命名" checked={rename} disabled={busy} onCheckedChange={value => { setRename(value); invalidate(); }} />自动重命名</label>
          <label className="flex items-center gap-2 text-sm"><Switch aria-label="自动归类目录" checked={categorize} disabled={busy} onCheckedChange={value => { setCategorize(value); invalidate(); }} />自动归类目录</label>
        </div>
        <Input aria-label="整理要求" maxLength={1000} disabled={busy} placeholder="整理要求（可选）" value={instruction} onChange={event => { setInstruction(event.target.value); invalidate(); }} />
        {files.length > 50 && <p role="alert" className="text-sm text-destructive">每次最多整理 50 个文件，请缩小筛选范围或选择部分文件。</p>}
        {preview.isPending && <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />正在生成整理方案…</p>}
        {(preview.error || apply.error) && <p role="alert" className="break-words text-sm text-destructive">{(preview.error || apply.error)?.message}</p>}
        {!!items.length && <div className="library-ai-plan" aria-label="整理方案">
          <label className="flex items-center gap-2 pb-1 text-sm"><Checkbox aria-label="全选整理方案" checked={selected.size === items.length ? true : selected.size ? "indeterminate" : false} disabled={busy} onCheckedChange={value => setSelected(new Set(value === true ? items.map(item => item.file_id) : []))} />{translateUi("已选", "Selected ")} {selected.size}/{items.length} {translateUi("项", " items")}</label>
          {items.map(item => <div className="library-ai-plan__row" key={item.file_id}>
            <Checkbox className="mt-1" aria-label={`整理 ${item.original_name}`} checked={selected.has(item.file_id)} disabled={busy} onCheckedChange={value => setSelected(current => { const next = new Set(current); if (value === true) next.add(item.file_id); else next.delete(item.file_id); return next; })} />
            <div className="min-w-0 space-y-2">
              <p className="break-words text-sm" title={item.original_name}>{item.original_name}</p>
              <p className="break-words text-xs text-muted-foreground">{item.original_folder_path || "未归类"}<span className="mx-2">·</span>{item.basis === "content" ? "依据已解析正文" : "仅依据文件名，未读取正文"}</p>
              <div className="library-ai-plan__fields"><ArrowRight aria-hidden="true" className="size-4 text-muted-foreground" /><Input aria-label={`新名称 ${item.original_name}`} maxLength={255} disabled={busy || !selected.has(item.file_id)} value={item.name} onChange={event => update(item.file_id, { name: event.target.value })} /><Input aria-label={`新目录 ${item.original_name}`} list={folderListId} maxLength={500} placeholder="未归类" disabled={busy || !selected.has(item.file_id)} value={item.folder_path} onChange={event => update(item.file_id, { folder_path: event.target.value })} /></div>
              <p className="break-words text-xs text-muted-foreground">{item.reason}</p>
            </div>
          </div>)}
        </div>}
        <datalist id={folderListId}>{folders.map(folder => <option key={folder.id} value={folder.path} />)}</datalist>
      </div>
      <DialogFooter className="m-0 rounded-b-lg bg-transparent px-0 pt-3 pb-0">
        <Button variant="outline" disabled={busy} onClick={onClose}>{translateUi("取消", "Cancel")}</Button>
        <Button variant={items.length ? "outline" : "default"} disabled={busy || !files.length || files.length > 50 || (!rename && !categorize)} onClick={() => { setItems([]); apply.reset(); preview.mutate(); }}>{preview.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <Sparkles className="size-4" />}{items.length ? translateUi("重新生成", "Regenerate") : "生成整理方案"}</Button>
        {!!items.length && <Button disabled={busy || !selected.size || invalid} onClick={() => apply.mutate()}>{apply.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <Check className="size-4" />}{translateUi("应用", "Apply")} {selected.size} 项更改</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
