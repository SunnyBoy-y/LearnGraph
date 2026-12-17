import { DesktopDownload } from '@/components/desktop-download'
import { UpdateBackupOption } from '@/components/update-backup-option'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, ExternalLink, RefreshCw } from 'lucide-react'
import { ApiError } from '@/api/client'
import { checkUpdates, getAppVersion, getUpdateStatus, isUpdateRunning, matchesRelease, releaseTarget, startUpdate, type ReleaseTarget } from '@/api/updates'
import { adaptivePollInterval } from '@/lib/network-quality'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from '@/components/ui/alert-dialog'
import './sidebar-version.css'

function isAhead(current: string, published: string) {
  const parts = (value: string) => /^v?(\d+(?:\.\d+)*)(?:[-+].*)?$/i.exec(value)?.[1].split('.').map(Number)
  const local = parts(current)
  const remote = parts(published)
  if (!local || !remote) return false
  for (let index = 0; index < Math.max(local.length, remote.length); index++) {
    const difference = (local[index] ?? 0) - (remote[index] ?? 0)
    if (difference) return difference > 0
  }
  return false
}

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
  const version = (data?.current.version !== 'unknown' && data?.current.version) || app.data?.version || translateUi('版本信息', 'Version information')
  const release = data?.latest
  const ahead = Boolean(release && isAhead(version, release.version))
  const candidate = docker && !ahead ? releaseTarget(data) : undefined
  const available = !ahead && Boolean(candidate || (canCheck && data?.has_update && data.latest))
  const mac = data?.package === 'dmg'
  const portable = data?.package === 'portable'
  const job = data?.jobs?.[0]
  const check = useMutation({
    mutationFn: checkUpdates,
    onSuccess: value => client.setQueryData(['deployment-updates'], value),
  })
  const install = useMutation({
    mutationFn: startUpdate,
    onSuccess: job => {
      client.setQueryData(['deployment-updates'], { ...data, jobs: [job, ...(data?.jobs ?? [])] })
      setOpen(true)
    },
    onSettled: () => { void client.invalidateQueries({ queryKey: ['deployment-updates'] }) },
  })
  const busy = Boolean(active) || install.isPending
  const blocked = busy || check.isPending || status.isError || !data?.enabled || Boolean(data.check_error || data.deployment_error)
  const staleTarget = !target || !matchesRelease(target, candidate)

  const checking = check.isPending || (isSystemAdmin && (docker || desktop) && status.isPending)
  const manual = docker && data && !ahead && (!canCheck || data.deployment_error || (!data.enabled && available))
  const checkFailed = status.isError || check.isError || data?.check_error
  const failed = candidate && (install.variables && 'version' in install.variables && install.variables.version === candidate.version && install.isError ||
    job?.kind === 'update' && job.target_version === candidate.version && ['failed', 'rolled_back', 'rollback_failed'].includes(job.status))
  const details = [status.error?.message, check.error?.message, data?.check_error, data?.deployment_error,
    install.error?.message, manual && data.message].filter(Boolean)
  const history = docker ? data?.jobs?.filter(item => !isUpdateRunning(item)) : undefined
  const showCheck = canCheck || (status.isError && isSystemAdmin && (desktop || docker))
  const runCheck = () => status.isError ? void status.refetch() : check.mutate()

  function updateContent() {
    if (busy) return <>
      <p role="status">{translateUi('正在更新，请稍候', 'Updating, please wait')}</p>
      <progress className="w-full h-1.5" aria-label={translateUi('更新进度', 'Update progress')} />
    </>
    if (checking) return <p role="status">{translateUi('正在检查更新…', 'Checking for updates…')}</p>
    if (manual) return <>
      <p>{translateUi('请在服务器上手动更新', 'Update manually on the server')}</p>
      <a className="sidebar-version-panel__install" href="https://github.com/SunnyBoy-y/LearnGraph/blob/main/docs/deployment-and-updates.md" target="_blank" rel="noopener noreferrer">
        {translateUi('查看更新方法', 'View instructions')} <ExternalLink size={14} />
      </a>
    </>
    if (checkFailed) return <p role="alert">{translateUi('检查更新失败，请重试', 'Update check failed. Please retry.')}</p>
    if (available && release) return <>
      <p role="status">{failed ? translateUi('更新失败，请重试', 'Update failed. Please retry.') : translateUi('发现新版本', 'New version available') + ' ' + release.version}</p>
      {desktop && data && release.download_url ? data.native_download ? <DesktopDownload data={data} /> : <a className="sidebar-version-panel__install" href={release.download_url} target="_blank" rel="noreferrer noopener"><ArrowDownToLine size={16} />{mac ? translateUi('下载 macOS DMG','Download macOS DMG') : portable ? translateUi('下载便携版 ZIP','Download portable ZIP') : translateUi('下载 Windows 安装包','Download Windows installer')}</a> : candidate ? (
        <button type="button" className="sidebar-version-panel__install" disabled={blocked} onClick={() => {
          setBackup(true)
          setTarget(candidate)
          setOpen(false)
        }}>
          <ArrowDownToLine size={16} />{failed ? translateUi('重试', 'Retry') : translateUi('立即更新', 'Update now')}
        </button>
      ) : null}
    </>
    if (ahead) return <p role="status">{translateUi('暂无可用更新', 'No update available')}</p>
    if (!canCheck) return null
    if (!release && !data?.checked_at) return <p>{translateUi('尚未检查更新', 'Updates have not been checked')}</p>
    return <p role="status">{!release || data?.image_pending
      ? translateUi('暂无可用更新', 'No update available')
      : translateUi('已是最新版本', 'Up to date')}</p>
  }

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
        <div className="sidebar-version-panel__header">
          <span>{translateUi('当前版本', 'Current version')} {version}</span>
          {showCheck && <button className="inline-flex items-center gap-1" type="button" disabled={busy || checking || status.isFetching} onClick={runCheck}>
            <RefreshCw className={checking ? 'animate-spin' : undefined} size={14} />
            {checkFailed ? translateUi('重试', 'Retry') : translateUi('检查更新', 'Check for updates')}
          </button>}
        </div>
        <div className="sidebar-version-panel__body text-center text-sm">
          {updateContent()}
          {Boolean(details.length || history?.length || active?.message) && (
            <details key={active?.id ?? version} className="text-left text-xs text-muted-foreground [overflow-wrap:anywhere]">
              <summary className="cursor-pointer text-center">{translateUi('查看详情', 'View details')}</summary>
              {details.map((message, index) => <p className="mt-2" key={index}>{message}</p>)}
              {active && <p className="mt-2">{active.message}</p>}
              {history?.map(item => <p key={item.id} className="mt-2">
                {translateUi('历史记录', 'History')} · {item.target_version} · {item.message}
                {item.error && item.error !== item.message ? ' · ' + item.error : ''}
              </p>)}
            </details>
          )}
          {release?.url && !ahead && !busy && <a className="sidebar-version-panel__changelog" href={release.url} target="_blank" rel="noopener noreferrer">{translateUi('查看更新日志', 'View changelog')}<ExternalLink size={12} /></a>}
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
