import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { BrushCleaning, ChevronDown, ChevronRight, Check, Database, FileCode2, Folder, FolderOpen, LoaderCircle, RotateCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import { cleanLibrary, scanLibrary, type CleanupFile } from '@/api/file-library';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import './library-storage.css';
import type { FileRecord } from '@/types/files';

type Directory = NonNullable<FileRecord['directories']>[number];

export function LibraryDirectories({ files, directories, current, navigate, search, view }: {
  files: FileRecord[]; current: string; navigate: (id: string) => void;
  directories?: Array<Directory & { count: number }>;
  search: string; view: 'list' | 'grid';
}) {
  const [expanded, setExpanded] = useState(false);
  const atRoot = !current || current === 'default';
  const locations = new Map<string, Directory & { count: number }>();
  for (const file of files) {
    for (const dir of file.directories ?? []) {
      const count = (locations.get(dir.id)?.count ?? 0) + 1;
      locations.set(dir.id, { ...dir, count });
    }
  }
  if (directories) {
    locations.clear();
    for (const directory of directories) locations.set(directory.id, directory);
  }
  if (!locations.size && !current) return null;
  const active = locations.get(current);
  const all = [...locations.values()];
  const chatCount = all.filter(dir => dir.kind === 'session').length;
  const query = search.trim().toLocaleLowerCase();
  const inDefault = active?.kind === 'session' || current === 'default';
  const folders = all.filter(dir => query ? (!inDefault || dir.kind === 'session') && dir.title.toLocaleLowerCase().includes(query)
    : (dir.kind === 'session') === inDefault);
  if (!query && !inDefault && chatCount) {
    folders.unshift({ id: 'default', kind: 'session', title: 'default', count: chatCount });
  }
  function open(id: string) {
    setExpanded(false);
    navigate(id);
  }
  if (query && !folders.length && !current) return null;
  const grid = view === 'grid';
  const limit = grid ? 5 : 3;
  return <section className="library-inline-folders" aria-label="文件夹" data-view={view}>
    <div className="library-folder-path">
      <FolderOpen size={16} />
      <button type="button" onClick={() => open('')} disabled={!current && !inDefault}>全部目录</button>
      {inDefault && <><ChevronRight size={14} /><button type="button" disabled={current === 'default'} onClick={() => open('default')}>default</button></>}
      {!atRoot && <><ChevronRight size={14} /><span className="truncate">{active?.title ?? '目录已失效'}</span></>}
      {atRoot && folders.length > limit && <button type="button" className="ml-auto" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? '收起' : `展开全部 ${folders.length} 个`}<ChevronDown size={14} className={expanded ? 'rotate-180' : ''} />
      </button>}
    </div>
    {atRoot && <div className={grid ? "file-library-grid grid gap-2.5" : "library-folder-items"}>
      {folders.slice(0, expanded ? undefined : limit).map(dir => {
        const name = (query && dir.kind === 'session' ? 'default / ' : '') + dir.title;
        const count = `${dir.count} ${dir.id === 'default' ? '个会话' : '个文件'}`;
        return grid ? <button type="button" key={dir.id} title={name} onClick={() => open(dir.id)}
          className="file-library-card group relative flex min-w-0 flex-col rounded-lg border bg-card p-2 text-left transition-colors hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring">
          <span aria-hidden="true" className="file-library-thumbnail block w-full">
            <span className="file-library-tone file-library-tone--amber grid h-20 w-full place-items-center overflow-hidden rounded-md"><Folder className="size-12" strokeWidth={1.25} /></span>
          </span>
          <span className="file-library-name file-library-card-name line-clamp-2 min-h-9 min-w-0 px-1 pt-1.5 text-sm leading-5 font-medium group-hover:underline">{name}</span>
          <span className="file-library-card-meta truncate px-1 text-xs text-muted-foreground">{count}</span>
        </button> : <button type="button" key={dir.id} onClick={() => open(dir.id)}>
          <Folder className="library-folder-icon" strokeWidth={1.5} />
          <span className="min-w-0"><span className="block truncate">{name}</span><small>{count}</small></span>
          <ChevronRight className="ml-auto shrink-0 text-muted-foreground" size={14} />
        </button>;
      })}
    </div>}
  </section>;
}

function total(items: CleanupFile[]) {
  return items.reduce((sum, item) => sum + item.size_bytes, 0);
}

const groups = [ ['work', 'AI 临时文件'], ['orphan', '无引用缓存'] ] as const;

export function LibraryCleanup({ workspaceId, bytes }: { workspaceId: string; bytes: (n: number) => string }) {
  const [open, setOpen] = useState(false);
  const [excluded, setExcluded] = useState(new Set<string>());
  const [confirming, setConfirming] = useState(false);
  const scan = useQuery({ queryKey: ['cleanup', workspaceId], queryFn: scanLibrary, enabled: open,
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, gcTime: 0 });
  const clean = useMutation({ mutationFn: cleanLibrary, onSettled: () => setConfirming(false) });
  const files = scan.data ?? [];
  const selected = files.filter(item => !excluded.has(item.id)).slice(0, 2000);
  const ids = new Set(selected.map(item => item.id));
  function toggle(items: CleanupFile[], checked: boolean) {
    const next = new Set(excluded);
    for (const item of items) {
      if (checked) next.delete(item.id);
      else next.add(item.id);
    }
    setExcluded(next);
    setConfirming(false);
  }
  function reset() {
    clean.reset(); setExcluded(new Set()); setConfirming(false);
  }
  const error = scan.error ?? clean.error;
  const scanning = scan.isFetching || clean.isPending;
  const done = Boolean(clean.data);
  const amount = clean.data?.released_bytes ?? total(selected);
  const [size, unit] = bytes(amount).split(' ');
  const percentage = total(files) ? Math.round(total(selected) / total(files) * 100) : 0;
  const status = scan.isFetching ? '正在扫描' : clean.isPending ? '正在清理' : error ? '请重新扫描'
    : done ? '清理完成' : !files.length ? '暂无可清理文件' : confirming ? '确认清理范围' : '扫描完成';
  return <>
    <button type="button" className="file-library-origin__tab library-clean-trigger" onClick={() => { reset(); setOpen(true); }}>
      <BrushCleaning className="size-4" />垃圾清理
    </button>
    <Dialog open={open} onOpenChange={value => { if (!clean.isPending) setOpen(value); }}>
      <DialogContent className="library-cleaner sm:max-w-[530px]">
        <DialogHeader className="px-5 pt-5">
          <DialogTitle className="flex items-center gap-2 text-base"><BrushCleaning size={19} />垃圾清理</DialogTitle>
          <DialogDescription className="sr-only">扫描并清理超过 7 天的 AI 临时文件和无引用缓存</DialogDescription>
        </DialogHeader>
        <div className="cleaner-overview" role="status" data-busy={scanning} data-alert={Boolean(error || confirming)}>
          <div className="cleaner-gauge" style={{ background: `conic-gradient(var(--clean-accent) ${scanning ? 28 : done || !files.length ? 100 : percentage}%, var(--clean-track) 0)` }}>
            <div>{scanning ? <LoaderCircle size={34} className="animate-spin" /> : error || confirming ? <TriangleAlert size={32} /> : done || !files.length ? <Check size={38} /> : <BrushCleaning size={36} />}</div>
          </div>
          <div className="min-w-0">
            <div className="cleaner-status">{status}</div>
            {scanning ? <p>{clean.isPending ? '正在复核引用并释放空间…' : '正在检查资料库中的文件引用…'}</p>
              : error ? <p>{error.message}</p>
              : <><div className="cleaner-amount">{size} <span>{unit}</span></div>
                <p>{done ? `已释放空间 · ${clean.data?.count} 项` : `预计释放 · 已选 ${selected.length} / ${files.length} 项`}</p></>}
          </div>
        </div>
        {!scan.isFetching && !error && !done && files.length > 0 && <fieldset className="cleaner-categories" disabled={clean.isPending || confirming}>
          {groups.map(([kind, label]) => {
            const items = files.filter(item => item.kind === kind);
            if (!items.length) return null;
            const count = items.filter(item => ids.has(item.id)).length;
            const Icon = kind === 'work' ? FileCode2 : Database;
            return <div key={kind} className="cleaner-group">
              <input type="checkbox" aria-label={label} checked={count === items.length}
                ref={node => { if (node) node.indeterminate = count > 0 && count < items.length; }} onChange={event => toggle(items, event.target.checked)} />
              <details><summary>
                <span className="cleaner-badge" data-kind={kind}><Icon size={19} /></span>
                <span className="min-w-0 flex-1">{label}<small>已选 {count} / {items.length} 项</small></span>
                <span className="tabular-nums">{bytes(total(items))}</span><ChevronDown size={15} />
              </summary>
              <div className="cleaner-items">{items.map(item => <label key={item.id}>
                <input type="checkbox" checked={ids.has(item.id)} onChange={event => toggle([item], event.target.checked)} />
                <span className="min-w-0 flex-1 break-all">{item.name}{item.session && <small className="truncate">{item.session}</small>}</span>
                <span className="shrink-0 tabular-nums">{bytes(item.size_bytes)}</span>
              </label>)}</div></details>
            </div>;
          })}
        </fieldset>}
        {clean.data?.pending ? <p className="px-5 text-sm">{clean.data.pending} 个文件待回收</p> : null}
        {confirming ? <p className="px-5 text-sm text-destructive">将永久删除所选的 {selected.length} 个文件，清理后无法恢复。</p>
          : <p className="cleaner-note"><ShieldCheck size={16} />只清理超过 7 天的文件，保留上传资料、发布产物和回退记录。{files.length > 2000 && '每次最多清理 2,000 项。'}</p>}
        <DialogFooter className="cleaner-actions">
          <Button variant="outline" disabled={scanning} onClick={() => {
            if (confirming) setConfirming(false);
            else { reset(); void scan.refetch(); }
          }}>{confirming ? '返回' : <><RotateCw className="size-4" />重新扫描</>}</Button>
          {!error && !scan.isFetching && !done && files.length > 0 ? <Button variant={confirming ? 'destructive' : 'default'} disabled={!selected.length || clean.isPending}
            onClick={() => confirming ? clean.mutate([...ids]) : setConfirming(true)}>{clean.isPending ? '清理中…' : confirming ? '确认清理' : `清理所选 · ${bytes(amount)}`}</Button>
            : <Button onClick={() => setOpen(false)}>关闭</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
