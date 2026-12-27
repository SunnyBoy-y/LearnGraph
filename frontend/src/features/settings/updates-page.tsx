import { UpdateBackupOption } from '@/components/update-backup-option'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, History, RefreshCw } from 'lucide-react'
import { toast } from '@/lib/notifications'
import { adaptivePollInterval } from '@/lib/network-quality'
import { getCurrentUser } from '@/api/control'
import { checkUpdates, getAppVersion, getUpdateStatus, isUpdateRunning, matchesRelease, releaseTarget, setUpdatePolicy, startUpdate, type ReleaseTarget, type UpdateJob } from '@/api/updates'
import { ApiError } from '@/api/client'
import { LoadingState, PageFrame, PageIntro } from '@/components/shared/page-elements'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from '@/components/ui/alert-dialog'
import { SettingRow, SettingsSection } from './settings-primitives'
import { useDesktopDeployment } from './runtime-administration'
import { DesktopUpdatesPage } from './desktop-updates-page'
import { isNativeDesktop } from '@/lib/deployment-profile'

const labels: Record<string, string> = {
  queued: '已排队', preparing: '准备中', pulling: '下载镜像', building: '构建镜像', backing_up: '备份数据',
  applying: '切换版本', rolling_back: '恢复原版本', get succeeded() { return translateUi("已完成", "Completed") }, failed: '未安装',
  rolled_back: '已自动回滚', rollback_failed: '需要人工处理',
}

function jobLabel(job: UpdateJob) {
  if (job.maintenance_cleanup_required) return '正在清理维护锁'
  if (job.status === 'rollback_failed' && isUpdateRunning(job)) return '回滚重试中'
  return labels[job.status] ?? job.status
}

function formatTime(value?: string | null) {
  return value ? new Date(value).toLocaleString() : '尚未检查'
}

export function UpdatesPage() {
  const deployment = useDesktopDeployment()
  if (deployment.isPending) return <LoadingState />
  if (deployment.isError) return <p role="alert">{translateUi('无法检查部署类型','Unable to check deployment type')}</p>
  return isNativeDesktop(deployment.data) ? <DesktopUpdatesPage /> : <ServerUpdatesPage />
}

function ServerUpdatesPage() {
  useUiLocale();
  const client = useQueryClient()
  const user = useQuery({ queryKey: ['auth-me'], queryFn: getCurrentUser })
  const admin = Boolean(user.data?.is_system_admin)
  const appVersion = useQuery({ queryKey: ['application-version'], queryFn: getAppVersion, retry: false })
  const status = useQuery({
    queryKey: ['deployment-updates'], queryFn: getUpdateStatus, enabled: admin,
    // Keep polling through the short connection gap, including when a mutation
    // response was lost or this page was reloaded during deployment.
    refetchInterval: query => query.state.error instanceof ApiError && query.state.error.status === 404
      ? false : adaptivePollInterval(query.state.data?.jobs?.some(isUpdateRunning) || query.state.error ? 3000 : 30000, { pauseWhenHidden: false }),
    refetchIntervalInBackground: true,
    retry: false,
  })
  const [backup, setBackup] = useState(false)
  const [confirmation, setConfirmation] = useState<ReleaseTarget | { rollback_id: string; version: string } | null>(null)
  const [enableAuto, setEnableAuto] = useState(false)
  const reportError = (error: Error) => toast.error(error)
  const check = useMutation({
    mutationFn: checkUpdates,
    onSuccess: data => client.setQueryData(['deployment-updates'], data), onError: reportError,
  })
  const install = useMutation({
    mutationFn: startUpdate,
    onSuccess: () => { toast.success('任务已提交，服务切换期间会自动重连'); void client.invalidateQueries({ queryKey: ['deployment-updates'] }) },
    onError: error => { reportError(error); void client.invalidateQueries({ queryKey: ['deployment-updates'] }) },
  })
  const policy = useMutation({
    mutationFn: setUpdatePolicy,
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['deployment-updates'] }) }, onError: reportError,
  })
  const data = status.data
  const candidate = releaseTarget(data)
  const displayedVersion = data?.current.version ?? appVersion.data?.version ?? (appVersion.isPending ? '读取中' : '无法读取版本')
  const missingEndpoint = status.error instanceof ApiError && status.error.status === 404
  const active = data?.jobs?.find(isUpdateRunning)
  const busy = Boolean(active) || install.isPending
  const rollbackJobs = data?.jobs?.filter(job => job.status === 'succeeded' && job.previous_version && job.previous_version !== data.current.version) ?? []

  if (user.isPending) return <LoadingState />
  return <PageFrame>
    <PageIntro title={translateUi("版本与更新", "Updates")} description="检测 GitHub 正式版本，管理应用升级与历史版本回退。" />
    {!admin ? <p className="text-sm text-muted-foreground">仅系统管理员可管理应用版本。</p> : <>
      <SettingsSection title="当前部署" description="更新由独立更新服务执行。单实例切换时会短暂断开，页面自动重连。">
        <SettingRow title={translateUi("当前版本", "Current version")} description={data?.repository}>
          <Badge variant="outline">{displayedVersion}</Badge>
          <Button variant="outline" size="sm" disabled={!(data?.enabled || data?.check_only) || check.isPending || busy} onClick={() => check.mutate()}>
            <RefreshCw className="size-3.5" />{check.isPending ? '检查中' : translateUi("检查更新", "Check for updates")}
          </Button>
        </SettingRow>
        <SettingRow
          title={translateUi("Docker 更新服务", "Docker update service")}
          description={translateUi("默认开启。开启后可在应用内检测版本、拉取镜像、切换版本与回退；关闭后仅保留手动版本检查。", "Enabled by default. Allows checking versions, pulling images, updating, and rolling back in-app; when disabled, only manual version checks remain.")}
        >
          <Switch
            aria-label={translateUi("Docker 更新服务", "Docker update service")}
            checked={Boolean(data?.service_enabled ?? data?.enabled)}
            disabled={policy.isPending || status.isPending || status.isError || busy || (data?.service_enabled === undefined && !data?.enabled)}
            onCheckedChange={value => policy.mutate({ service_enabled: value })}
          />
        </SettingRow>
        <p className="p-3 text-xs text-muted-foreground">最近检查：{formatTime(data?.checked_at)}</p>
        {!data?.enabled && data ? <p role="status" className="p-3 text-sm">{data.message}</p> : null}
        {data?.check_only && data.latest && <p className="p-3 text-sm break-all">{data.has_update ? '发现新版本' : '最新正式版'}：<a href={data.latest.url} target="_blank" rel="noreferrer" className="underline">{data.latest.version}</a> · {data.latest.image}</p>}
        {status.isError ? <p role="status" className="p-3 text-sm text-muted-foreground">{missingEndpoint ? '当前后端尚未部署版本管理接口，请更新应用容器。' : `暂时无法连接更新器，正在重连。${status.error.message}`}</p> : null}
        {data?.check_error || data?.deployment_error ? <p role="alert" className="p-3 text-sm text-destructive">{data.check_error ?? data.deployment_error}</p> : null}
      </SettingsSection>

      {data?.enabled ? <>
        <SettingsSection title="新版本" description="安装前会验证镜像和数据库兼容性。支持 SQLite 和 PostgreSQL，更新时保留当前数据库。">
          <SettingRow title={data.latest?.version ?? '尚无正式版本'} description={candidate?.source_revision ? '镜像尚未发布，可在本机从正式版源码构建。' : data.image_pending ? 'Docker 镜像尚未就绪，请稍后重新检查更新。' : data.has_update ? '发现可升级版本' : '未发现更高版本'}>
            <Button disabled={!candidate || busy || status.isError || check.isPending || Boolean(data.deployment_error) || Boolean(data.check_error)} size="sm" onClick={() => { setBackup(false); if (candidate) setConfirmation(candidate) }}>
              <ArrowDownToLine className="size-3.5" />{candidate?.source_revision ? translateUi('构建并更新', 'Build and update') : translateUi("立即更新", "Update now")}
            </Button>
          </SettingRow>
          {data.latest ? <details className="p-3 text-sm"><summary className="cursor-pointer">更新日志</summary>
            <p className="mt-3 whitespace-pre-wrap break-words text-muted-foreground">{data.latest.notes || '该版本未提供更新日志。'}</p>
            <a className="mt-3 inline-block underline" href={data.latest.url} target="_blank" rel="noreferrer noopener">在 GitHub 查看</a>
          </details> : null}
          <SettingRow title="自动安装正式版本" description="更新器定期检测；开启后可在无人值守时安装，切换失败的版本不会反复自动安装。">
            <Switch aria-label="自动安装正式版本" checked={Boolean(data.auto_install)} disabled={policy.isPending} onCheckedChange={value => value ? setEnableAuto(true) : policy.mutate(false)} />
          </SettingRow>
        </SettingsSection>

        {active ? <SettingsSection title="更新进度"><div role="status" aria-live="polite" className="space-y-2 p-3">
          <Badge>{jobLabel(active)}</Badge><p className="text-sm">{active.message}</p>
        </div></SettingsSection> : null}

        <SettingsSection title="部署历史" description="回退使用已保留的本地镜像。数据库保持当前数据，不自动恢复旧快照。">
          {!data.jobs?.length ? <p className="p-3 text-sm text-muted-foreground">尚无部署记录</p> : data.jobs.map((job: UpdateJob) => <div key={job.id} className="space-y-2 border-b p-3 last:border-0">
            <div className="flex flex-wrap items-center justify-between gap-2"><span className="text-sm font-medium">{job.kind === 'rollback' ? '回退至' : '升级至'} {job.target_version}</span>
              <Badge variant={job.status === 'rollback_failed' || job.status === 'failed' ? 'destructive' : 'outline'}>{jobLabel(job)}</Badge></div>
            <p className="text-xs text-muted-foreground">{formatTime(job.created_at)} · {job.message}</p>
            {job.error ? <p className="text-xs text-destructive">{job.error}</p> : null}
            {rollbackJobs.some(item => item.id === job.id) ? <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmation({ rollback_id: job.id, version: job.previous_version! })}>
              <History className="size-3.5" />回退到 {job.previous_version}
            </Button> : null}
          </div>)}
        </SettingsSection>
      </> : null}
    </>}

    <AlertDialog open={Boolean(confirmation)} onOpenChange={open => { if (!open) setConfirmation(null) }}>
      <AlertDialogContent><AlertDialogTitle>切换到 {confirmation?.version}？</AlertDialogTitle>
        {confirmation && 'source_revision' in confirmation && confirmation.source_revision && <p className="text-sm">Docker 将下载并构建此版本的源码，可能需要较多时间和磁盘空间。构建期间可继续使用。提交 <code>{confirmation.source_revision.slice(0, 12)}</code></p>}
        <AlertDialogDescription>{translateUi('更新期间服务会短暂中断，正在进行的对话和语音可能断开。健康检查失败时会尝试恢复原镜像。', 'The restart may interrupt chats and calls. If health checks fail, the updater will try to restore the previous image.')}</AlertDialogDescription>
        {data?.optional_backup && confirmation && !('rollback_id' in confirmation) ? <UpdateBackupOption checked={backup} onChange={setBackup} />
          : <p className="text-sm">{translateUi('保留当前数据库，健康检查失败时尝试恢复原程序版本。', 'Keeps the current database and attempts to restore the previous application if health checks fail.')}</p>}
        <AlertDialogFooter><AlertDialogCancel>{translateUi("取消", "Cancel")}</AlertDialogCancel><AlertDialogAction disabled={busy || check.isPending || status.isError || !data?.enabled || Boolean(data.deployment_error) || Boolean(confirmation && !('rollback_id' in confirmation) && (data.check_error || !matchesRelease(confirmation, candidate)))} onClick={() => {
          if (confirmation) install.mutate('rollback_id' in confirmation ? { rollback_id: confirmation.rollback_id } : { ...confirmation, ...(data?.optional_backup ? { backup_before_update: backup } : {}) })
          setConfirmation(null)
        }}>确认切换</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <AlertDialog open={enableAuto} onOpenChange={setEnableAuto}>
      <AlertDialogContent><AlertDialogTitle>启用自动安装？</AlertDialogTitle>
        <AlertDialogDescription>发现正式新版本后将自动更新，默认不复制主数据库，可能中断正在进行的对话。失败版本需管理员检查后手动重试。</AlertDialogDescription>
        <AlertDialogFooter><AlertDialogCancel>{translateUi("取消", "Cancel")}</AlertDialogCancel><AlertDialogAction onClick={() => { policy.mutate(true); setEnableAuto(false) }}>启用自动安装</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </PageFrame>
}
