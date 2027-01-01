import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { canSendNativeAudio } from '@/lib/chat-attachment-policy'
import { renderWithProviders } from '@/test/render'
import { isModelProviderType, type ProviderTypeCatalogItem } from '@/types/providers'
import { ProviderDialog } from './provider-dialog'
import { roleQuickProviders, switchedGeminiEndpoint } from './provider-presets'

const nativeUrl = 'https://generativelanguage.googleapis.com/v1beta'
const compatibleUrl = `${nativeUrl}/openai/`
const chat: ProviderTypeCatalogItem = {
  provider_type: 'openai_compatible_chat', role: 'model', label: 'OpenAI-compatible Chat', description: '',
  requires_base_url: true, requires_secret: true, supports_model_discovery: true, supports_probe: true,
  create_allowed: true, default_base_url: null, probe_notice: null, brand_id: null, brand_icon_url: null,
  documentation_url: null, key_management_url: null, supports_account_balance: false, is_free: false,
}
const native = { ...chat, provider_type: 'gemini_native', label: 'Gemini GenerateContent', default_base_url: nativeUrl }

it('submits Gemini natively and switches both ways without changing the selected vendor', async () => {
  const user = userEvent.setup()
  const create = vi.fn().mockResolvedValue({})
  renderWithProviders(<ProviderDialog busy={false} catalog={[chat, native]} catalogPending={false}
    secretStoreAvailable onCreate={create} />)
  await user.click(screen.getByRole('button', { name: /添加连接|Add connection/ }))
  await user.click(screen.getByRole('button', { name: /Google Gemini/ }))
  const url = screen.getByLabelText(/Base URL/)
  const protocol = screen.getByLabelText(/协议类型|Protocol/)
  expect(protocol).toHaveTextContent(native.label)
  expect(url).toHaveValue(nativeUrl)
  protocol.focus()
  await user.keyboard('{Enter}')
  await user.click(await screen.findByRole('option', { name: chat.label }))
  expect(url).toHaveValue(compatibleUrl)
  protocol.focus()
  await user.keyboard('{Enter}')
  await user.click(await screen.findByRole('option', { name: native.label }))
  expect(url).toHaveValue(nativeUrl)
  await user.type(document.querySelector<HTMLInputElement>('#provider-key')!, 'fixture')
  await user.click(screen.getByRole('button', { name: /保存并连接|Save and connect/ }))
  expect(create).toHaveBeenCalledWith({ display_name: 'Google Gemini', provider_type: 'gemini_native',
    base_url: nativeUrl, api_key: 'fixture', capabilities: { brand_id: 'gemini' } })
})

it('retains legacy presets, non-chat roles and custom endpoints', () => {
  const legacy = roleQuickProviders('model', [chat]).find(item => item.id === 'gemini')
  expect(legacy).toMatchObject({ providerType: chat.provider_type, baseUrl: compatibleUrl })
  const vision = roleQuickProviders('vision', [native, { ...chat, provider_type: 'openai_compatible_vision' }])
  expect(vision.find(item => item.id === 'gemini')?.baseUrl).toBe(compatibleUrl)
  expect(switchedGeminiEndpoint(compatibleUrl, chat.provider_type, native.provider_type)).toBe(nativeUrl)
  expect(switchedGeminiEndpoint(nativeUrl, native.provider_type, chat.provider_type)).toBe(compatibleUrl)
  expect(switchedGeminiEndpoint('https://relay.invalid', chat.provider_type, native.provider_type)).toBeNull()
  expect(isModelProviderType('gemini_native')).toBe(true)
  const provider = { provider_type: 'gemini_native', base_url: nativeUrl }
  expect(canSendNativeAudio(provider, { capabilities: { supports_audio_input: true } }, 'clip.ogg')).toBe(true)
  expect(canSendNativeAudio(provider, {}, 'clip.ogg')).toBe(false)
})
