import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { checkUpdates, desktopAction, getAppVersion, getUpdateStatus, startUpdate, type UpdateStatus } from '@/api/updates'
import { SidebarVersion } from './sidebar-version'

vi.mock('@/api/updates', async original => ({
  ...await original<typeof import('@/api/updates')>(),
  getAppVersion: vi.fn(), getUpdateStatus: vi.fn(), checkUpdates: vi.fn(), startUpdate: vi.fn(), desktopAction: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
const status: UpdateStatus = {
  enabled: true, current: { version: 'v0.5' }, has_update: true, jobs: [],
  latest: { version: 'v0.6', notes: '', published_at: '', url: 'https://github.com/SunnyBoy-y/LearnGraph/releases/tag/v0.6' },
}
function mount(admin = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(<QueryClientProvider client={client}><SidebarVersion isSystemAdmin={admin} /></QueryClientProvider>)
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getAppVersion).mockResolvedValue({ version: 'v0.5', runtime_mode: 'docker' })
  vi.mocked(getUpdateStatus).mockResolvedValue(structuredClone(status))
  vi.mocked(checkUpdates).mockResolvedValue(status)
  vi.mocked(startUpdate).mockResolvedValue({ id: 'job', status: 'queued', kind: 'update', message: '排队中', created_at: '', target_version: 'v0.6' })
})
it('shows the update dot and installs the selected release after confirmation', async () => {
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /有新版本可用/ }))
  expect(screen.getByRole('link', { name: '查看更新日志' })).toHaveAttribute('href', status.latest!.url)
  fireEvent.click(screen.getByRole('button', { name: '立即更新' }))
  expect(startUpdate).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '确认更新' }))
  await waitFor(() => expect(startUpdate).toHaveBeenCalledWith({ version: 'v0.6' }, expect.anything()))
})
it.each(['source', undefined] as const)('hides upgrades for %s runtime even for admins', async runtime_mode => {
  vi.mocked(getAppVersion).mockResolvedValue({ version: 'v0.5', runtime_mode })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: '版本与更新：v0.5' }))
  expect(getUpdateStatus).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: '立即更新' })).toBeNull()
})
it('does not request privileged update data for ordinary users', async () => {
  mount(false)
  fireEvent.click(await screen.findByRole('button', { name: '版本与更新：v0.5' }))
  expect(getUpdateStatus).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: '立即更新' })).toBeNull()
})
it('hides the update button when up to date and supports manual checking', async () => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, has_update: false })
  mount()
  await waitFor(() => expect(getUpdateStatus).toHaveBeenCalled())
  fireEvent.click(await screen.findByRole('button', { name: '版本与更新：v0.5' }))
  expect(await screen.findByText('已是最新版本')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '立即更新' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
  expect(await screen.findByRole('button', { name: '立即更新' })).toBeInTheDocument()
})
it('keeps the app version available when the updater is offline', async () => {
  vi.mocked(getUpdateStatus).mockRejectedValue(new Error('offline'))
  mount()
  fireEvent.click(await screen.findByRole('button', { name: '版本与更新：v0.5' }))
  expect(await screen.findByText('检查更新失败，请重试')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '立即更新' })).toBeNull()
})
it.each(['setup','portable','dmg'] as const)('downloads %s natively even when metadata is incomplete', async mode => {
  const name = mode === 'setup' ? 'LearnGraph-Setup-0.6-x64.exe' : mode === 'portable' ? 'LearnGraph-Portable-0.6-x64.zip' : 'LearnGraph-0.6-macos-arm64.dmg'
  const url = `https://github.com/SunnyBoy-y/LearnGraph/releases/download/v0.6/${name}`
  vi.mocked(getAppVersion).mockResolvedValue({version:'v0.5',runtime_mode:'desktop'})
  vi.mocked(getUpdateStatus).mockResolvedValue({...status,package:mode,latest:{...status.latest!,download_url:url}})
  vi.mocked(desktopAction).mockResolvedValue({...status,package:mode,latest:{...status.latest!,download_url:url},transfer:{state:'downloading',version:'v0.6'}})
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /有新版本可用/ }))
  fireEvent.click(screen.getByRole('button', {name:'下载更新'}))
  await waitFor(() => expect(desktopAction).toHaveBeenCalledWith('v0.6', 'download'))
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('button',{name:'立即更新'})).toBeNull()
  expect(startUpdate).not.toHaveBeenCalled()
})
it('allows release discovery but not installation in a check-only container', async () => {
  vi.mocked(getUpdateStatus).mockResolvedValue({...status, enabled:false, check_only:true})
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /有新版本可用/ }))
  expect(screen.getByRole('button',{name:'检查更新'})).toBeEnabled()
  expect(screen.queryByRole('button',{name:'立即更新'})).toBeNull()
})
it('requires confirmation of the pinned source when a published release has no image', async () => {
  const source_revision = 'a'.repeat(40)
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, image_pending: true, has_update: false,
    latest: { ...status.latest!, source_revision } })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /有新版本可用/ }))
  fireEvent.click(screen.getByRole('button', { name: '立即更新' }))
  expect(screen.getByText(source_revision.slice(0, 12))).toBeInTheDocument()
  expect(startUpdate).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '确认更新' }))
  await waitFor(() => expect(startUpdate).toHaveBeenCalledWith({ version: 'v0.6', source_revision }, expect.anything()))
})
it('prevents duplicate updates during an active job', async () => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, jobs: [{ id: 'job', status: 'applying', kind: 'update', message: '正在替换容器', created_at: '', target_version: 'v0.6' }] })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /有新版本可用/ }))
  expect(screen.getByRole('progressbar')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '检查更新' })).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('正在更新，请稍候')
})

it.each([false, true])('defaults to transaction protection and allows an explicit backup: %s', async (saveBackup) => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, optional_backup: true })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /有新版本可用/ }))
  fireEvent.click(await screen.findByRole('button', { name: '立即更新' }))
  const backup = screen.getByRole('checkbox', { name: '更新前自动备份主数据库' })
  expect(backup).not.toBeChecked()
  expect(screen.getByText(/默认依靠数据库事务/)).toBeInTheDocument()
  if (saveBackup) fireEvent.click(backup)
  fireEvent.click(screen.getByRole('button', { name: '确认更新' }))
  await waitFor(() => expect(startUpdate).toHaveBeenCalledWith({ version: status.latest!.version, backup_before_update: saveBackup }, expect.anything()))
})

it('keeps older releases and historical failures out of the current result', async () => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, current: {version: 'v0.10.0'}, has_update: false,
    jobs: [{id: 'old', kind: 'update', status: 'failed', message: 'Compose error', target_version: 'v0.6', created_at: ''}] })
  mount()
  fireEvent.click(await screen.findByRole('button', {name: '版本与更新：v0.10.0'}))
  expect(await screen.findByText('暂无可用更新')).toBeVisible()
  expect(screen.getByText(/Compose error/)).not.toBeVisible()
  fireEvent.click(screen.getByText('查看详情'))
  expect(screen.getByText(/Compose error/)).toBeVisible()
})
