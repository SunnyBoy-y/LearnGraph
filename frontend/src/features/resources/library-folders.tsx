import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState, type DragEvent, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Folder, FolderInput, FolderPlus, LoaderCircle, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { createLibraryFolder, deleteLibraryFolder, moveLibraryFiles, renameLibraryFolder, type LibraryFolder } from "@/api/file-library";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { toast } from "@/lib/notifications";
import type { FileRecord } from "@/types/files";

export const LIBRARY_FILE_DRAG_TYPE = "application/x-learngraph-library-files";
const parentPath = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

export function libraryChildFolders(folders: LibraryFolder[], current: string): LibraryFolder[] {
  const active = folders.find(folder => folder.id === current);
  if (current && !active) return [];
  return folders.filter(folder => parentPath(folder.path) === (active?.path ?? ""));
}

type FolderRenderer = (folder: LibraryFolder, view: "list" | "grid", multiSelect?: boolean) => ReactNode;

type FolderProps = {
  folders: LibraryFolder[];
  files: FileRecord[];
  current: string;
  onNavigate: (id: string) => void;
  onChanged: () => Promise<void>;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  children?: (renderFolder: FolderRenderer) => ReactNode;
};

export function LibraryFolders({ folders, files, current, onNavigate, onChanged, loading, error, onRetry, children }: FolderProps) {
  useUiLocale();
  const active = folders.find(folder => folder.id === current);
  const path = active?.path ?? "";
  const [edit, setEdit] = useState<{ id?: string; path: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const confirmation = useActionConfirmation();
  const save = useMutation({
    mutationFn: (value: NonNullable<typeof edit>) => value.id ? renameLibraryFolder(value.id, value.path.trim()) : createLibraryFolder(value.path.trim()),
    onSuccess: async (folder, value) => { setEdit(null); await onChanged(); if (!value.id || value.id === current) onNavigate(folder.id); },
  });
  const remove = useMutation({
    mutationFn: deleteLibraryFolder,
    onSuccess: async () => { await onChanged(); onNavigate(""); toast.success("目录已移除，文件保留在未归类中"); },
    onError: error => toast.error(error.message),
  });
  const move = useMutation({
    mutationFn: ({ ids, folderId }: { ids: string[]; folderId: string | null }) => moveLibraryFiles(ids, folderId),
    onSuccess: async () => { await onChanged(); toast.success("文件已移动"); },
    onError: error => toast.error(error.message),
  });
  const dropProps = (id: string) => ({
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!event.dataTransfer.types.includes(LIBRARY_FILE_DRAG_TYPE) || move.isPending) return;
      event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move"; setDropTarget(id);
    },
    onDragLeave: () => setDropTarget(null),
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!event.dataTransfer.types.includes(LIBRARY_FILE_DRAG_TYPE)) return;
      event.preventDefault(); event.stopPropagation(); setDropTarget(null);
      if (move.isPending) return;
      try {
        const ids: unknown = JSON.parse(event.dataTransfer.getData(LIBRARY_FILE_DRAG_TYPE));
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(item => typeof item === "string")) throw new Error("invalid selection");
        move.mutate({ ids, folderId: id === "unfiled" ? null : id });
      } catch { toast.error("无法移动所选文件，每次最多 100 个"); }
    },
  });
  const create = () => { save.reset(); setEdit({ path: path ? `${path}/` : "" }); };
  const editFolder = (folder: LibraryFolder) => { save.reset(); setEdit({ id: folder.id, path: folder.path }); };
  const removeFolder = (folder: LibraryFolder) => confirmation.confirm({
    title: "移除这个目录及其子目录？", description: "所有文件将保留在未归类中，不会删除文件内容。",
    label: "移除目录", run: () => remove.mutate(folder.id),
  });
  const folderActions = (folder: LibraryFolder, label: string) => <DropdownMenu>
    <DropdownMenuTrigger asChild><Button aria-label={label} title={label} size="icon-sm" variant="ghost"><MoreHorizontal className="size-4" /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem onSelect={() => editFolder(folder)}><Pencil />重命名或移动目录</DropdownMenuItem>
      <DropdownMenuItem disabled={remove.isPending} onSelect={() => removeFolder(folder)}><Trash2 />移除目录</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
  const renderFolder: FolderRenderer = (folder, view, multiSelect = false) => {
    const name = folder.path.split("/").at(-1) ?? folder.path;
    const count = files.filter(file => file.folder_id === folder.id).length + folders.filter(item => parentPath(item.path) === folder.path).length;
    const enter = () => onNavigate(folder.id);
    const icon = <span aria-hidden="true" className="file-library-tone file-library-tone--amber grid size-8 shrink-0 place-items-center rounded-md"><Folder className="size-4" /></span>;
    if (view === "grid") return <article {...dropProps(folder.id)} data-folder-id={folder.id} data-drop={dropTarget === folder.id} key={`folder:${folder.id}`} className="file-library-card file-library-folder-card group relative flex min-w-0 flex-col rounded-lg border bg-card p-2 transition-colors hover:border-foreground/25">
      <button type="button" aria-label={`进入目录 ${folder.path}`} className="file-library-thumbnail block w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={enter}>
        <span className="file-library-tone file-library-tone--amber grid h-20 w-full place-items-center overflow-hidden rounded-md"><Folder aria-hidden="true" className="size-12" strokeWidth={1.25} /></span>
      </button>
      <button type="button" className="file-library-name file-library-card-name line-clamp-2 min-h-9 min-w-0 px-1 pt-1.5 text-left text-sm leading-5 font-medium hover:underline" title={folder.path} onClick={enter}>{name}</button>
      <p className="file-library-card-meta truncate px-1 text-xs text-muted-foreground">{translateUi("文件夹", "Folder")} · {count} {translateUi("项", "items")}</p>
      {!current && <p className="truncate px-1 text-xs text-muted-foreground">{parentPath(folder.path) || translateUi("资料库", "Library")}</p>}
      <div className="file-library-quick-actions">{folderActions(folder, `打开 ${folder.path} 的目录操作`)}</div>
    </article>;
    return <tr {...dropProps(folder.id)} data-folder-id={folder.id} data-drop={dropTarget === folder.id} key={`folder:${folder.id}`} className="file-library-row file-library-folder-row cursor-pointer transition-colors hover:bg-muted/40" onClick={enter}>
      {multiSelect && <td data-file-col="select" className="px-3 py-1" />}
      <td data-file-col="name" className={multiSelect ? "px-2 py-1" : "pl-4 pr-2 py-1"}>
        <button type="button" aria-label={`进入目录 ${folder.path}`} className="flex w-full min-w-0 items-center gap-2.5 rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={folder.path} onClick={event => { event.stopPropagation(); enter(); }}>
          {icon}<span className="min-w-0 flex-1"><span className="file-library-name block truncate text-sm leading-5">{name}</span><span className="file-library-row-submeta">{translateUi("文件夹", "Folder")} · {count} {translateUi("项", "items")}</span></span>
        </button>
      </td>
      <td data-file-col="type" className="truncate px-2 py-1 text-xs text-muted-foreground">{translateUi("文件夹", "Folder")}</td>
      <td data-file-col="size" className="whitespace-nowrap px-2 py-1 text-xs tabular-nums text-muted-foreground">{count} {translateUi("项", "items")}</td>
      <td data-file-col="status" className="px-2 py-1 text-xs text-muted-foreground">—</td>
      <td data-file-col="time" className="px-2 py-1 text-xs text-muted-foreground">—</td>
      <td data-file-col="actions" className="px-1 py-1 text-right" onClick={event => event.stopPropagation()}><div className="file-library-quick-actions">{folderActions(folder, `打开 ${folder.path} 的目录操作`)}</div></td>
    </tr>;
  };
  return <><section aria-label="虚拟目录" className="library-folders">
    <div className="library-folders__bar">
      {active && <Button type="button" aria-label="上级目录" title="上级目录" size="icon-sm" variant="ghost" onClick={() => onNavigate(folders.find(folder => folder.path === parentPath(path))?.id ?? "")}><ArrowLeft className="size-4" /></Button>}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button className="min-w-0 flex-1 justify-start" variant="ghost" size="sm" aria-label="选择虚拟目录"><Folder className="size-4 shrink-0" /><span className="truncate">{active?.path ?? (current === "unfiled" ? "未归类" : current ? "目录不存在" : "全部目录")}</span><ChevronRight className="ml-auto size-3.5 shrink-0" /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 max-w-[calc(100vw-2rem)] overflow-y-auto">
          <DropdownMenuItem onSelect={() => onNavigate("")}>全部目录</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onNavigate("unfiled")}>未归类</DropdownMenuItem>
          {folders.map(folder => <DropdownMenuItem key={folder.id} onSelect={() => onNavigate(folder.id)}><Folder className="size-4" /><span className="truncate">{folder.path}</span></DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button aria-label="新建目录" title="新建目录" size="icon-sm" variant="ghost" disabled={loading || !!error} onClick={create}><FolderPlus className="size-4" /></Button>
      {active && folderActions(active, "目录操作")}
    </div>
    {loading && <p role="status" className="px-2 text-xs text-muted-foreground">正在读取目录…</p>}
    {error && <p role="alert" className="px-2 text-xs text-destructive">{error.message}<Button size="xs" variant="link" onClick={onRetry}>{translateUi("重试", "Retry")}</Button></p>}
    {current && current !== "unfiled" && !active && !loading && !error && <p role="alert" className="px-2 text-xs text-destructive">此目录已被移除<Button size="xs" variant="link" onClick={() => onNavigate("")}>返回全部目录</Button></p>}
  </section>
    {children ? children(renderFolder) : <div className="file-library-grid grid gap-2.5">{libraryChildFolders(folders, current).map(folder => renderFolder(folder, "grid"))}</div>}
    <Dialog open={!!edit} onOpenChange={open => { if (!open && !save.isPending) setEdit(null); }}>
      <DialogContent className="rounded-lg" showCloseButton={!save.isPending}><DialogHeader><DialogTitle>{edit?.id ? "重命名或移动目录" : "新建目录"}</DialogTitle><DialogDescription>目录路径</DialogDescription></DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={event => { event.preventDefault(); if (edit) save.mutate(edit); }}>
          <Input autoFocus aria-label="目录路径" maxLength={500} placeholder="学习资料/机器学习" disabled={save.isPending} value={edit?.path ?? ""} onChange={event => setEdit(value => value ? { ...value, path: event.target.value } : value)} />
          {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
          <DialogFooter><Button variant="outline" type="button" disabled={save.isPending} onClick={() => setEdit(null)}>{translateUi("取消", "Cancel")}</Button><Button type="submit" disabled={save.isPending || !edit?.path.trim()}>{save.isPending && <LoaderCircle className="size-4 animate-spin" />}保存目录</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {confirmation.dialog}
  </>;
}

export function MoveLibraryFilesDialog({ files, folders, onClose, onChanged }: { files: FileRecord[]; folders: LibraryFolder[]; onClose: () => void; onChanged: () => Promise<void> }) {
  useUiLocale();
  const [folderId, setFolderId] = useState(files[0]?.folder_id ?? "");
  const move = useMutation({ mutationFn: () => moveLibraryFiles(files.map(file => file.id), folderId || null), onSuccess: async () => { await onChanged(); onClose(); toast.success("文件已移动"); } });
  return <Dialog open onOpenChange={open => { if (!open && !move.isPending) onClose(); }}><DialogContent className="rounded-lg" showCloseButton={!move.isPending}>
    <DialogHeader><DialogTitle>移动到目录</DialogTitle><DialogDescription>{translateUi("已选", "Selected ")} {files.length} {translateUi("个文件", " files")}</DialogDescription></DialogHeader>
    <label className="grid min-w-0 gap-2 text-sm">目标目录<select aria-label="目标目录" disabled={move.isPending} className="h-9 w-full min-w-0 rounded-md border bg-background px-2" value={folderId} onChange={event => setFolderId(event.target.value)}><option value="">未归类</option>{folders.map(folder => <option key={folder.id} value={folder.id}>{folder.path}</option>)}</select></label>
    {move.error && <p role="alert" className="text-sm text-destructive">{move.error.message}</p>}
    {files.length > 100 && <p role="alert" className="text-sm text-destructive">每次最多移动 100 个文件</p>}
    <DialogFooter><Button variant="outline" disabled={move.isPending} onClick={onClose}>{translateUi("取消", "Cancel")}</Button><Button disabled={move.isPending || files.length > 100} onClick={() => move.mutate()}>{move.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <FolderInput className="size-4" />}确认移动</Button></DialogFooter>
  </DialogContent></Dialog>;
}
