import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, Check, ChevronRight, PackagePlus, Search, Sparkles, Minus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { toast } from '@/lib/notifications';
import { adaptivePollInterval } from '@/lib/network-quality';
import { analyzeStickerPack, configureStickerPipeline, getStickerMarket, getStickerPipeline, installMarketPack, removeMarketPack, marketStickerBlob, type StickerMarketPack } from '@/api/stickers';
import { useAuth } from '@/features/auth/auth-context-value';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { saveStickerArchive } from '@/lib/sticker-download';

function MarketImage({ pack, index, alt }: { pack: string; index: number; alt: string }) {
  useUiLocale();
  const auth = useAuth();
  const [url, setUrl] = useState('');
  const image = useQuery({ queryKey: ['stickers', auth.workspaceId, auth.userId, 'market-image', pack, index], queryFn: () => marketStickerBlob(pack, index), staleTime: 3600_000, retry: false });
  useEffect(() => {
    if (!image.data) return;
    const next = URL.createObjectURL(image.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [image.data]);
  return url ? <img alt={alt} className="size-14 object-contain sm:size-16" decoding="async" loading="lazy" src={url} /> : <span aria-label={alt} className="flex size-14 items-center justify-center rounded-xl bg-muted text-[10px] text-muted-foreground sm:size-16">{image.error ? translateUi("预览不可用", "Preview unavailable") : translateUi("加载中", "Loading")}</span>;
}

export function StickerMarketPanel({ onOpenLibrary }: { onOpenLibrary: (id: string) => void }) {
  useUiLocale();
  const auth = useAuth();
  const client = useQueryClient();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState(translateUi("全部", "All"));
  const [source, setSource] = useState('all');
  const [detail, setDetail] = useState<StickerMarketPack | null>(null);
  const market = useQuery({ queryKey: ['stickers', auth.workspaceId, auth.userId, 'market', query], queryFn: () => getStickerMarket(query), refetchInterval: () => adaptivePollInterval(8000) });
  const install = useMutation({ mutationFn: installMarketPack, onSuccess: async data => { await client.invalidateQueries({ queryKey: ['stickers', auth.workspaceId] }); toast.success(data.imported ? `已添加 ${data.imported} 张表情，语义卡与关键词已就绪` : '已添加到表情库'); }, onError: (error: Error) => toast.error(error.message) });
  const remove = useMutation({ mutationFn: removeMarketPack, onSuccess: async () => { await client.invalidateQueries({ queryKey: ['stickers', auth.workspaceId] }); toast.success('已从你的表情库移除，可随时重新添加'); }, onError: (error: Error) => toast.error(error.message) });
  const download = useMutation({ mutationFn: (pack: StickerMarketPack) => saveStickerArchive(pack.id, pack.name, true), onSuccess: () => toast.success('表情包已交给浏览器保存，含完整语义清单与许可证'), onError: (error: Error) => toast.error(error.message) });
  const packs = market.data?.packs.filter(pack => (category === '全部' || pack.category === category) && (source === 'all' || pack.source_id === source)) ?? [];
  const categories = [translateUi("全部", "All"), '日常', '陪伴', '趣味'];
  const actions = (pack: StickerMarketPack) => <div className="flex flex-wrap gap-2"><Button disabled={install.isPending || remove.isPending} onClick={() => pack.installed_pack_id && pack.enabled ? onOpenLibrary(pack.installed_pack_id) : install.mutate(pack.id)} size="sm" variant={pack.installed_pack_id && pack.enabled ? 'secondary' : 'default'}>{pack.installed_pack_id && pack.enabled ? <Check className="mr-1.5 size-3.5" /> : <PackagePlus className="mr-1.5 size-3.5" />}{pack.installed_pack_id && pack.enabled ? '已添加 · 查看' : install.isPending && install.variables === pack.id ? '正在添加…' : '添加到表情库'}</Button>{pack.installed_pack_id ? <Button aria-label={`移除 ${pack.name}`} disabled={install.isPending || remove.isPending} onClick={() => remove.mutate(pack.id)} size="sm" variant="outline"><Minus className="mr-1.5 size-3.5" />{remove.isPending && remove.variables === pack.id ? '正在移除…' : translateUi("移除", "Remove")}</Button> : null}<Button aria-label={`下载 ${pack.name}`} disabled={download.isPending} onClick={() => download.mutate(pack)} size="sm" variant="outline"><ArrowDownToLine className="mr-1.5 size-3.5" />下载 ZIP</Button></div>;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center gap-2.5">
      <div className="relative min-w-52 flex-1"><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input aria-label="搜索表情市场" className="h-9 pl-9" maxLength={200} onChange={event => setQuery(event.target.value)} placeholder="搜索表情包、情绪或关键词" value={query} /></div>
      <label className="flex items-center gap-2 text-xs text-muted-foreground">素材来源<select aria-label="素材来源" className="h-9 rounded-lg border border-input bg-background px-3 text-xs text-foreground" onChange={event => setSource(event.target.value)} value={source}><option value="all">全部开放许可来源</option><option value="fluent">Microsoft Fluent · MIT</option><option value="noto">Google Noto · Apache-2.0</option><option value="openmoji">OpenMoji · CC BY-SA 4.0</option></select></label>
    </div>
    <div aria-label="市场分类" className="flex flex-wrap gap-2">{categories.map(value => <Button aria-pressed={category === value} key={value} onClick={() => setCategory(value)} size="sm" variant={category === value ? 'secondary' : 'ghost'}>{value}</Button>)}</div>
    {market.isPending ? <p className="py-8 text-center text-sm text-muted-foreground">正在打开表情市场…</p> : market.error ? <p className="text-sm text-destructive" role="alert">{market.error.message}<Button onClick={() => void market.refetch()} size="sm" variant="ghost">{translateUi("重试", "Retry")}</Button></p> : null}
    <div className="grid gap-4 xl:grid-cols-2">{packs.map(pack => <article className="min-w-0 space-y-4 rounded-2xl border bg-card p-4" key={pack.id}><button aria-label={translateUi("预览 {v0}", "Preview {v0}", { v0: String(pack.name) })} className="flex w-full flex-col gap-4 text-left" onClick={() => setDetail(pack)} type="button"><div className="flex w-full flex-wrap justify-center gap-2 rounded-xl bg-muted/35 px-2 py-4">{pack.previews.slice(0, 4).map(preview => <MarketImage alt={preview.name} index={preview.index} key={preview.index} pack={pack.id} />)}</div><div className="w-full"><div className="flex items-center justify-between gap-2"><h4 className="text-sm font-semibold">{pack.name}</h4><ChevronRight className="size-4 shrink-0 text-muted-foreground" /></div><p className="mt-1 text-xs leading-5 text-muted-foreground">{pack.description}</p></div></button><p className="text-[10px] text-muted-foreground">{pack.author} · {pack.license_id} · {pack.count} 张 · {Math.ceil(pack.bytes / 1024)} KiB · v{pack.version}</p>{actions(pack)}</article>)}</div>
    {!market.isPending && !market.error && !packs.length ? <p className="py-8 text-center text-sm text-muted-foreground">没有找到匹配的表情包，试试其他关键词。</p> : null}
    <Dialog open={Boolean(detail)} onOpenChange={open => { if (!open) setDetail(null); }}><DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg"><DialogHeader><DialogTitle>{detail?.name}</DialogTitle><DialogDescription>{detail?.description}</DialogDescription></DialogHeader>{detail ? <><div className="grid grid-cols-3 gap-4 sm:grid-cols-4">{detail.previews.map(preview => <div className="flex flex-col items-center gap-1 text-center" key={preview.index} title={preview.description}><MarketImage alt={preview.name} index={preview.index} pack={detail.id} /><span className="text-[11px]">{preview.name}</span></div>)}</div><p className="text-xs leading-6 text-muted-foreground">{detail.license}</p><a className="text-xs text-primary underline" href={detail.source} rel="noreferrer" target="_blank">查看固定版本的官方来源与许可证</a><p className="text-[11px] leading-5 text-muted-foreground">{detail.attribution}。完整许可及逐张作者署名包含在 ZIP 的 LICENSE.txt / NOTICE.txt 中。</p>{detail.license_url ? <a className="text-xs text-primary underline" href={detail.license_url} rel="noreferrer" target="_blank">阅读素材许可证</a> : null}{actions(market.data?.packs.find(pack => pack.id === detail.id) ?? detail)}</> : null}</DialogContent></Dialog>
  </div>;
}

export function StickerPipelinePanel() {
  const auth = useAuth();
  const client = useQueryClient();
  const [consent, setConsent] = useState(false);
  const pipeline = useQuery({ queryKey: ['stickers', auth.workspaceId, auth.userId, 'pipeline'], queryFn: getStickerPipeline, refetchInterval: () => adaptivePollInterval(4000) });
  const completed = pipeline.data?.completed;
  const queued = pipeline.data?.queued;
  const failed = pipeline.data?.failed;
  useEffect(() => {
    if (completed === undefined) return;
    void client.invalidateQueries({ queryKey: ['stickers', auth.workspaceId, auth.userId, 'search'] });
  }, [client, auth.workspaceId, auth.userId, completed, queued, failed]);
  const configure = useMutation({ mutationFn: configureStickerPipeline, onSuccess: () => { setConsent(false); void client.invalidateQueries({ queryKey: ['stickers', auth.workspaceId] }); }, onError: (error: Error) => toast.error(error.message) });
  return <div className="space-y-3 rounded-xl border p-4"><div className="flex items-start justify-between gap-3"><div><p className="flex items-center gap-2 text-xs font-medium"><Sparkles className="size-4 text-primary" />AI 可读语义管线</p><p className="mt-2 text-xs leading-5 text-muted-foreground">市场表情自带语义卡。私有导入可用视觉模型识别配字、画面、情绪与适用场景；人工描述不会被自动覆盖。</p></div><Switch aria-label="自动分析我的新导入表情" checked={pipeline.data?.auto_analyze ?? false} disabled={!pipeline.data || configure.isPending} onCheckedChange={checked => checked ? setConsent(true) : configure.mutate(false)} /></div><p aria-live="polite" className="text-[11px] text-muted-foreground">{pipeline.data?.available ? `视觉模型：${pipeline.data.model_id}` : '未配置视觉模型：保留清单 / 文件名关键词，可手动补充描述'}{pipeline.data ? ` · 等待 ${pipeline.data.queued} · 完成 ${pipeline.data.completed} · 失败 ${pipeline.data.failed}` : ''}</p>{pipeline.error ? <p className="text-xs text-destructive" role="alert">{pipeline.error.message}</p> : null}<Button asChild size="sm" variant="ghost"><Link to={`/w/${auth.workspaceId}/settings/models?tab=tasks`}>配置平台视觉模型</Link></Button><Dialog open={consent} onOpenChange={setConsent}><DialogContent><DialogHeader><DialogTitle>允许自动分析私有表情？</DialogTitle><DialogDescription>启用后，尚无描述及后续导入的表情将提取最多三张关键帧，发送给平台所配置的视觉 Provider，可能产生费用。请确认你有权处理这些图片。可随时关闭；关闭会取消自动排队任务，已发送的请求无法撤回。</DialogDescription></DialogHeader><Button disabled={configure.isPending} onClick={() => configure.mutate(true)}>同意并启用自动分析</Button></DialogContent></Dialog></div>;
}

export function AnalyzeStickerPackButton({ id, disabled = false }: { id: string; disabled?: boolean }) {
  useUiLocale();
  const auth = useAuth();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const pipeline = useQuery({ queryKey: ['stickers', auth.workspaceId, auth.userId, 'pipeline'], queryFn: getStickerPipeline });
  const progress = pipeline.data?.packs.find(pack => pack.pack_id === id);
  const analyze = useMutation({ mutationFn: () => analyzeStickerPack(id), onSuccess: data => { setOpen(false); toast.success(data.queued ? `已排队分析 ${data.queued} 张表情` : '无需新任务：已有描述或正在分析'); void client.invalidateQueries({ queryKey: ['stickers', auth.workspaceId] }); }, onError: (error: Error) => toast.error(error.message) });
  return <><Button disabled={disabled || Boolean(progress?.queued)} onClick={() => setOpen(true)} size="sm" variant="ghost"><Sparkles className="mr-1.5 size-3.5" />{progress?.queued ? `分析中（${progress.queued}）` : progress?.failed ? `重试语义（${progress.failed}）` : '补全语义'}</Button><Dialog open={open} onOpenChange={setOpen}><DialogContent><DialogHeader><DialogTitle>用视觉模型补全描述</DialogTitle><DialogDescription>仅处理这套表情中缺少描述的图片。最多三张关键帧会发送给当前视觉 Provider，可能产生费用。人工描述不会被覆盖；失败后可在此重试。</DialogDescription></DialogHeader><Button disabled={analyze.isPending} onClick={() => analyze.mutate()}>{analyze.isPending ? translateUi("正在排队…", "Queued…") : translateUi("同意发送并分析", "Agree and analyze")}</Button></DialogContent></Dialog></>;
}
