import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, apiClient } from '@/api/client'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { renderWithProviders } from '@/test/render'
import type { ManagedUser } from '@/types/control'
import { AccountDirectory } from './account-directory'

function account(id: string, props: Partial<ManagedUser> = {}): ManagedUser {
  return { id, tenant_id: `legacy-${id}`, username: id, display_name: `Name ${id}`, email: null,
    status: 'active', is_system_admin: false, must_change_password: false, created_at: '2026-12-30T08:59:07Z', ...props }
}

const admin = account('current', { is_system_admin: true })
const hank = account('hank', { email: 'sample@example.test' })
const accounts = [admin, hank, account('third'), account('disabled', { status: 'disabled' }),
  account('deleted', { status: 'deleted' }), account('demo-user')]

function directory(isSystemAdmin = true) {
  return <AuthContext.Provider value={{ userId: admin.id, isSystemAdmin } as AuthContextValue}>
    <AccountDirectory/>
  </AuthContext.Provider>
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(apiClient, 'get').mockImplementation(async path => {
    if (path === '/users') return accounts
    const target = accounts.find(account => path === `/users/${account.id}`)
    if (target) return { ...target, last_login_at: null, active_session_count: 2, file_count: 3, file_bytes: 2048 }
    throw new Error(`Unexpected query: ${path}`)
  })
  vi.spyOn(apiClient, 'patch').mockResolvedValue(hank)
  vi.spyOn(apiClient, 'post').mockResolvedValue(hank)
})

describe('account directory', () => {
  it('never requests users without system access and hides prior data on role loss', async () => {
    const { rerender } = renderWithProviders(directory(false))
    expect(apiClient.get).not.toHaveBeenCalled()
    rerender(directory())
    expect(await screen.findByText('Name hank')).toBeVisible()
    expect(apiClient.get).toHaveBeenCalledWith('/users', { workspace: false })
    rerender(directory(false))
    expect(screen.queryByText('Name hank')).not.toBeInTheDocument()
  })

  it('opens global details and asks for confirmation before changing access', async () => {
    const user = userEvent.setup()
    renderWithProviders(directory())
    await user.click(await screen.findByRole('button', { name: '查看用户 hank' }))
    const detail = within(await screen.findByRole('dialog', { name: '账号详情' }))
    expect(await detail.findByText('3 个 · 2 KiB')).toBeVisible()
    expect(detail.getByText('从未登录')).toBeInTheDocument()
    await user.click(detail.getByRole('button', { name: '封禁账号' }))
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }))
    expect(apiClient.patch).not.toHaveBeenCalled()
    await user.click(detail.getByRole('button', { name: '设为管理员' }))
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '设为管理员' }))
    await waitFor(() => expect(apiClient.patch).toHaveBeenCalledWith('/users/hank/admin', { is_system_admin: true }, { workspace: false }))
  })

  it('validates both passwords, keeps failed resets open and refreshes the results after a confirmed reset', async () => {
    const user = userEvent.setup()
    renderWithProviders(directory())
    await user.click(await screen.findByRole('button', { name: '查看用户 hank' }))
    await user.click(await screen.findByRole('button', { name: '重置密码' }))
    const form = within(screen.getByRole('dialog', { name: '重置 @hank 的密码' }))
    const temporary = form.getByLabelText('临时密码')
    const submit = form.getByRole('button', { name: '确认重置' })
    await user.type(temporary, 'NewSample')
    await user.click(form.getByRole('button', { name: '显示临时密码' }))
    expect(temporary).toHaveAttribute('type', 'text')
    await user.type(form.getByLabelText('确认临时密码'), 'NewSample12')
    await user.type(form.getByLabelText('你的管理员密码'), 'AdminTest123')
    await user.click(submit)
    expect(form.getByRole('alert')).toHaveTextContent('同时包含字母和数字')
    await user.type(temporary, '1')
    await user.click(submit)
    expect(form.getByRole('alert')).toHaveTextContent('临时密码不一致')
    expect(apiClient.post).not.toHaveBeenCalled()
    vi.mocked(apiClient.post).mockRejectedValueOnce(new ApiError({
      status: 403, code: 'admin_password_invalid', message: 'Invalid password', method: 'POST', url: '/users/hank/reset-password',
    }))
    await user.type(temporary, '2')
    await user.click(submit)
    expect(await form.findByRole('alert')).toHaveTextContent('管理员密码不正确')
    expect(temporary).toHaveAttribute('type', 'password')
    vi.mocked(apiClient.get).mockImplementation(async path => path === '/users' ? accounts : {
      ...hank, must_change_password: true, last_login_at: null, active_session_count: 0, file_count: 3, file_bytes: 2048,
    })
    await user.click(submit)
    expect(apiClient.post).toHaveBeenLastCalledWith('/users/hank/reset-password', {
      current_password: 'AdminTest123', new_password: 'NewSample12',
    }, { workspace: false })
    expect(await screen.findByText('下次登录需改密')).toBeVisible()
    expect(screen.queryByRole('button', { name: '强制下线' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重置密码' }))
    expect(screen.getByLabelText('临时密码')).toHaveValue('')
    expect(screen.getByLabelText('你的管理员密码')).toHaveValue('')
  })

  it('keeps protected accounts read-only and explains that resetting never lifts a ban', async () => {
    const user = userEvent.setup()
    renderWithProviders(directory())
    for (const name of ['current', 'demo-user', 'deleted']) {
      await user.click(await screen.findByRole('button', { name: `查看用户 ${name}` }))
      expect(await within(screen.getByRole('dialog')).findByText(`Name ${name}`)).toBeVisible()
      expect(screen.queryByRole('button', { name: /重置密码|强制下线/ })).not.toBeInTheDocument()
      await user.keyboard('{Escape}')
    }
    await user.click(screen.getByRole('button', { name: '查看用户 disabled' }))
    await user.click(await screen.findByRole('button', { name: '重置密码' }))
    expect(screen.getByText(/重置不会解除封禁/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByRole('button', { name: '解封账号' })).toBeVisible()
    expect(apiClient.post).not.toHaveBeenCalled()
  })

  it('requires confirmation to sign out all devices without touching the password', async () => {
    const user = userEvent.setup()
    renderWithProviders(directory())
    await user.click(await screen.findByRole('button', { name: '查看用户 hank' }))
    await user.click(await screen.findByRole('button', { name: '强制下线' }))
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }))
    expect(apiClient.post).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '强制下线' }))
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '强制下线' }))
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith('/users/hank/revoke-sessions', undefined, { workspace: false }))
    expect(apiClient.post).toHaveBeenCalledTimes(1)
  })

  it('restricts bulk actions to current, eligible, visible targets and skips unchanged status', async () => {
    const user = userEvent.setup()
    renderWithProviders(directory())
    await user.click(await screen.findByRole('button', { name: '多选' }))
    for (const name of ['current', 'demo-user', 'deleted']) {
      expect(screen.getByRole('checkbox', { name: `选择用户 ${name}` })).toBeDisabled()
    }
    await user.click(screen.getByRole('checkbox', { name: '选择用户 third' }))
    fireEvent.change(screen.getByRole('textbox', { name: '搜索用户' }), { target: { value: 'SAMPLE@' } })
    expect(screen.queryByText('Name third')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '批量封禁' })).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: /全选本页/ }))
    expect(screen.getByRole('button', { name: '批量解封' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '批量封禁' }))
    const confirm = within(screen.getByRole('alertdialog'))
    expect(confirm.getByText('确认封禁 @hank？')).toBeVisible()
    await user.click(confirm.getByRole('button', { name: '封禁' }))
    await waitFor(() => expect(apiClient.patch).toHaveBeenCalledWith('/users/hank/status', { status: 'disabled' }, { workspace: false }))
    expect(apiClient.patch).toHaveBeenCalledTimes(1)
  })

  it('searches beyond page one and filters by status', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce([...Array.from({ length: 20 }, (_, i) => account(`first-${i}`)), ...accounts])
    renderWithProviders(directory())
    const search = await screen.findByRole('textbox', { name: '搜索用户' })
    expect(screen.queryByText('Name hank')).not.toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'hank' } })
    expect(screen.getByText('Name hank')).toBeVisible()
    fireEvent.change(search, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByText('Name hank')).toBeVisible()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'disabled' } })
    expect(screen.getByText('Name disabled')).toBeVisible()
    expect(screen.queryByText('Name hank')).not.toBeInTheDocument()
  })
})
