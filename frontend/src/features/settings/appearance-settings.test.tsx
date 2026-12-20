import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { listSettings } from '@/api'
import { patchUiPreferences } from '@/api/settings'
import { readLocalAppearance } from '@/lib/appearance'
import { renderWithProviders } from '@/test/render'
import { AppearanceSettings } from './appearance-settings'

vi.mock('@/api', () => ({ listSettings: vi.fn() }))
vi.mock('@/api/settings', () => ({ patchUiPreferences: vi.fn() }))
let remote: Record<string, unknown>
beforeEach(() => {
  remote = { theme: 'dark', sidebar_project_folders: { project: false }, anotherPreference: 42 }
  vi.mocked(listSettings).mockImplementation(async () => [{ key: 'ui.preferences', value: remote, updated_at: '' }])
  vi.mocked(patchUiPreferences).mockImplementation(async value => {
    remote = { ...remote, ...value }
    return { key: 'ui.preferences', value: remote, updated_at: '' }
  })
})
afterEach(() => {
  document.documentElement.classList.remove('dark')
  document.documentElement.removeAttribute('data-winter')
  delete document.documentElement.dataset.colorMode
})

describe('workspace appearance settings', () => {
  it('toggles winter independently and rolls back a rejected change', async () => {
    const user = userEvent.setup()
    renderWithProviders(<AppearanceSettings/>)
    const control = await screen.findByRole('switch', { name: '圣诞冬日装扮' })
    expect(control).not.toBeChecked()
    await user.click(control)
    await waitFor(() => expect(patchUiPreferences).toHaveBeenCalledWith({ winterTheme: true }))
    expect(document.documentElement).toHaveAttribute('data-winter')
    expect(readLocalAppearance()).toMatchObject({ winterTheme: true, theme: 'dark' })
    await waitFor(() => expect(control).toBeEnabled())
    vi.mocked(patchUiPreferences).mockRejectedValueOnce(new Error('offline'))
    await user.click(control)
    await waitFor(() => expect(control).toBeChecked())
    expect(document.documentElement).toHaveAttribute('data-winter')
    await user.click(control)
    await waitFor(() => expect(document.documentElement).not.toHaveAttribute('data-winter'))
    expect(remote).toMatchObject({ winterTheme: false, theme: 'dark', anotherPreference: 42 })
  })

  it('saves a palette without dropping sidebar preferences or the selected mode', async () => {
    const user = userEvent.setup()
    renderWithProviders(<AppearanceSettings/>)
    await user.click(await screen.findByRole('radio', { name: '松绿' }))
    await waitFor(() => expect(patchUiPreferences).toHaveBeenCalledWith({ colorTheme: 'forest' }))
    expect(remote).toMatchObject({ theme: 'dark', sidebar_project_folders: { project: false }, anotherPreference: 42 })
    expect(document.documentElement).toHaveClass('dark')
    expect(readLocalAppearance().colorTheme).toBe('forest')
  })

  it('validates HEX and saves a custom color with keyboard submission', async () => {
    const user = userEvent.setup()
    renderWithProviders(<AppearanceSettings/>)
    const input = await screen.findByRole('textbox', { name: '自定义主题色 HEX' })
    fireEvent.change(input, { target: { value: '#nope' } })
    await user.click(screen.getByRole('button', { name: '应用颜色' }))
    expect(screen.getByRole('alert')).toHaveTextContent('六位十六进制')
    expect(patchUiPreferences).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '#FFAA00' } })
    await user.type(input, '{Enter}')
    await waitFor(() => expect(patchUiPreferences).toHaveBeenCalledWith({ colorTheme: 'custom', customColor: '#ffaa00' }))
    expect(document.documentElement.dataset.colorMode).toBe('custom')
  })

  it('rolls back visible and persisted preferences if saving fails', async () => {
    vi.mocked(patchUiPreferences).mockRejectedValue(new Error('保存不可用'))
    const user = userEvent.setup()
    renderWithProviders(<AppearanceSettings/>)
    await user.click(await screen.findByRole('radio', { name: '海蓝' }))
    await waitFor(() => expect(screen.getByRole('radio', { name: '石墨' })).toBeChecked())
    expect(readLocalAppearance()).toMatchObject({ theme: 'dark', colorTheme: 'mono' })
    expect(document.documentElement.dataset.colorMode).toBe('mono')
  })

  it('prevents overlapping saves and restores the saved choice on remount', async () => {
    let finish: (value: Awaited<ReturnType<typeof patchUiPreferences>>) => void
    vi.mocked(patchUiPreferences).mockImplementation(value => new Promise(resolve => {
      finish = saved => { remote = { ...remote, ...value }; resolve(saved) }
    }))
    const user = userEvent.setup()
    const view = renderWithProviders(<AppearanceSettings/>)
    await user.click(await screen.findByRole('radio', { name: '鸢紫' }))
    expect(screen.getByRole('radio', { name: '海蓝' })).toBeDisabled()
    finish!({ key: 'ui.preferences', value: { ...remote, colorTheme: 'violet' }, updated_at: '' })
    await waitFor(() => expect(screen.getByRole('radio', { name: '海蓝' })).toBeEnabled())
    view.unmount()
    renderWithProviders(<AppearanceSettings/>)
    expect(await screen.findByRole('radio', { name: '鸢紫' })).toBeChecked()
  })
})
