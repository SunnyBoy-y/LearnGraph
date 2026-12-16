import { DesktopDownload } from '@/components/desktop-download'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, ExternalLink, RefreshCw } from 'lucide-react'
import { checkUpdates, getUpdateStatus, setDesktopUpdatePolicy } from '@/api/updates'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { LoadingState, PageFrame, PageIntro } from '@/components/shared/page-elements'
import { tx, useI18n } from '@/lib/i18n'
import { toast } from '@/lib/notifications'
import { SettingsSection, SettingRow } from './settings-primitives'

export function DesktopUpdatesPage() {
  useI18n()
  const client = useQueryClient()
  const key = ['deployment-updates']
  const status = useQuery({queryKey:key, queryFn:getUpdateStatus,
    refetchInterval:query => query.state.data?.transfer?.state === 'downloading' ? 1000 : query.state.data?.auto_check ? 20 * 60_000 : false})
  const check = useMutation({mutationFn:checkUpdates,
    onSuccess:data => client.setQueryData(key,data), onError:(e:Error) => toast.error(e.message)})
  const policy = useMutation({
    mutationFn:({channel,auto_check}:{channel:'stable'|'prerelease';auto_check:boolean}) => setDesktopUpdatePolicy(channel,auto_check),
    onSuccess:data => { client.setQueryData(key,data); if (data.auto_check) void client.invalidateQueries({queryKey:key}) }, onError:(e:Error) => toast.error(e.message),
  })
  if(status.isPending) return <LoadingState />
  const data=status.data
  const busy=policy.isPending || check.isPending || status.isFetching || ['downloading','ready','installing'].includes(data?.transfer?.state ?? '')
  const mac=data?.package==='dmg'
  const portable=data?.package==='portable'
  return <PageFrame>
    <PageIntro title={tx('桌面版本与更新','Desktop updates')} />
    {status.isError ? <div role="alert" className="flex items-center gap-3">
      <span>{tx('无法读取桌面更新状态','Unable to read desktop update status')}</span>
      <Button size="sm" variant="outline" onClick={() => void status.refetch()}><RefreshCw className="size-4" />{tx('重试','Retry')}</Button>
    </div> : <>
      <SettingsSection title={mac ? tx('macOS 应用','macOS app') : tx('Windows 应用','Windows app')}>
        <SettingRow title={tx('发布源','Release source')}><span className="break-all text-sm">{data?.repository}</span></SettingRow>
        <SettingRow title={tx('当前版本','Current version')}><span>{data?.current.version}</span>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => check.mutate()}>
            <RefreshCw className={check.isPending?'size-4 animate-spin':'size-4'} />{tx('检查更新','Check for updates')}
          </Button>
        </SettingRow>
        <SettingRow title={tx('更新通道','Update channel')}>
          <select aria-label={tx('更新通道','Update channel')} className="h-9 max-w-full rounded-md border bg-background px-3 text-sm"
            value={data?.channel??'stable'} disabled={busy} onChange={e => policy.mutate({channel:e.target.value as 'stable'|'prerelease',auto_check:Boolean(data?.auto_check)})}>
            <option value="stable">{tx('稳定版','Stable')}</option><option value="prerelease">{tx('预发布版与稳定版','Prerelease and stable')}</option>
          </select>
        </SettingRow>
        <SettingRow title={tx('自动检查更新','Check automatically')} description={tx('每 20 分钟检查；不会自动安装或重启应用。','Check every 20 minutes. Never install or restart automatically.')}>
          <Switch aria-label={tx('自动检查更新','Check automatically')} checked={Boolean(data?.auto_check)} disabled={busy}
            onCheckedChange={auto_check => policy.mutate({channel:data?.channel??'stable',auto_check})} />
        </SettingRow>
        <p className="p-3 text-xs text-muted-foreground">{tx('最近检查','Last checked')}: {data?.checked_at?new Date(data.checked_at).toLocaleString():tx('尚未检查','Not checked')}</p>
      </SettingsSection>
      {data?.check_error ? <p role="alert" className="text-sm text-destructive">{data.check_error}</p> : null}
      <SettingsSection title={mac ? 'macOS DMG' : portable ? tx('Windows 便携版','Windows portable') : tx('Windows 安装包','Windows installer')}>
        {data?.has_update && data.latest?.download_url ? <div className="space-y-3 p-3">
          <strong>{data.latest.version}</strong>
          <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{data.latest.notes}</p>
          {data.native_download && <DesktopDownload data={data} />}
          <Button asChild variant={data.native_download ? "outline" : "default"} size="sm"><a href={data.latest.download_url} target="_blank" rel="noreferrer noopener"><Download className="size-4" />{mac ? tx('下载 macOS DMG','Download macOS DMG') : portable ? tx('下载便携版 ZIP','Download portable ZIP') : tx('下载 Windows 安装包','Download Windows installer')}</a></Button>
          <a className="inline-flex items-center gap-1 px-3 text-sm underline" href={data.latest.url} target="_blank" rel="noreferrer noopener"><ExternalLink className="size-3.5" />{tx('发布说明','Release notes')}</a>
        </div> : <p className="p-3 text-sm text-muted-foreground">{mac ? tx('当前通道暂未发现适用于本机的 macOS 更新。','No matching macOS update found.') : tx('当前通道尚未发现匹配的 Windows 更新。','No newer Windows installer found in this channel.')}</p>}
        <p className="p-3 text-xs text-muted-foreground">{data?.native_download ? mac ? tx('校验后打开镜像，退出应用并运行安装工具。','Open the verified disk image, quit the app and run the installer.') : tx('优先下载变更文件，校验通过后可重启更新。工作区数据保存在原位置。','Download changes when available and restart after verification. Workspace data stays in place.') : mac ? tx('退出 LearnGraph，打开 DMG，将新版应用拖入“应用程序”并替换旧版。','Quit LearnGraph, open the DMG and replace the app in Applications.') : portable ? tx('退出程序，备份 LearnGraphData，解压新版后迁移数据目录。','Exit, back up LearnGraphData and migrate that folder to the extracted release.') : tx('下载后由你确认安装；更新程序文件时保留本机工作区数据。','You confirm installation after downloading. Application updates preserve local workspace data.')}</p>
      </SettingsSection>
    </>}
  </PageFrame>
}
