import { DesktopDownload } from '@/components/desktop-download'
import { UpdateBackupOption } from '@/components/update-backup-option'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, Check, ExternalLink, RefreshCw } from 'lucide-react'
import { toast } from '@/lib/notifications'
import { ApiError } from '@/api/client'
import { checkUpdates, getAppVersion, getUpdateStatus, isUpdateRunning, matchesRelease, releaseTarget, startUpdate, type ReleaseTarget } from '@/api/updates'
import { adaptivePollInterval } from '@/lib/network-quality'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from '@/components/ui/alert-dialog'
import './sidebar-version.css'

export function SidebarVersion({ isSystemAdmin, compact = false }: { isSystemAdmin: boolean; compact?: boolean }) {
  useUiLocale();
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [backup, setBackup] = useState(true)
  const [target, setTarget] = useState<ReleaseTarget | null>(null)
  const app = useQuery({ queryKey: ['application-version'], queryFn: getAppVersion, staleTime: 60_000, retry: false })
  const docker = app.data?.runtime_mode === 'docker'
  const desktop = app.data?.runtime_mode === 'desktop'
  const status = useQuery({
    queryKey: ['deployment-updates'], queryFn: getUpdateStatus,
    enabled: isSystemAdmin && (docker || desktop), staleTime: 30_000, retry: false,
    refetchInterval: query => query.state.error instanceof ApiError && query.state.error.status === 404
      ? false : query.state.data?.transfer?.state === 'downloading' ? 1000 : adaptivePollInterval(query.state.data?.jobs?.some(isUpdateRunning) ? 3000
        : desktop && query.state.data?.auto_check === false ? false
        : desktop || query.state.data?.check_only ? 20 * 60_000 : 30_000, { pauseWhenHidden: false }),
    refetchIntervalInBackground: true,
  })
  const data = isSystemAdmin && (docker || desktop) ? status.data : undefined
  const active = data?.jobs?.find(isUpdateRunning)
  const canCheck = Boolean(data?.enabled || data?.check_only)
  const candidate = docker ? releaseTarget(data) : undefined
  const available = Boolean(candidate || (canCheck && data?.has_update && data.latest))
  const version = (data?.current.version !== 'unknown' && data?.current.version) || app.data?.version || translateUi('版本信息', 'Version information')
  const release = data?.latest
  const mac = data?.package === 'dmg'
  const portable = data?.package === 'portable'
  const job = data?.jobs?.[0]
  const check = useMutation({
    mutationFn: checkUpdates,
    onSuccess: value => client.setQueryData(['deployment-updates'], value),
    onError: (error: Error) => toast.error(error.message),
  })
  const install = useMutation({
    mutationFn: startUpdate,
    onSuccess: () => { toast.success(translateUi("更新任务已提交，服务切换期间会自动重连", "Update requested. The app will reconnect after the service restarts")); setOpen(true) },
    onError: (error: Error) => toast.error(error.message),
    onSettled: () => { void client.invalidateQueries({ queryKey: ['deployment-updates'] }) },
  })
  const busy = Boolean(active) || install.isPending
  const blocked = busy || check.isPending || status.isError || !data?.enabled || Boolean(data.check_error || data.deployment_error)
  const staleTarget = !target || !matchesRelease(target, candidate)

  return <>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="sidebar-version" data-compact={compact || undefined} title={translateUi('版本与更新','Updates')} data-update={available || undefined} aria-label={`版本与更新：${version}${available ? translateUi("，有新版本可用", ", a new version is available") : ''}`}>
          {compact ? <ArrowDownToLine size={15} /> : <span className="sidebar-version__hint">{version}</span>}
          {active ? <RefreshCw className="animate-spin" size={12} /> : available && !compact ? translateUi('可更新','Update') : null}
          <span className="sidebar-version__dot" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={10} className="sidebar-version-panel" aria-label={translateUi("版本与更新", "Updates")}>
        <div className="sidebar-version-panel__header"><span>{translateUi("当前版本", "Current version")}</span>
          <div className="sidebar-version-panel__actions">
            {canCheck || (status.isError && isSystemAdmin && (desktop || docker)) ? <button type="button" aria-label={translateUi("检查更新", "Check for updates")} title={translateUi("检查更新", "Check for updates")} disabled={busy || check.isPending || status.isFetching} onClick={() => status.isError ? void status.refetch() : check.mutate()}>
              <RefreshCw className={check.isPending ? 'animate-spin' : undefined} size={15} />
            </button> : null}
            <a href="https://github.com/SunnyBoy-y/LearnGraph" target="_blank" rel="noopener noreferrer" aria-label={translateUi("访问 GitHub", "Visit GitHub")} title={translateUi("访问 GitHub", "Visit GitHub")}>
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-2.91-.88-2.91-3.09 0-.66.23-1.2.61-1.62-.06-.15-.27-.77.06-1.6 0 0 .61-.19 2.01.75a5.6 5.6 0 0 1 1.5-.2c.51 0 1.02.07 1.5.2 1.4-.95 2.01-.75 2.01-.75.33.83.12 1.45.06 1.6.38.42.61.96.61 1.62 0 2.22-1.14 2.89-2.92 3.09.29.25.55.74.55 1.5 0 1.07-.01 1.94-.01 2.21 0 .21.15.46.55.38A7.99 7.99 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
              </svg>
            </a>
          </div>
        </div>
        <div className="sidebar-version-panel__identity">
          <strong>{version}</strong>
          <span>{data?.latest ? `最新版本：${data.latest.version}` : desktop ? translateUi('桌面版','Desktop') : docker ? translateUi("Docker 部署", "Docker deployment") : app.data?.runtime_mode === 'source' ? translateUi("源码部署", "Source deployment") : translateUi("版本信息暂不可用", "Version information unavailable")}</span>
        </div>
        <div className="sidebar-version-panel__body">
          {isSystemAdmin && (desktop || docker) && (check.isPending || status.isPending) ? <p className="sidebar-version-panel__message" role="status">{translateUi('正在检查更新…','Checking for updates…')}</p> : null}
          {canCheck && <div className="sidebar-version-panel__meta">{desktop ? data?.channel === 'prerelease' ? translateUi('稳定版与预发布版','Stable and prereleases') : translateUi('稳定版','Stable') : 'Docker · GitHub Release'}{data?.checked_at && ` · ${new Date(data.checked_at).toLocaleString()}`}</div>}
          {docker && data?.image_pending && !candidate ? <p role="status" className="sidebar-version-panel__message">{translateUi('Docker 镜像尚未就绪，请稍后重新检查更新。', 'The Docker image is not ready yet. Check again later.')}</p>
            : available ? <div className="sidebar-version-panel__notice"><span className="sidebar-version-panel__notice-icon"><ArrowDownToLine size={18} /></span><div>{translateUi("有新版本可用！", "A new version is available!")}<small>{data?.latest?.version}</small></div></div>
            : canCheck && data && !status.isError && !data.check_error && !data.deployment_error && !check.isPending ? <p className="sidebar-version-panel__message"><Check size={16} />{desktop ? data.checked_at ? translateUi('当前通道未发现新的桌面版本','No newer desktop release found in this channel') : translateUi('尚未检查桌面更新','Desktop updates have not been checked') : data.latest ? translateUi("已是最新版本", "Up to date") : translateUi("尚未检查到正式版本", "No release found yet")}</p> : null}
          {candidate?.source_revision ? <p className="sidebar-version-panel__message">{translateUi('镜像尚未发布，可在本机从正式版源码构建。', 'The image is pending. You can build this release locally.')}</p>
            : available && docker && release?.image && <code className="sidebar-version-panel__meta">{release.image}</code>}
          {available && desktop && release?.download_url ? data?.native_download ? <DesktopDownload data={data} /> : <a className="sidebar-version-panel__install" href={release.download_url} target="_blank" rel="noreferrer noopener"><ArrowDownToLine size={16} />{mac ? translateUi('下载 macOS DMG','Download macOS DMG') : portable ? translateUi('下载便携版 ZIP','Download portable ZIP') : translateUi('下载 Windows 安装包','Download Windows installer')}</a> : candidate ? <button type="button" className="sidebar-version-panel__install" disabled={blocked} onClick={() => { setBackup(true); setTarget(candidate); setOpen(false) }}>
            <ArrowDownToLine size={16} />{busy ? translateUi("正在更新…", "Updating…") : candidate.source_revision ? translateUi('构建并更新', 'Build and update') : translateUi("立即更新", "Update now")}
          </button> : null}
          {active ? <p role="status" className="sidebar-version-panel__message">{active.message}</p> : null}
          {!active && job && docker && <p role="status" className="sidebar-version-panel__message">{translateUi('上次任务：', 'Last job: ')}{job.message}{job.error && job.error !== job.message ? ` · ${job.error}` : ''}</p>}
          {status.isError && isSystemAdmin && (docker || desktop) ? <p role="status" className="sidebar-version-panel__message">{translateUi("暂时无法获取更新状态，请稍后重试。", "Unable to check update status. Please try again later.")}</p> : null}
          {data?.check_error || data?.deployment_error ? <p role="alert" className="sidebar-version-panel__message">{data.check_error || data.deployment_error}</p> : null}
          {docker && isSystemAdmin && data && !data.enabled ? <p className="sidebar-version-panel__message">{data.message || translateUi("配置独立更新器后可在此升级。", "Configure a standalone updater to upgrade here.")}</p> : null}
          {data?.latest?.url ? <a className="sidebar-version-panel__changelog" href={data.latest.url} target="_blank" rel="noopener noreferrer">{translateUi("查看更新日志", "View changelog")}<ExternalLink size={12} /></a> : null}
        </div>
      </PopoverContent>
    </Popover>
    <AlertDialog open={Boolean(target)} onOpenChange={value => { if (!value) setTarget(null) }}>
      <AlertDialogContent>
        <AlertDialogTitle>{translateUi("更新至", "Update to")} {target?.version}？</AlertDialogTitle>
        {target?.source_revision && <p className="text-sm">{translateUi('Docker 将下载并构建此版本的源码，可能需要较多时间和磁盘空间。构建期间可继续使用。提交', 'Docker will download and build the release. This takes time and disk space. You can keep working during the build. Commit')} <code>{target.source_revision.slice(0, 12)}</code></p>}
        <AlertDialogDescription>{translateUi('更新期间服务会短暂中断，正在进行的对话和语音可能断开。健康检查失败时会尝试恢复原镜像。', 'The restart may interrupt chats and calls. If health checks fail, the updater will try to restore the previous image.')}</AlertDialogDescription>
        {data?.optional_backup ? <UpdateBackupOption checked={backup} onChange={setBackup} />
          : <p className="text-sm">{translateUi('切换前会自动备份主数据库。', 'The primary database will be backed up before switching.')}</p>}
        <AlertDialogFooter><AlertDialogCancel>{translateUi("取消", "Cancel")}</AlertDialogCancel><AlertDialogAction disabled={blocked || staleTarget} onClick={() => { if (target && !blocked && !staleTarget) install.mutate({ ...target, ...(data?.optional_backup && !backup ? { backup_before_update: false } : {}) }); setTarget(null) }}>{translateUi("确认更新", "Confirm update")}</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
