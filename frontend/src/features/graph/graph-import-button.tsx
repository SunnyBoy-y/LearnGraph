import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { Upload } from 'lucide-react';
import { importGraphArchive } from '@/api/graphs';
import { workspaceQueryKey } from '@/lib/query-keys';
import { toast } from '@/lib/notifications';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { readGraphArchive, type GraphArchive } from './graph-transfer';

export function GraphImportButton() {
  const { workspaceId = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [archive, setArchive] = useState<GraphArchive>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function read(file?: File) {
    if (!file) return;
    setBusy(true);
    try { setArchive(await readGraphArchive(file)); setError(undefined); }
    catch (error) { toast.error(error instanceof Error ? error : '无法读取图谱文件'); }
    finally { setBusy(false); }
  }
  async function confirm() {
    if (!archive || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const imported = await importGraphArchive(archive);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'graphs') }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'goals') }),
      ]);
      setArchive(undefined);
      toast.success(`已导入 ${imported.length} 本图谱，请审核后发布`);
      if (imported.length === 1) navigate(`/w/${workspaceId}/graphs/${encodeURIComponent(imported[0].id)}`);
      else navigate(`/w/${workspaceId}/graphs`);
    } catch (error) { setError(error instanceof Error ? error.message : '导入失败，请重试'); }
    finally { setBusy(false); }
  }
  return <>
    <input ref={input} className="sr-only" aria-label="选择图谱 JSON 文件" type="file" accept=".json,application/json" disabled={busy} onChange={event => { void read(event.target.files?.[0]); event.target.value = ''; }} />
    <Button data-graph-import size="sm" variant="outline" disabled={busy} onClick={() => input.current?.click()}><Upload className="size-4" />{busy ? '处理中…' : '导入图谱'}</Button>
    <Dialog open={Boolean(archive)} onOpenChange={open => { if (!open && !busy) setArchive(undefined); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>导入图谱</DialogTitle>
          <DialogDescription>将创建新的待审核图谱，保留节点、关系、权重和教学说明。学习记录、成绩、附件及封面不会导入。支持单本或批量 JSON，最大 20 MB。</DialogDescription>
        </DialogHeader>
        <ul className="space-y-2 text-sm">{archive?.graphs.map((graph, index) => <li key={index} className="rounded-lg border p-3"><p className="break-words font-medium">{graph.title}</p><p className="text-muted-foreground">{graph.nodes.length} 个节点 · {graph.edges.length} 条关系</p></li>)}</ul>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={() => setArchive(undefined)}>取消</Button>
          <Button disabled={busy} onClick={() => void confirm()}>{busy ? '导入中…' : `确认导入 ${archive?.graphs.length ?? 0} 本图谱`}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
