import { tx } from '@/lib/i18n'
import type { Provider, ProviderTypeCatalogItem } from '@/types/providers'
import { deviceLogin } from './provider-options'
import { isKnownQuickEndpoint, normalizedQuickEndpoint, quickProtocol, roleQuickProviders, type QuickProtocol } from './provider-presets'

// The menu describes wire formats. The saved type still selects the adapter
// (authentication, discovery, thinking controls and hosted tools included).
const chat = 'openai_compatible_chat'
const native = 'dashscope_native'
const chatAdapters = [chat, 'qwen', 'ollama', 'deepseek_chat']
const genericFormats = [chat, 'openai_responses', 'anthropic_messages', 'gemini_native']

export function savedModelProtocol(provider: Pick<Provider, 'provider_type' | 'capabilities'>) {
  const format = provider.capabilities.model_protocol
  if (provider.provider_type === 'ollama_cloud' && format === chat) return format
  return ['ollama', 'ollama_cloud'].includes(provider.provider_type) && (format === 'openai_responses' || format === 'anthropic_messages')
    ? format : provider.provider_type
}

export function modelProtocolLabel(type: string, catalog: Map<string, ProviderTypeCatalogItem>) {
  if (chatAdapters.includes(type)) return catalog.get(chat)?.label || 'OpenAI-compatible Chat'
  if (type === 'ollama_cloud') return tx('Ollama 原生协议', 'Ollama native API')
  if (type === native) return tx('DashScope 原生协议', 'DashScope native API')
  return catalog.get(type)?.label ?? type
}

export function ollamaProtocol(catalog: ProviderTypeCatalogItem[], preferred: string, type: string) {
  if (!['ollama', 'ollama_cloud'].includes(preferred)) return undefined
  const formats = catalog.find(item => item.provider_type === preferred)?.model_protocols
  const protocol = type === 'ollama' ? chat : type
  return formats?.includes(protocol) ? protocol : undefined
}

function dashscopePaths(value: string) {
  if (!value) return
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return
    if (!/^(?:dashscope(?:-intl|-us)?|[\w.-]+\.maas)\.aliyuncs\.com$/.test(url.hostname)) return
    const openai = `${url.origin}/compatible-mode/v1`
    const anthropic = `${url.origin}/apps/anthropic`
    const dashscope = `${url.origin}/api/v1`
    if ([openai, anthropic, dashscope].includes(url.href.replace(/\/+$/, ''))) return { openai, responses: openai, anthropic, dashscope }
  } catch { /* The URL input validates incomplete drafts. */ }
}

export function modelProtocolOptions(catalog: ProviderTypeCatalogItem[], current: string, preferred: string, url: string) {
  const items = catalog.filter(item => item.role === 'model' && (item.create_allowed || item.provider_type === current))
  const byType = new Map(items.map(item => [item.provider_type, item]))
  const find = (type: string) => byType.get(type)
  if (deviceLogin(current)) return items.filter(item => item.provider_type === current)
  const preset = roleQuickProviders('model', catalog).find(item => isKnownQuickEndpoint(item, url))
  const chatType = [current, preferred, preset?.providerType, dashscopePaths(url) && 'qwen', chat]
    .find(type => type && chatAdapters.includes(type) && find(type))
  const formats = [...genericFormats]
  const paths = knownPaths(url, catalog)
  if (paths?.dashscope || current === native) formats.splice(2, 0, native)
  const deployment = ['ollama', 'ollama_cloud'].includes(preferred) ? find(preferred) : undefined
  if (deployment?.provider_type === 'ollama_cloud') formats.push('ollama_cloud')
  return formats.flatMap(format => {
    const item = find(format === chat ? chatType || chat : format)
    if (!item) return []
    // Keep an existing selection visible while its URL is being edited.
    if (paths && !paths[quickProtocol(format)] && item.provider_type !== current) return []
    // Older servers cannot persist a wire override without replacing the deployment.
    if (deployment && item.provider_type !== preferred && !ollamaProtocol(catalog, preferred, item.provider_type)) return []
    return [{ ...item, label: modelProtocolLabel(format, byType), description: '', requires_secret: deployment?.requires_secret ?? item.requires_secret }]
  })
}

// Only use an exact, recognised base URL as a default for a new custom connection.
// Existing connections and explicitly chosen formats always keep their selection.
export function suggestedModelType(url: string, catalog: ProviderTypeCatalogItem[]) {
  const preset = roleQuickProviders('model', catalog).find(item => !deviceLogin(item.providerType) && isKnownQuickEndpoint(item, url))
  const paths = dashscopePaths(url) ?? preset?.endpoints
  if (paths?.dashscope && normalizedQuickEndpoint(url) === paths.dashscope && catalog.some(item => item.create_allowed && item.provider_type === native)) return native
  if (paths?.anthropic && normalizedQuickEndpoint(url) === normalizedQuickEndpoint(paths.anthropic) && !['ollama', 'ollama_cloud'].includes(preset?.id ?? '')) {
    return catalog.some(item => item.create_allowed && item.provider_type === 'anthropic_messages') ? 'anthropic_messages' : chat
  }
  if (preset?.id === 'gemini' && normalizedQuickEndpoint(url) === normalizedQuickEndpoint(preset.endpoints?.openai ?? '')) return chat
  if (!preset && paths && catalog.some(item => item.create_allowed && item.provider_type === 'qwen')) return 'qwen'
  return preset?.providerType ?? chat
}

function knownPaths(url: string, catalog: ProviderTypeCatalogItem[]): Partial<Record<QuickProtocol, string>> | undefined {
  const regional = dashscopePaths(url)
  if (regional) return regional
  const preset = roleQuickProviders('model', catalog).find(item => isKnownQuickEndpoint(item, url))
  if (preset?.endpoints) return preset.endpoints
  if (preset?.id === 'anthropic') return { anthropic: preset.baseUrl }
}

export function modelProtocolUrl(url: string, nextType: string, catalog: ProviderTypeCatalogItem[]) {
  const target = knownPaths(url, catalog)?.[quickProtocol(nextType)]
  if (!target || normalizedQuickEndpoint(target) === normalizedQuickEndpoint(url)) return url
  // A protocol change must never move an API key to a different origin.
  return new URL(target).origin === new URL(url).origin ? target : url
}

export function pastedModelEndpoint(value: string, options: ProviderTypeCatalogItem[], catalog = options) {
  let parsed: URL
  try { parsed = new URL(value.trim()) } catch { return null }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return null
  const path = parsed.pathname.replace(/\/+$/, '')
  const root = path.replace(/\/services\/aigc\/(?:multimodal|text)-generation\/generation$/, '')
  if (root !== path && dashscopePaths(parsed.origin + root)?.dashscope === parsed.origin + root
    && catalog.some(item => item.create_allowed && item.provider_type === native)) return { type: native, baseUrl: parsed.origin + root }
  const match = path.match(/\/(chat\/completions|responses|v1\/messages|models\/[^/]+:(?:streamGenerateContent|generateContent))$/)
  if (!match) return null
  const protocol = match[1] === 'chat/completions' ? 'openai' : match[1] === 'responses' ? 'responses'
    : match[1] === 'v1/messages' ? 'anthropic' : 'gemini'
  const item = options.find(option => quickProtocol(option.provider_type) === protocol && !deviceLogin(option.provider_type))
  if (!item) return null
  // Anthropic accepts either the API root or /v1. Keep /v1 when switching
  // a compatible gateway back to Chat so its tenant prefix remains intact.
  let prefix = path.slice(0, match.index)
  if (protocol === 'anthropic' && !knownPaths(parsed.origin + prefix, options)?.anthropic) prefix += '/v1'
  return { type: item.provider_type, baseUrl: parsed.origin + prefix }
}

export function changedService(before: string, after: string) {
  if (!before || !after || before === after) return false
  try { return new URL(before).origin !== new URL(after).origin } catch { return true }
}

export function modelProtocolError(url: string, type: string, catalog: ProviderTypeCatalogItem[]) {
  if (!url || deviceLogin(type)) return null
  if (pastedModelEndpoint(url, catalog.filter(item => item.role === 'model'))) {
    return tx('请填写 Base URL，不要包含完整的模型调用路径。', 'Enter the base URL without the generation endpoint.')
  }
  const paths = knownPaths(url, catalog)
  if (type === native && !paths?.dashscope) return tx('请填写百炼官方或工作空间的 API 地址。', 'Enter a Model Studio or workspace API URL.')
  const expected = paths?.[quickProtocol(type)]
  if (paths && (!expected || normalizedQuickEndpoint(expected) !== normalizedQuickEndpoint(url))) {
    return tx('该地址与所选协议不匹配，请更换协议或填写对应的 Base URL。', 'Choose a matching protocol or enter its Base URL.')
  }
  if (type === 'gemini_native') {
    const parsed = new URL(url)
    if (parsed.username || parsed.password || /[?#]/.test(url) || /\/openai\/*$/.test(parsed.pathname)) {
      return tx('Gemini 原生接口地址不能包含 /openai 后缀、凭据或查询参数。', 'Remove the /openai suffix, credentials and query parameters from the native Gemini URL.')
    }
  }
  return null
}

export function modelProtocolNotice(url: string, type: string) {
  if (dashscopePaths(url)) {
    if (type === 'openai_responses') return tx('百炼 Responses 不直接接收本地视频。视觉模型可使用抽帧，原视频输入请选 Chat 或 DashScope 原生协议。', 'Model Studio Responses can use sampled frames with vision models. For direct local video, use Chat or DashScope native.')
    if (chatAdapters.includes(type)) return tx('百炼 Chat 联网不返回原生引用角标。需要角标时请选择支持该功能的 DashScope 原生模型。', 'For native search citations, select a supported DashScope native model.')
  }
  if (type === chat && /^https:\/\/api\.openai\.com(?:\/v1)?\/?$/i.test(url)) {
    return tx('部分 GPT 模型使用 Chat 工具时会关闭推理，或仅支持 Responses 工具调用。需要同时推理和调用工具时请选择 Responses。', 'Some GPT models disable reasoning with Chat tools or require Responses. Choose Responses to use reasoning and tools together.')
  }
  return null
}
