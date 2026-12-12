import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it } from 'vitest'
import { VoiceSessionDetails } from './voice-session-details'
import { voiceStatusText } from './voice-status'
import { setLocalePreference } from '@/lib/i18n'

afterEach(cleanup)

it('keeps preparation details closed until explicitly requested', async () => {
  render(<VoiceSessionDetails lines={['正在准备本地语音模型', '本次模型配置', null]} />)
  expect(screen.queryByText('正在准备本地语音模型')).not.toBeInTheDocument()
  await userEvent.setup().click(screen.getByRole('button', { name: '语音详情' }))
  expect(screen.getByText('正在准备本地语音模型')).toBeVisible()
  expect(screen.getByText('本次模型配置')).toBeVisible()
})

it('has no empty details control', () => {
  const { container } = render(<VoiceSessionDetails lines={[null, '', '  ']} />)
  expect(container).toBeEmptyDOMElement()
})

it('uses compact routine states without hiding actionable errors', () => {
  expect(voiceStatusText('connected', 'listening', null, true)).toBe('聆听中')
  expect(voiceStatusText('connected', 'speaking', null, true)).toBe('回答中')
  expect(voiceStatusText('connecting', 'ready', null, true)).toBe('连接中…')
  expect(voiceStatusText('error', 'closed', '麦克风被拒绝', true)).toBe('麦克风被拒绝')
})

it('localizes compact states while preserving the actual error message', () => {
  setLocalePreference('en-US')
  try {
    expect(voiceStatusText('connected', 'listening', null, true)).toBe('Listening')
    expect(voiceStatusText('connecting', 'ready', null, true)).toBe('Connecting…')
    expect(voiceStatusText('error', 'closed', 'Microphone permission denied', true)).toBe('Microphone permission denied')
  } finally {
    setLocalePreference('zh-CN')
  }
})
