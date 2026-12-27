import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getCurrentUser } from '@/api/control'
import { checkUpdates, getAppVersion, getUpdateStatus, setUpdatePolicy, startUpdate, type UpdateStatus } from '@/api/updates'
import { ApiError } from '@/api/client'
import { UpdatesPage } from './updates-page'

vi.mock('@/api/control', () => ({ getCurrentUser: vi.fn() }))
const deployment = vi.hoisted(() => ({ data: { profile: 'self_hosted_team', native_runtime: 'docker' } as Record<string, unknown> }))
vi.mock('./runtime-administration', () => ({ useDesktopDeployment: () => ({ data: deployment.data, isPending: false, isError: false }) }))
vi.mock('@/api/updates', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/updates')>(),
  getAppVersion: vi.fn(), getUpdateStatus: vi.fn(), checkUpdates: vi.fn(), startUpdate: vi.fn(), setUpdatePolicy: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const status: UpdateStatus = {
  enabled: true, current: { version: 'v1.0.0' }, has_update: true, auto_install: false,
  latest: { version: 'v1.1.0', notes: '<script>untrusted release text</script>', url: 'https://github.com/SunnyBoy-y/LearnGraph/releases/tag/v1.1.0', published_at: '' }, jobs: [],
}
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(<QueryClientProvider client={client}><UpdatesPage /></QueryClientProvider>)
  return client
}
beforeEach(() => {
  vi.clearAllMocks()
  deployment.data = { profile: 'self_hosted_team', native_runtime: 'docker' }
  vi.mocked(getCurrentUser).mockResolvedValue({ is_system_admin: true } as Awaited<ReturnType<typeof getCurrentUser>>)
  vi.mocked(getUpdateStatus).mockResolvedValue(structuredClone(status))
  vi.mocked(getAppVersion).mockResolvedValue({ version: 'v0.5' })
  vi.mocked(startUpdate).mockResolvedValue({ id: 'job', status: 'queued', kind: 'update', message: '排队', created_at: '', target_version: 'v1.1.0' })
})
afterEach(cleanup)

it('keeps the actual application version visible if the updater is offline', async () => {
  vi.mocked(getUpdateStatus).mockRejectedValue(new Error('更新器离线'))
  mount()
  expect(await screen.findByText('v0.5')).toBeInTheDocument()
  expect(screen.queryByText('读取中')).toBeNull()
  expect(screen.getByRole('button', { name: '检查更新' })).toBeDisabled()
})

it('reports an old backend without mislabeling a permanent 404 as a reconnect', async () => {
  vi.mocked(getUpdateStatus).mockRejectedValue(new ApiError({ status: 404, code: 'not_found', message: 'Not Found', method: 'GET', url: '/updates/status' }))
  mount()
  await screen.findByText('当前后端尚未部署版本管理接口，请更新应用容器。')
  expect(screen.getByText('v0.5')).toBeInTheDocument()
  expect(screen.queryByText(/正在重连/)).toBeNull()
})

it('does not request instance configuration for a non-admin', async () => {
  vi.mocked(getCurrentUser).mockResolvedValue({ is_system_admin: false } as Awaited<ReturnType<typeof getCurrentUser>>)
  mount()
  await screen.findByText('仅系统管理员可管理应用版本。')
  expect(getUpdateStatus).not.toHaveBeenCalled()
})

it('submits an upgrade only after the user confirms', async () => {
  mount()
  fireEvent.click(await screen.findByRole('button', { name: '立即更新' }))
  expect(startUpdate).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole('button', { name: '确认切换' }))
  await waitFor(() => expect(startUpdate).toHaveBeenCalledWith({ version: 'v1.1.0' }, expect.anything()))
})

it('renders release notes as text and checks for updates', async () => {
  vi.mocked(checkUpdates).mockResolvedValue(status)
  mount()
  expect(await screen.findByText('<script>untrusted release text</script>')).toBeInTheDocument()
  expect(document.querySelector('script')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
  await waitFor(() => expect(checkUpdates).toHaveBeenCalledTimes(1))
})

it('requires confirmation before enabling unattended installation', async () => {
  mount()
  fireEvent.click(await screen.findByRole('switch', { name: '自动安装正式版本' }))
  expect(setUpdatePolicy).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole('button', { name: '启用自动安装' }))
  await waitFor(() => expect(setUpdatePolicy).toHaveBeenCalledWith(true, expect.anything()))
})

it('disables installation while a task runs and shows reconnect progress', async () => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, jobs: [{ id: 'job', status: 'applying', kind: 'update', target_version: 'v1.1.0', message: '正在替换容器', created_at: '' }] })
  mount()
  expect(await screen.findByRole('button', { name: '立即更新' })).toBeDisabled()
  expect(screen.getByText('正在替换容器', { selector: '[role="status"] p' })).toBeInTheDocument()
})

it.each([
  [{ status: 'rollback_failed', recovery_retry_at: 123 }, '回滚重试中'],
  [{ status: 'succeeded', maintenance_reserved: true, maintenance_cleanup_required: true }, '正在清理维护锁'],
])('keeps recovery pending and blocks another update: %s', async (recovery, label) => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, jobs: [{
    id: 'recovering', kind: 'update', target_version: 'v1.1.0', message: '恢复尚未结束', created_at: '', ...recovery,
  }] })
  mount()
  expect(await screen.findByRole('button', { name: '立即更新' })).toBeDisabled()
  expect(screen.getByText('恢复尚未结束', { selector: '[role="status"] p' })).toBeInTheDocument()
  expect(screen.getAllByText(label).length).toBeGreaterThan(0)
})

it('submits the selected retained deployment for rollback', async () => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, current: { version: 'v1.1.0' }, has_update: false,
    jobs: [{ id: 'retained', status: 'succeeded', kind: 'update', target_version: 'v1.1.0', previous_version: 'v1.0.0', message: '完成', created_at: '' }] })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: '回退到 v1.0.0' }))
  fireEvent.click(await screen.findByRole('button', { name: '确认切换' }))
  await waitFor(() => expect(startUpdate).toHaveBeenCalledWith({ rollback_id: 'retained' }, expect.anything()))
})

it('allows system admin to toggle the Docker update service on and off', async () => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, service_enabled: true })
  mount()
  const toggle = await screen.findByRole('switch', { name: 'Docker 更新服务' })
  await waitFor(() => expect(toggle).toBeChecked())
  fireEvent.click(toggle)
  await waitFor(() => expect(setUpdatePolicy).toHaveBeenCalledWith({ service_enabled: false }, expect.anything()))
})

it('keeps the Docker update service switch interactive when disabled', async () => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, enabled: false, service_enabled: false, check_only: true })
  mount()
  const toggle = await screen.findByRole('switch', { name: 'Docker 更新服务' })
  expect(toggle).not.toBeChecked()
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  await waitFor(() => expect(setUpdatePolicy).toHaveBeenCalledWith({ service_enabled: true }, expect.anything()))
})

it('shows the native DMG updater on macOS', async () => {
  deployment.data = { native_runtime: 'macos' }
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, package: 'dmg', runtime_mode: 'desktop' })
  mount()
  expect(await screen.findByText('macOS 应用')).toBeInTheDocument()
  expect(screen.queryByText(/Windows/)).toBeNull()
})

it.each([false, true])('defaults to transaction protection and allows an explicit backup: %s', async (saveBackup) => {
  vi.mocked(getUpdateStatus).mockResolvedValue({ ...status, optional_backup: true })
  mount()
  fireEvent.click(await screen.findByRole('button', { name: '立即更新' }))
  const backup = screen.getByRole('checkbox', { name: '更新前自动备份主数据库' })
  expect(backup).not.toBeChecked()
  expect(screen.getByText(/默认依靠数据库事务/)).toBeInTheDocument()
  if (saveBackup) fireEvent.click(backup)
  fireEvent.click(screen.getByRole('button', { name: '确认切换' }))
  await waitFor(() => expect(startUpdate).toHaveBeenCalledWith({ version: status.latest!.version, backup_before_update: saveBackup }, expect.anything()))
})
