import { useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { Bot, Check, ChevronDown, ChevronRight, FileText, MessageSquare, Moon, Network, Paperclip, RotateCcw, Settings2, Sun, X } from 'lucide-react'
import { apiClient } from '@/api/client'
import type { ACPAgent, ACPSessionBinding } from '@/api/acp'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { ProvidersPage } from '@/features/settings/provider-pages'
import { GenerationConfigMenu } from '@/components/chat/generation-config'
import { useACPSession } from '@/features/acp/use-acp-session'
import { ACPSessionBar } from '@/features/acp/acp-session-bar'
import { ACPPermissionBanner } from '@/features/acp/acp-permission-banner'
import { ACPSlashMenu } from '@/features/acp/acp-slash-menu'
import { ACPToolContent } from '@/features/acp/acp-tool-content'
import { buildACPComposerRequest } from '@/features/acp/acp-composer-request'
import { RailConversationComposer, RailConversationMessage } from '@/features/chat/rail-conversation'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import type { Message } from '@/types/sessions'
import '@/index.css'
import './acp-integration.css'

const workspaceId = 'acp-preview'
const sessionId = 'acp-learning-session'
const storageKey = 'learngraph:acp-pr30-preview:v1'
const timestamp = '2026-12-21T12:00:00Z'
const initialAgent: ACPAgent = {
  id: 'preview-agy', workspace_id: workspaceId, agent_key: 'agy',
  display_name: 'Antigravity CLI (agy)', transport: 'stdio', command: ['agy'], args: ['acp', '--stdio'],
  env_keys: [], default_cwd: 'C:/Projects/LearnGraph', enabled: true,
  inject_learngraph_mcp: true, passthrough_external_mcp: false,
  launch_status: 'approved', launch_spec_hash: 'preview', launch_approved_by: null, launch_approved_at: null,
  capabilities_json: { agent_info: { name: 'Antigravity ACP Server', version: '1.6.1' },
    agent_capabilities: { loadSession: true, mcpCapabilities: { http: true } } },
  last_error: null, last_probed_at: null, created_at: timestamp, updated_at: timestamp,
}
const initialBinding: ACPSessionBinding = {
  id: 'preview-binding', workspace_id: workspaceId, chat_session_id: sessionId,
  acp_agent_id: initialAgent.id, external_session_id: 'preview-external', cwd: 'C:/Projects/LearnGraph',
  current_mode: 'default', current_model: 'preview-balanced', status: 'active',
  modes_json: {}, models_json: {},
  config_options_json: [
    { id: 'model', name: '模型', type: 'select', currentValue: 'preview-balanced', options: [
      { value: 'preview-balanced', name: 'Balanced · 示例模型' }, { value: 'preview-fast', name: 'Fast · 示例模型' }] },
    { id: 'mode', name: '模式', type: 'select', currentValue: 'default', options: [
      { value: 'default', name: '默认模式' }, { value: 'plan', name: '规划模式' }] },
    { id: 'thought_level', name: '思考深度', type: 'select', currentValue: 'medium', options: [
      { value: 'low', name: '简洁' }, { value: 'medium', name: '适中' }, { value: 'high', name: '深入' }] },
  ],
  available_commands_json: [
    { name: 'compact', description: '压缩当前会话上下文' },
    { name: 'plan', description: '先规划学习步骤' },
    { name: 'help', description: '查看代理支持的命令' },
  ],
  usage_json: { used: 24000, size: 128000 }, created_at: timestamp, updated_at: timestamp,
}
interface PreviewState { agents: ACPAgent[]; binding: ACPSessionBinding | null }
function freshState(): PreviewState { return structuredClone({ agents: [initialAgent], binding: initialBinding }) }
function restore(): PreviewState {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) || 'null')
    if (value && Array.isArray(value.agents) && 'binding' in value) return value
  } catch { /* Use the initial preview data. */ }
  return freshState()
}
let state = restore()
function save() { localStorage.setItem(storageKey, JSON.stringify(state)) }
function copy<T>(value: unknown) { return structuredClone(value) as T }
function agentFor(path: string) { return state.agents.find(agent => path.includes('/agents/' + agent.id)) }
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
const permissionWaiters = new Map<string, () => void>()
const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); reject(new DOMException('Stopped', 'AbortError')) }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
})

// Preview-only responses. Production API functions and UI components are reused.
apiClient.get = async function<T>(path: string): Promise<T> {
  if (path === '/acp/agents') return copy<T>(state.agents)
  if (path.startsWith('/acp/agents/') && path.endsWith('/models')) {
    const agent = agentFor(path)!
    const models = initialBinding.config_options_json.find(option => option.id === 'model')!.options!.map(option => ({ id: option.value, name: option.name }))
    agent.capabilities_json.session_models = { models, current_model: 'preview-balanced' }
    save(); return copy<T>({ agent_id: agent.id, current_model: 'preview-balanced', models })
  }
  if (path.startsWith('/acp/sessions/')) return copy<T>(state.binding)
  if (path === '/providers/catalog') return copy<T>([{ provider_type: 'openai_compatible_chat', role: 'model', label: 'OpenAI 兼容',
    description: '示例 API 接入', requires_base_url: true, requires_secret: true, supports_model_discovery: true,
    supports_probe: true, create_allowed: true, default_base_url: null, is_free: false }])
  if (path === '/providers/secret-store/status') return copy<T>({ available: true, provider: 'environment', status: 'ready' })
  if (path === '/providers/host-bridge/status') return copy<T>({ enabled: false, reachable: false, guidance: [] })
  if (path === '/providers') return copy<T>([])
  if (path === '/settings') return copy<T>([])
  if (path.includes('/models')) return copy<T>({ status: 'ok', models: [] })
  if (path.startsWith('/stickers')) return copy<T>({ candidates: [], assets: [], packs: [], total: 0 })
  return copy<T>([])
}
apiClient.post = async function<T, B = unknown>(path: string, body?: B): Promise<T> {
  const payload = (body || {}) as Record<string, unknown>
  if (path === '/acp/agents/detect-local') return copy<T>([{ agent_key: 'agy', display_name: initialAgent.display_name,
    command: ['agy'], args: ['acp', '--stdio'], executable_path: 'C:/Tools/agy.exe', transport: 'stdio' }])
  if (path === '/acp/agents') {
    const agent = { ...copy<ACPAgent>(initialAgent), ...payload, id: crypto.randomUUID(), launch_status: 'unapproved' } as ACPAgent
    state.agents.push(agent); save(); return copy<T>(agent)
  }
  const agent = agentFor(path)
  if (agent && path.endsWith('/approve')) { agent.launch_status = 'approved'; save(); return copy<T>(agent) }
  if (agent && path.endsWith('/revoke')) { agent.launch_status = 'revoked'; save(); return copy<T>(agent) }
  if (agent && path.endsWith('/probe')) return copy<T>({ protocol_version: 1,
    agent_info: agent.capabilities_json.agent_info, agent_capabilities: agent.capabilities_json.agent_capabilities, auth_methods: [] })
  if (path.endsWith('/attach')) {
    await delay(450)
    state.binding = { ...copy<ACPSessionBinding>(state.binding || initialBinding), acp_agent_id: String(payload.agent_id), cwd: String(payload.cwd || state.binding?.cwd || initialBinding.cwd) }
    save(); return copy<T>(state.binding)
  }
  if (path.includes('/permissions/')) {
    const id = path.split('/').at(-1)!
    permissionWaiters.get(id)?.(); permissionWaiters.delete(id)
    return copy<T>({ request_id: id, resolved: true })
  }
  if (path.endsWith('/cancel')) return copy<T>({ cancelled: true })
  return copy<T>({})
}
apiClient.patch = async function<T, B = unknown>(path: string, body?: B): Promise<T> {
  const payload = (body || {}) as Record<string, unknown>
  const agent = agentFor(path)
  if (agent) { Object.assign(agent, payload); save(); return copy<T>(agent) }
  if (path.endsWith('/config') && state.binding) {
    state.binding.config_options_json = state.binding.config_options_json.map(option =>
      option.id === payload.config_id ? { ...option, currentValue: String(payload.value) } : option)
    if (payload.config_id === 'model') state.binding.current_model = String(payload.value)
    save(); return copy<T>(state.binding)
  }
  return copy<T>({})
}
apiClient.delete = async function<T>(path: string): Promise<T> {
  if (path.startsWith('/acp/agents/')) state.agents = state.agents.filter(agent => !path.endsWith('/' + agent.id))
  else if (path.startsWith('/acp/sessions/')) state.binding = null
  save(); return undefined as T
}
apiClient.postSse = (async function* (_path, payload, options = {}) {
  const id = crypto.randomUUID()
  const message = String((payload as { content?: string }).content || '')
  const event = (data: Record<string, unknown>) => ({ event: String(data.type), data })
  yield event({ type: 'message.started', message_id: id, session_id: sessionId })
  if (message.includes('审批')) {
    const requestId = crypto.randomUUID()
    let resolved = false
    permissionWaiters.set(requestId, () => { resolved = true })
    yield event({ type: 'acp.permission_request', request_id: requestId,
      tool_call: { title: '更新 notes/注意力机制.md', kind: 'edit' }, options: [
        { optionId: 'allow_once', kind: 'allow_once', name: '允许本次' },
        { optionId: 'reject_once', kind: 'reject_once', name: '拒绝' },
      ] })
    try { while (!resolved) await delay(100, options.signal) }
    finally { permissionWaiters.delete(requestId) }
  }
  const response = '可以。我们先从自注意力机制开始：每个词会根据上下文为其他词分配权重，再对信息进行加权汇总。\n\n下一步：试着用自己的话解释 Q、K、V 分别承担什么角色。'
  const partId = id + '-text'
  let text = ''
  for (const chunk of response.match(/.{1,5}|\n/g) || []) {
    await delay(100, options.signal)
    text += chunk
    yield event({ type: 'part.updated', message_id: id, part: {
      id: partId, type: 'text', status: 'streaming', content: text, sequence: 0, data: {},
    } })
  }
  yield event({ type: 'message.completed', message_id: id, status: 'completed', parts: [
    { id: partId, type: 'text', status: 'completed', content: text, sequence: 0, data: {} },
  ] })
}) as typeof apiClient.postSse

function message(role: 'user' | 'assistant', content: string): Message {
  const id = crypto.randomUUID()
  return { id, workspace_id: workspaceId, session_id: sessionId, parent_message_id: null,
    role, version: 1, status: 'completed', content,
    parts: [{ id: id + '-text', type: 'text', status: 'completed', content, sequence: 0, data: {} }],
    provider_trace: { transport: 'acp' }, created_at: timestamp }
}
const initialMessages = [
  message('user', '我想学懂注意力机制，帮我规划一个由浅入深的学习路线。'),
  message('assistant', '可以。我们从词向量与相似度开始，再进入自注意力和多头注意力。我整理了下面这条学习路线，并准备了笔记修改预览。'),
]
const auth = { workspaceId, userId: 'preview-user', authenticated: true, username: '预览',
  effectivePermissions: ['workspace.read', 'workspace.write', 'workspace.manage'],
  isSystemAdmin: false, workspaceName: '学习工作区' } as AuthContextValue

function ConversationPreview() {
  const [messages, setMessages] = useState(() => copy<Message[]>(initialMessages))
  const [draft, setDraft] = useState('')
  const [attachment, setAttachment] = useState(false)
  const [notice, setNotice] = useState('')
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const acp = useACPSession({ workspaceId, sessionId, ensureSessionId: async () => sessionId,
    setLocalMessages: setMessages })
  const send = async (override?: string) => {
    const content = override ?? draft
    if (!acp.isActive) { setNotice('当前选择了示例 API 模型。可以刷新检查模型选择已保存，或在同一模型菜单中选择 ACP 模型。'); return false }
    const request = buildACPComposerRequest({ text: content, fileCount: attachment ? 1 : 0 })
    if (!request.ok) { setNotice(request.message); return false }
    setNotice(''); setDraft('')
    return acp.sendPrompt(request.content)
  }
  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-10">
      <div className="mx-auto max-w-3xl space-y-5">
        {messages.map(item => <RailConversationMessage key={item.id} message={item} interactive={false} />)}
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-medium"><Network className="size-4 text-primary" />注意力机制 · 学习路线<Badge variant="outline" className="ml-auto">示例图谱</Badge></div>
          <div className="grid gap-2 text-sm sm:grid-cols-3">
            {['01 词向量与相似度', '02 自注意力 Q / K / V', '03 多头注意力'].map(title => <div className="rounded-lg bg-muted/55 px-3 py-3" key={title}>{title}</div>)}
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="mb-3 flex items-center gap-2 text-xs font-medium text-muted-foreground"><Check className="size-3.5" />工具结果示例 · 笔记变更与终端输出</div>
          <ACPToolContent data={{ locations: [{ path: 'notes/注意力机制.md', line: 8 }], content: [
            { type: 'diff', path: 'notes/注意力机制.md', oldText: '下一步：阅读完整论文', newText: '下一步：用例子解释 Q、K、V，再阅读论文第 3 节' },
            { type: 'terminal', terminalId: 'preview-terminal', output: '已整理 3 个学习阶段 · 等待确认笔记变更' },
          ] }} />
        </div>
      </div>
    </div>
    <div className="border-t border-border/60 bg-background px-4 pb-5 pt-3 sm:px-10">
      <div className="mx-auto max-w-3xl">
        <div className="mb-3 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => void send('请先审批，再更新学习笔记。')} disabled={acp.isStreaming}>演示工具审批</Button>
          <Button size="sm" variant="outline" onClick={() => setDraft('/')} disabled={acp.isStreaming}>查看斜杠命令</Button>
          <Button size="sm" variant="ghost" onClick={() => { setAttachment(true); setDraft('请结合这个附件解释注意力机制'); setNotice('') }} disabled={acp.isStreaming}><Paperclip className="mr-1 size-3.5" />验证附件保留</Button>
        </div>
        {attachment && <div className="mb-2 inline-flex items-center gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-xs" data-testid="preview-attachment"><FileText className="size-3.5" />学习笔记.pdf<Button variant="ghost" size="icon-sm" aria-label="移除预览附件" onClick={() => setAttachment(false)}><X className="size-3" /></Button></div>}
        {notice && <p role="status" className="mb-2 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-950 dark:bg-amber-950/30 dark:text-amber-200">{notice}</p>}
        <ACPPermissionBanner permissions={acp.pendingPermissions} onResolve={acp.resolvePermission} />
        <ACPSlashMenu query={draft} commands={acp.binding?.available_commands_json || []} onSelect={name => setDraft('/' + name + ' ')} />
        {acp.attaching || acp.detaching ? <p role="status" className="mb-2 text-xs text-muted-foreground">正在切换模型…</p> : null}
        {acp.error ? <p role="alert" className="mb-2 text-xs text-destructive">{acp.error}</p> : null}
        <RailConversationComposer workspaceId={workspaceId} value={draft} onChange={setDraft}
          onSubmit={send} onStop={() => void acp.cancel()} busy={acp.isStreaming}
          label="ACP 预览输入" placeholder={acp.isActive ? '向所选模型提问，或输入 / 查看命令…' : '当前使用示例 API 模型'}
          sendLabel="发送预览消息" stopLabel="停止预览生成" hasAttachments={attachment}
          controls={<GenerationConfigMenu open={modelMenuOpen} onOpenChange={setModelMenuOpen}
            layout="inline" modelOnly={acp.isActive} title="模型与生成设置"
            groups={[{ id: 'preview-api', label: 'API 接入 · 示例', models: [{ id: 'example-api-model', label: '示例 API 模型' }] }, ...acp.modelGroups]}
            providerId={acp.binding ? 'acp:' + acp.binding.acp_agent_id : 'preview-api'}
            modelId={acp.isActive ? acp.selectedModelId : 'example-api-model'}
            responseMode="fast" thinkingMode="off" thinkingModes={[]} supportsAgent={false}
            onModelChange={(providerId, modelId) => { void (async () => {
              if (providerId.startsWith('acp:')) await acp.selectModel(providerId.slice(4), modelId)
              else if (acp.isActive) await acp.detach()
            })() }}
            onModeChange={() => {}} onThinkingChange={() => {}}
            onManageModels={() => { setModelMenuOpen(false); window.dispatchEvent(new Event('acp-preview:settings')) }}
            trigger={<Button type="button" variant="ghost" size="sm" aria-label="选择模型" disabled={acp.attaching || acp.detaching || acp.isStreaming}>
              <span className="max-w-36 truncate">{acp.isActive ? acp.modelGroups.flatMap(group => group.models).find(model => model.id === acp.selectedModelId)?.label || acp.selectedModelId : '示例 API 模型'}</span><ChevronDown className="ml-1 size-3.5" />
            </Button>}
            extraContent={acp.isActive ? <ACPSessionBar agents={acp.approvedAgents} binding={acp.binding}
              showEngine={false} showModel={false} isStreaming={acp.isStreaming} attaching={acp.attaching}
              error={null} onSelectAgent={() => {}} onDetach={() => {}}
              onUpdateConfig={patch => void acp.updateConfig(patch)}
              onChangeCwd={cwd => { if (acp.binding) void acp.attach(acp.binding.acp_agent_id, cwd) }}
              onCancel={() => void acp.cancel()} /> : undefined}
          />} />
        <p className="mt-2 text-center text-[11px] text-muted-foreground">交互使用示例数据，不会启动本机代理或修改真实学习资料。</p>
      </div>
    </div>
  </div>
}

function Preview() {
  const [tab, setTab] = useState<'chat' | 'settings'>('chat')
  const [dark, setDark] = useState(false)
  useEffect(() => {
    const open = () => setTab('settings')
    window.addEventListener('acp-preview:settings', open)
    return () => window.removeEventListener('acp-preview:settings', open)
  }, [])
  return <div className={(dark ? 'dark ' : '') + 'acp-preview h-dvh bg-background text-foreground'}>
    <div className="flex h-full">
      <aside className="hidden w-56 shrink-0 flex-col border-r border-border bg-muted/25 px-3 py-5 md:flex">
        <div className="mb-9 flex items-center gap-2.5 px-3 text-base font-semibold"><div className="rounded-lg bg-primary p-1.5 text-primary-foreground"><Network className="size-4" /></div>LearnGraph</div>
        <div className="mb-2 px-3 text-[11px] text-muted-foreground">学习工作区</div>
        <Button variant={tab === 'chat' ? 'secondary' : 'ghost'} className="justify-start" onClick={() => setTab('chat')}><MessageSquare className="mr-2 size-4" />注意力机制学习</Button>
        <Button variant={tab === 'settings' ? 'secondary' : 'ghost'} className="mt-1 justify-start" onClick={() => setTab('settings')}><Settings2 className="mr-2 size-4" />模型配置</Button>
        <div className="mt-auto space-y-3 px-3 text-xs text-muted-foreground"><Badge variant="outline">PR #30 · 本地预览</Badge><p className="leading-5">真实组件 · 示例数据<br />模型选择和设置仅保存在此预览中。</p></div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex min-h-16 shrink-0 items-center gap-2 border-b border-border px-4 sm:px-7">
          <Bot className="size-4 text-muted-foreground" /><span className="text-sm font-medium">ACP 接入预览</span><ChevronRight className="size-3.5 text-muted-foreground" /><span className="text-xs text-muted-foreground">{tab === 'chat' ? '学习会话' : '模型与服务'}</span>
          <div className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="icon-sm" aria-label="重置预览" onClick={() => { state = freshState(); save(); client.clear(); location.reload() }}><RotateCcw className="size-3.5" /></Button>
            <Button variant="ghost" size="icon-sm" aria-label="切换预览主题" onClick={() => setDark(value => !value)}>{dark ? <Sun className="size-4" /> : <Moon className="size-4" />}</Button>
          </div>
        </header>
        <nav className="flex gap-1 border-b border-border px-4 py-2 md:hidden"><Button size="sm" variant={tab === 'chat' ? 'secondary' : 'ghost'} onClick={() => setTab('chat')}>学习会话</Button><Button size="sm" variant={tab === 'settings' ? 'secondary' : 'ghost'} onClick={() => setTab('settings')}>模型配置</Button></nav>
        {tab === 'chat' ? <ConversationPreview /> : <div className="flex-1 overflow-y-auto p-5 sm:p-10"><div className="mx-auto max-w-4xl"><h1 className="mb-1 text-xl font-semibold">模型与服务</h1><p className="mb-7 text-sm text-muted-foreground">API 与 ACP 统一配置，在对话中直接选择模型。</p><ProvidersPage embedded /></div></div>}
      </main>
    </div>
  </div>
}

const root = (import.meta.hot?.data.root as Root | undefined) || createRoot(document.getElementById('root')!)
if (import.meta.hot) import.meta.hot.data.root = root
root.render(
  <QueryClientProvider client={client}><AuthContext.Provider value={auth}><MemoryRouter><TooltipProvider><Preview /></TooltipProvider></MemoryRouter></AuthContext.Provider></QueryClientProvider>,
)
