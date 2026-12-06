import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { listSettings } from '@/api'
import { patchUiPreferences } from '@/api/settings'
import { getLocale, LOCALE_STORAGE_KEY } from '@/lib/i18n'
import { renderWithProviders } from '@/test/render'
import { LanguageSettings } from './language-settings'

vi.mock('@/api', () => ({ listSettings: vi.fn() }))
vi.mock('@/api/settings', () => ({ patchUiPreferences: vi.fn() }))

let remote: Record<string, unknown>

beforeEach(() => {
  remote = { theme: 'light', colorTheme: 'mono' }
  vi.mocked(listSettings).mockImplementation(async () => [{ key: 'ui.preferences', value: remote, updated_at: '' }])
  vi.mocked(patchUiPreferences).mockImplementation(async value => {
    remote = { ...remote, ...value }
    return { key: 'ui.preferences', value: remote, updated_at: '' }
  })
})

describe('workspace language settings', () => {
  it('switches to English, persists to ui.preferences and localStorage, and updates UI immediately', async () => {
    const user = userEvent.setup()
    renderWithProviders(<LanguageSettings />)
    await user.click(await screen.findByRole('radio', { name: 'English' }))
    await waitFor(() => expect(patchUiPreferences).toHaveBeenCalledWith({ locale: 'en-US' }))
    expect(getLocale()).toBe('en-US')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en-US')
    expect(screen.getByText('Interface language')).toBeInTheDocument()
  })

  it('rolls back locale if saving fails', async () => {
    vi.mocked(patchUiPreferences).mockRejectedValue(new Error('network error'))
    const user = userEvent.setup()
    renderWithProviders(<LanguageSettings />)
    await user.click(await screen.findByRole('radio', { name: 'English' }))
    await waitFor(() => expect(getLocale()).toBe('zh-CN'))
    expect(screen.getByText('界面语言')).toBeInTheDocument()
  })
})
