import { describe, expect, it, vi } from 'vitest'
import { setLocalePreference } from '@/lib/i18n'
import { apiClient } from './client'
import { streamSessionMessage, retrySessionMessage, generateSessionSuggestedPrompts } from './sessions'
import { generateOpeningPrompts } from './opening-prompts'
import { startChatGoal } from './chat-goals'

describe('AI response locale transport', () => {
  it('sends the resolved current locale on chat, retry, suggestions and long-running tasks', () => {
    const stream = vi.spyOn(apiClient, 'postSse').mockImplementation(async function* () {})
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue({})
    setLocalePreference('en-US')
    streamSessionMessage('session', { content: '原始提问不改写' })
    expect(stream).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ response_locale: 'en-US', content: '原始提问不改写' }), { timeoutMs: 120_000 })
    retrySessionMessage('session', 'message')
    expect(stream).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ response_locale: 'en-US' }), { timeoutMs: 120_000 })
    void generateSessionSuggestedPrompts('session', { anchor_message_id: null })
    expect(post).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ response_locale: 'en-US' }), {})
    void generateOpeningPrompts({})
    expect(post).toHaveBeenLastCalledWith('/sessions/opening-prompts', { response_locale: 'en-US' }, {})
    void startChatGoal('session', { objective: '保留任务原文' })
    expect(post).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ response_locale: 'en-US', objective: '保留任务原文' }))
    setLocalePreference('zh-CN')
    retrySessionMessage('session', 'message')
    expect(stream).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ response_locale: 'zh-CN' }), { timeoutMs: 120_000 })
  })

  it('sends the resolved language, not the system preference sentinel', () => {
    const stream = vi.spyOn(apiClient, 'postSse').mockImplementation(async function* () {})
    const original = Object.getOwnPropertyDescriptor(navigator, 'languages')!
    try {
      Object.defineProperty(navigator, 'languages', { configurable: true, value: ['en-US'] })
      setLocalePreference('system')
      streamSessionMessage('session', { content: 'hello' })
      expect(stream).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ response_locale: 'en-US' }), { timeoutMs: 120_000 })
    } finally {
      Object.defineProperty(navigator, 'languages', original)
    }
  })
})
