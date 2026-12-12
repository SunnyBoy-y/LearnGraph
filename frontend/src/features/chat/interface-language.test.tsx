import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { setLocalePreference } from '@/lib/i18n'
import { NewChatSuggestions } from './new-chat-welcome'
import { NEW_CHAT_EXAMPLE_PROMPTS } from './new-chat-examples'
import { TurnErrorNotice } from '@/components/chat/turn-error-notice'
import { classifyTurnError } from './turn-error'
import { DateScheduleCalendar } from '@/components/chat/date-schedule-calendar'
import * as workflow from '@/api/workflow'
import { WeatherCard } from './weather-card'

describe('interface language', () => {
  it('localizes deterministic weather conditions without changing source data', () => {
    setLocalePreference('en-US')
    const weather = { kind: 'weather', city: 'London', provider: 'Open-Meteo',
      current: { weather_code: 0, condition: '晴', temperature_c: 12 }, daily: [] }
    render(<WeatherCard data={{ weather_data: weather }} />)
    expect(screen.getByText('Clear', { exact: true })).toBeVisible()
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u)
    expect(weather.current.condition).toBe('晴')
  })
  it('localizes calendar headers, weekdays and accessible dates without changing date keys', async () => {
    vi.spyOn(workflow, 'listActions').mockResolvedValue([])
    setLocalePreference('en-US')
    const onChange = vi.fn()
    render(<DateScheduleCalendar value="2026-12-11" onChange={onChange} />)
    expect(screen.getByText('December 2026')).toBeVisible()
    expect(screen.getByText('Sun', { exact: true })).toBeVisible()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Friday, December 11, 2026' }))
    expect(onChange).toHaveBeenCalledWith('2026-12-11', 'Friday, December 11, 2026')
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u)
  })
  it('updates mounted suggestions and refresh labels without translating content', async () => {
    const onSelect = vi.fn()
    const user = userEvent.setup()
    const prompts = [{ id: 'user-content', content: '用户自己写的中文内容' }]
    render(<NewChatSuggestions prompts={prompts} pending={false} disabled={false} onSelect={onSelect} onRefresh={vi.fn()} />)
    expect(screen.getByText('试着问问')).toBeVisible()
    act(() => { setLocalePreference('en-US') })
    expect(screen.getByText('Try asking')).toBeVisible()
    expect(screen.getByRole('button', { name: /Refresh Suggested questions/ })).toBeVisible()
    await user.click(screen.getByText(prompts[0].content))
    expect(onSelect).toHaveBeenCalledWith(prompts[0].content)
    act(() => { setLocalePreference('zh-CN') })
    expect(screen.getByText('试着问问')).toBeVisible()
  })

  it('resolves module-level default suggestions and error labels at call time', () => {
    expect(NEW_CHAT_EXAMPLE_PROMPTS[0].content).toContain('先学什么')
    setLocalePreference('en-US')
    expect(NEW_CHAT_EXAMPLE_PROMPTS.every(prompt => !/\p{Script=Han}/u.test(prompt.content))).toBe(true)
    expect(classifyTurnError({ code: 'provider_unauthorized', message: 'error' }).title).not.toMatch(/\p{Script=Han}/u)
    setLocalePreference('zh-CN')
    expect(NEW_CHAT_EXAMPLE_PROMPTS[0].content).toContain('先学什么')
  })

  it('renders English error actions and leaves technical error details intact', async () => {
    setLocalePreference('en-US')
    const onRetry = vi.fn()
    render(<TurnErrorNotice error={{ code: 'provider_timeout', message: '中文技术错误详情' }} onRetry={onRetry} onOpenProviderSettings={vi.fn()} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Retry', exact: true }))
    expect(onRetry).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'View technical details' }))
    expect(screen.getByText(/中文技术错误详情/)).toBeVisible()
  })
})
