import { describe, expect, it, afterEach } from 'vitest'
import {
  applyLocale,
  detectSystemLocale,
  getLocale,
  getLocalePreference,
  initializeLocale,
  LOCALE_STORAGE_KEY,
  setLocalePreference,
  tx,
} from './i18n'

function setNavigatorLanguage(language: string, languages: string[] = [language]) {
  Object.defineProperty(window.navigator, 'language', { configurable: true, value: language })
  Object.defineProperty(window.navigator, 'languages', { configurable: true, value: languages })
}

describe('i18n locale resolution and persistence', () => {
  afterEach(() => {
    setNavigatorLanguage('zh-CN', ['zh-CN', 'zh'])
    window.localStorage.clear()
    applyLocale('system')
  })

  it('follows system language by default for Chinese and non-Chinese locales', () => {
    setNavigatorLanguage('en-US', ['en-US', 'en'])
    expect(detectSystemLocale()).toBe('en-US')
    applyLocale()
    expect(getLocalePreference()).toBe('system')
    expect(getLocale()).toBe('en-US')
    expect(document.documentElement.lang).toBe('en-US')
    expect(tx('设置', 'Settings')).toBe('Settings')

    setNavigatorLanguage('fr-FR', ['fr-FR'])
    expect(detectSystemLocale()).toBe('en-US')

    setNavigatorLanguage('zh-TW', ['zh-TW', 'zh'])
    expect(detectSystemLocale()).toBe('zh-CN')
    applyLocale()
    expect(getLocale()).toBe('zh-CN')
    expect(tx('设置', 'Settings')).toBe('设置')
  })

  it('persists explicit language overrides and syncs from ui.preferences', () => {
    setNavigatorLanguage('zh-CN', ['zh-CN'])
    setLocalePreference('en-US')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en-US')
    expect(getLocale()).toBe('en-US')
    expect(tx('新对话', 'New chat')).toBe('New chat')

    // Unrelated ui.preferences updates without locale keep the current override
    applyLocale({ theme: 'dark' })
    expect(getLocale()).toBe('en-US')

    // Server ui.preferences with locale updates local preference
    applyLocale({ theme: 'dark', locale: 'zh-CN' })
    expect(getLocalePreference()).toBe('zh-CN')
    expect(getLocale()).toBe('zh-CN')
  })

  it('reacts to OS languagechange events when set to system', () => {
    initializeLocale()
    setLocalePreference('system')
    setNavigatorLanguage('en-GB', ['en-GB'])
    window.dispatchEvent(new Event('languagechange'))
    expect(getLocale()).toBe('en-US')
    expect(document.documentElement.lang).toBe('en-US')
  })
})
