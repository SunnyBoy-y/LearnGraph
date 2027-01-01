import { fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { renderWithProviders } from '@/test/render'
import { providerSupportsBalance, type ProviderTypeCatalogItem } from '@/types/providers'
import { ProviderDialog } from './provider-dialog'
import { modelProtocolError, modelProtocolLabel, modelProtocolOptions, modelProtocolUrl, pastedModelEndpoint, savedModelProtocol, suggestedModelType } from './model-protocols'

const chat = 'openai_compatible_chat'
const responses = 'openai_responses'
const messages = 'anthropic_messages'
const gemini = 'gemini_native'
const native = 'dashscope_native'
const local = 'http://127.0.0.1:11434/v1'
const cloud = 'https://ollama.com/v1'
const base = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

it('keeps balance actions tied to the billing service, not the model wire format', () => {
  for (const provider_type of [chat, responses, messages, gemini, 'qwen']) {
    const supports = (base_url: string, capabilities = {}) => providerSupportsBalance({ provider_type, base_url, capabilities })
    expect(supports('https://relay.invalid/tenant/v1')).toBe(true)
    expect(supports('https://api.deepseek.com/anthropic')).toBe(true)
    expect(supports('https://api.deepseek.com/unknown')).toBe(false)
    expect(supports('https://api.deepseek.com:8443/v1')).toBe(false)
    expect(supports('https://generativelanguage.googleapis.com/v1beta')).toBe(false)
    expect(supports('https://api.openai.com/v1')).toBe(false)
    expect(supports('http://relay.invalid/v1')).toBe(false)
    for (const host of ['dashscope', 'dashscope-intl', 'dashscope-us', 'ws.cn-beijing.maas']) {
      const endpoint = `https://${host}.aliyuncs.com/compatible-mode/v1`
      expect(supports(endpoint, { balance_access_key_reference: '  ' })).toBe(false)
      expect(supports(endpoint, { balance_access_key_reference: 'billing' })).toBe(true)
    }
  }
})

const catalog: ProviderTypeCatalogItem[] = [
  [responses, 'OpenAI Responses', 'https://api.openai.com/v1'],
  [chat, 'OpenAI-compatible Chat', ''], [messages, 'Anthropic Messages', 'https://api.anthropic.com'],
  [gemini, 'Gemini GenerateContent', 'https://generativelanguage.googleapis.com/v1beta'],
  [native, 'DashScope 原生协议', 'https://dashscope.aliyuncs.com/api/v1'],
  ['qwen', 'Qwen', base], ['ollama', 'Ollama', local], ['ollama_cloud', 'Ollama Cloud', cloud],
  ['codex_chatgpt', 'ChatGPT', 'https://chatgpt.com/backend-api/codex'], ['github_copilot', 'GitHub Copilot', 'https://api.githubcopilot.com'],
].map(([provider_type, label, url]) => ({
  provider_type, role: 'model', label, description: '', requires_base_url: true, requires_secret: provider_type !== 'ollama',
  supports_model_discovery: true, supports_probe: true, create_allowed: true, default_base_url: url || null,
  probe_notice: null, brand_id: null, brand_icon_url: null, documentation_url: null, key_management_url: null,
  supports_account_balance: false, is_free: false,
  model_protocols: provider_type === 'ollama' ? [chat, responses, messages]
    : provider_type === 'ollama_cloud' ? ['ollama_cloud', chat, responses, messages] : [],
}))

async function open(existingNames?: string[]) {
  const create = vi.fn().mockResolvedValue({})
  const user = userEvent.setup()
  renderWithProviders(<ProviderDialog initialRole="model" busy={false} catalog={catalog} catalogPending={false} existingNames={existingNames}
    secretStoreAvailable onCreate={create} />)
  await user.click(screen.getByRole('button', { name: '添加连接' }))
  const grid = within(screen.getByRole('group', { name: '快捷接入' }))
  const protocol = screen.getByLabelText('协议类型')
  const url = screen.getByLabelText(/^Base URL/)
  const key = screen.getByLabelText(/^API Key/)
  const choose = async (name: string) => {
    protocol.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name }))
  }
  return { create, user, grid, protocol, choose, key, url }
}

it('suggests an unused connection name and leaves manual names intact on format changes', async () => {
  const { user, grid, choose } = await open(['自定义兼容服务', '自定义兼容服务 2', 'OpenAI'])
  const name = screen.getByLabelText('显示名称')
  expect(name).toHaveValue('自定义兼容服务 3')
  await user.click(grid.getByRole('button', { name: /^OpenAI\s*官方/ }))
  expect(name).toHaveValue('OpenAI 2')
  fireEvent.change(name, { target: { value: 'Custom name' } })
  await choose('OpenAI-compatible Chat')
  expect(name).toHaveValue('Custom name')
})

it('uses the four generic formats for a custom service and keeps the original name, key, path and headers', async () => {
  const { create, user, protocol, choose, key, url } = await open()
  expect(protocol).toHaveTextContent('OpenAI-compatible Chat')
  const name = screen.getByLabelText('显示名称')
  fireEvent.change(name, { target: { value: 'My relay' } })
  fireEvent.change(url, { target: { value: 'https://relay.invalid/Tenant-A/v1' } })
  await user.type(key, 'fixture')
  await user.click(screen.getByRole('button', { name: '高级配置' }))
  fireEvent.change(screen.getByLabelText(/^自定义请求头/), { target: { value: '{"X-Relay":"A"}' } })
  protocol.focus()
  await user.keyboard('{Enter}')
  expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual([
    'OpenAI-compatible Chat', 'OpenAI Responses', 'Anthropic Messages', 'Gemini GenerateContent',
  ])
  await user.keyboard('{Escape}')
  for (const label of ['Anthropic Messages', 'Gemini GenerateContent', 'OpenAI Responses']) await choose(label)
  await user.click(screen.getByRole('button', { name: '保存并连接' }))
  expect(create).toHaveBeenCalledWith({ display_name: 'My relay', provider_type: responses, base_url: 'https://relay.invalid/Tenant-A/v1',
    api_key: 'fixture', capabilities: { extra_headers: { 'X-Relay': 'A' } } })
})

it.each([
  [/Ollama\s*本地模型/, 'ollama', local, 'OpenAI-compatible Chat'],
  [/Ollama Cloud/, 'ollama_cloud', cloud, 'Ollama 原生协议'],
] as const)('keeps the Ollama deployment and auth policy on a format change: %s', async (label, adapter, baseUrl, defaultLabel) => {
  const { create, user, grid, protocol, choose, key, url } = await open()
  await user.click(grid.getByRole('button', { name: label }))
  expect(protocol).toHaveTextContent(defaultLabel)
  expect(url).toHaveValue(baseUrl)
  if (adapter === 'ollama_cloud') await user.type(key, 'fixture')
  await choose('OpenAI Responses')
  expect(url).toHaveValue(baseUrl)
  await user.click(screen.getByRole('button', { name: '保存并连接' }))
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ provider_type: adapter, base_url: baseUrl,
    api_key: adapter === 'ollama' ? undefined : 'fixture', capabilities: { brand_id: 'ollama', model_protocol: responses } }))
})

it('restores the Qwen adapter on return, guards incompatible official URLs and isolates logins', async () => {
  const { user, grid, choose, key, url } = await open()
  await user.click(grid.getByRole('button', { name: /通义千问/ }))
  await user.type(key, 'fixture')
  await choose('Anthropic Messages')
  expect(url).toHaveValue('https://dashscope.aliyuncs.com/apps/anthropic')
  await choose('OpenAI-compatible Chat')
  expect(url).toHaveValue(base)
  expect(key).toHaveValue('fixture')
  const protocol = screen.getByLabelText('协议类型')
  protocol.focus()
  await user.keyboard('{Enter}')
  expect(screen.queryByRole('option', { name: 'Gemini GenerateContent' })).not.toBeInTheDocument()
  await user.keyboard('{Escape}')
  fireEvent.change(url, { target: { value: 'https://generativelanguage.googleapis.com/v1beta' } })
  expect(screen.getByRole('alert')).toHaveTextContent('协议不匹配')
  expect(screen.getByRole('button', { name: '保存并连接' })).toBeDisabled()
  await user.click(grid.getByRole('button', { name: /GitHub Copilot/ }))
  expect(screen.getByLabelText('接入方式')).toBeDisabled()
  expect(screen.getByLabelText(/^GitHub OAuth/)).toHaveValue('')
})

it('keeps the selected Model Studio protocol, tenant and secret, including native generation', async () => {
  const { user, grid, protocol, choose, url, key, create } = await open()
  await user.click(grid.getByRole('button', { name: /通义千问/ }))
  expect(protocol).toHaveTextContent('OpenAI-compatible Chat')
  const origin = 'https://ws.cn-beijing.maas.aliyuncs.com'
  fireEvent.change(url, { target: { value: origin + '/compatible-mode/v1' } })
  await user.type(key, 'fixture')
  await choose('DashScope 原生协议')
  expect(url).toHaveValue(origin + '/api/v1')
  await choose('OpenAI Responses')
  expect(url).toHaveValue(origin + '/compatible-mode/v1')
  expect(screen.getByText(/不直接接收本地视频/)).toBeInTheDocument()
  await choose('OpenAI-compatible Chat')
  expect(screen.getByText(/不返回原生引用角标/)).toBeInTheDocument()
  await choose('DashScope 原生协议')
  await user.click(screen.getByRole('button', { name: '保存并连接' }))
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ provider_type: native, base_url: origin + '/api/v1', api_key: 'fixture' }))
})

it('recognizes native generation URLs only for an official endpoint and a compatible server', async () => {
  const { user, url, protocol } = await open()
  const root = 'https://dashscope-us.aliyuncs.com/api/v1'
  expect(suggestedModelType(root, catalog)).toBe(native)
  expect(suggestedModelType(root, catalog.filter(item => item.provider_type !== native))).not.toBe(native)
  await user.click(url)
  await user.paste(root + '/services/aigc/multimodal-generation/generation')
  expect(protocol).toHaveTextContent('DashScope 原生协议')
  expect(url).toHaveValue(root)
  expect(modelProtocolError('https://dashscope.aliyuncs.com.invalid/api/v1', native, catalog)).toBeTruthy()
  expect(providerSupportsBalance({ provider_type:native, base_url:root, capabilities:{balance_access_key_reference:'billing'} })).toBe(true)
})

it('parses a complete pasted endpoint without replacing a gateway prefix', async () => {
  const { user, url, protocol } = await open()
  await user.click(url)
  await user.paste('https://relay.invalid/AbC/v1/responses')
  expect(url).toHaveValue('https://relay.invalid/AbC/v1')
  expect(protocol).toHaveTextContent('OpenAI Responses')
})

it('defaults a fresh custom URL to its recognised adapter without replacing an explicit choice', async () => {
  const { choose, url, protocol, user, key, create } = await open()
  const set = (value: string) => fireEvent.change(url, { target: { value } })
  set('https://generativelanguage.googleapis.com/v1beta')
  expect(protocol).toHaveTextContent('Gemini GenerateContent')
  set('https://generativelanguage.googleapis.com/v1beta/openai/')
  expect(protocol).toHaveTextContent('OpenAI-compatible Chat')
  set('https://api.openai.com/v1')
  expect(protocol).toHaveTextContent('OpenAI Responses')
  await choose('OpenAI-compatible Chat')
  set('https://api.openai.com/v1/')
  expect(protocol).toHaveTextContent('OpenAI-compatible Chat')
  await user.type(key, 'fixture')
  await user.click(screen.getByRole('button', { name: '保存并连接' }))
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ provider_type: chat, base_url: 'https://api.openai.com/v1/' }))
})

it('keeps deployment menus compatible with older servers and displays the saved wire format', () => {
  const older = catalog.map(item => ({ ...item, model_protocols: undefined }))
  for (const [type, url] of [['ollama', local], ['ollama_cloud', cloud]]) {
    expect(modelProtocolOptions(older, type, type, url).map(item => item.provider_type)).toEqual([type])
    expect(modelProtocolOptions(catalog, type, type, url).map(item => item.provider_type)).toEqual(
      type === 'ollama' ? [type, responses, messages] : [chat, responses, messages, type])
    const saved = savedModelProtocol({ provider_type: type, capabilities: { model_protocol: responses } })
    expect(modelProtocolLabel(saved, new Map(catalog.map(item => [item.provider_type, item])))).toBe('OpenAI Responses')
    expect(suggestedModelType(url, catalog)).toBe(type)
  }
  expect(suggestedModelType(base, catalog)).toBe('qwen')
  expect(modelProtocolOptions(catalog, 'qwen', 'qwen', base).map(item => item.provider_type)).toEqual(['qwen', responses, native, messages])
  expect(modelProtocolOptions(catalog, responses, responses, 'https://api.openai.com/v1').map(item => item.provider_type)).toEqual([chat, responses])
  expect(suggestedModelType('https://api.openai.com.example/v1', catalog)).toBe(chat)
  expect(suggestedModelType('https://api.githubcopilot.com', catalog)).toBe(chat)
})

it.each([
  ['https://relay.invalid/v1/chat/completions', 'https://relay.invalid/v1', chat],
  ['https://relay.invalid/group/v1/messages', 'https://relay.invalid/group/v1', messages],
  ['https://dashscope.aliyuncs.com/apps/anthropic/v1/messages', 'https://dashscope.aliyuncs.com/apps/anthropic', messages],
  ['https://api.deepseek.com/anthropic/v1/messages', 'https://api.deepseek.com/anthropic', messages],
  ['https://relay.invalid/group/v1beta/models/m:generateContent', 'https://relay.invalid/group/v1beta', gemini],
])('splits only a complete generation endpoint: %s', (input, baseUrl, type) => {
  expect(pastedModelEndpoint(input, catalog)).toEqual({ baseUrl, type })
  expect(pastedModelEndpoint(baseUrl, catalog)).toBeNull()
})

it('keeps old catalogues, custom addresses and regional gateways independent of provider identity', () => {
  const older = catalog.filter(item => item.provider_type !== gemini)
  expect(modelProtocolOptions(older, chat, chat, '').map(item => item.provider_type)).toEqual([chat, responses, messages])
  expect(modelProtocolOptions(catalog, responses, 'qwen', base)[0].provider_type).toBe('qwen')
  expect(modelProtocolUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', messages, catalog)).toBe('https://dashscope-intl.aliyuncs.com/apps/anthropic')
  for (const url of ['https://relay.invalid/openai', 'https://api.openai.com.example/v1', 'https://tenant.invalid/Path/V1']) {
    expect(modelProtocolUrl(url, messages, catalog)).toBe(url)
  }
  expect(modelProtocolError('https://relay.invalid/openai', gemini, catalog)).toBeTruthy()
})
