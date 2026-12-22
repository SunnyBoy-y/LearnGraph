import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { TooltipProvider } from '@/components/ui/tooltip'
import { TeachBackRail } from '@/features/chat/teach-back/teach-back-rail'
import { RailConversationComposer, RailConversationMessage } from '@/features/chat/rail-conversation'
import { apiClient } from '@/api/client'
import type { Message, Session } from '@/types/sessions'
import '@/index.css'
import '@/styles/winter.css'
import { WinterView } from '@/components/chat/winter-view'

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
const session = { id: 'demo', status: 'active', model_snapshot: {} } as Session
const user = { workspaceId: 'preview', userId: 'preview', authenticated: true } as AuthContextValue
const params = new URLSearchParams(location.search)
const mockTopics = ['自注意力机制', '多头注意力', '位置编码']
const state = {
  revision: 1,
  topics: mockTopics.map((title, i) => ({ id: String(i), title, attempt: 0, hint_level: 0, status: 'new' })),
  active_topic_id: '0',
  summary: '从这节课里整理出了三个知识点。',
  file_ids: [],
}
const messages: Message[] = []
function add(role: string, content: string, event: string, extra = {}) {
  const topic = state.topics.find((t) => t.id === state.active_topic_id)!
  const meta = { topic_id: topic.id, attempt_id: `${topic.id}-${topic.attempt}`, event, ...extra }
  const id = crypto.randomUUID()
  messages.push({
    id,
    role,
    content,
    provider_trace: {},
    status: 'completed',
    parts: [{ id, type: 'text', status: 'completed', content, data: { teach_back: meta } }],
  } as Message)
}
function begin() {
  const t = state.topics.find((t) => t.id === state.active_topic_id)!
  Object.assign(t, {
    attempt: t.attempt + 1,
    attempt_id: `${t.id}-${t.attempt + 1}`,
    hint_level: 0,
    answers: 0,
    suggest: false,
    status: 'explaining',
  })
  add(
    'assistant',
    t.id === '0'
      ? '你刚才举的“苹果”那个例子，同一个词在两句话里，为什么会关注不同的词？'
      : t.id === '1'
        ? '两个注意力头会给同一个词完全相同的权重吗？'
        : '把句子中的词打乱后，模型靠什么区分它们的顺序？',
    'question',
    {
      citations: [
        params.has('pdf')
          ? {
              key: 'example',
              label: 'Attention.pdf · 第1页',
              kind: 'page',
              file_id: 'notes',
              page: 1,
              effect: params.get('pdf'),
            }
          : { key: 'example', label: '课堂笔记.md', kind: 'quote', file_id: 'notes' },
      ],
    },
  )
}
begin()
add('user', '每个词都会根据相关程度，给不同的词分配不同的权重。', 'explain')
add('assistant', '那算出权重以后，具体把什么加在一起呢？', 'question')
add('user', '我记得是把各个词的 K 加权求和。', 'explain')
Object.assign(state.topics[0], { answers: 2, suggest: true })
const snapshot = () => structuredClone({ state, messages })
apiClient.get = (async (path: string) => {
  if (path.endsWith('teach-back')) return snapshot()
  if (path.includes('/material/'))
    return {
      excerpt: params.has('pdf') ? 'Attention' : '小林吃了一个苹果。\n小林买了一部苹果手机。',
      before: '',
      after: '',
      line: 1,
    }
  if (path === '/providers')
    return [
      {
        id: 'example',
        enabled: true,
        remote_capability: true,
        provider_type: 'openai_compatible_chat',
        display_name: '示例',
        capabilities: { default_model: 'Demo' },
      },
    ]
  if (path.endsWith('/models'))
    return {
      provider_id: 'example',
      status: 'ok',
      models: [{ id: 'Demo', enabled: true, remote: true, roles: ['llm'] }],
    }
  return []
}) as typeof apiClient.get
const simulate = async (_path: string, body: Record<string, any>) => {
  await new Promise((r) => setTimeout(r, body.action === 'finish' ? 850 : 300))
  if (body.items)
    state.topics = body.items.map((item: { id: string; title: string }) => ({
      id: crypto.randomUUID(),
      attempt: 0,
      hint_level: 0,
      ...state.topics.find((t) => t.id === item.id),
      ...item,
    }))
  if (body.topic_id) state.active_topic_id = body.topic_id
  const t = state.topics.find((t) => t.id === state.active_topic_id)
  if (t && body.action) {
    if (!t.attempt || ['retry', 'rephrase'].includes(body.action)) begin()
    if (body.action === 'hint')
      add(
        'assistant',
        ['想想查字典时，索引和释义有什么区别？', 'Q 和 K 是如何配对的？', '先算权重，再想想还需要汇总哪种信息。'][
          t.hint_level++
        ],
        'hint',
      )
    if (body.action === 'explain') {
      add('user', body.content, 'explain')
      add('assistant', '你可以举一个例子吗？', 'question')
      Object.assign(t, { answers: 1, suggest: true })
    }
    if (body.action === 'finish') {
      const marks = messages
        .filter((m) => m.role === 'user')
        .flatMap((m) =>
          ['根据相关程度，给不同的词分配不同的权重', '把各个词的 K 加权求和']
            .map((quote, i) => ({
              message_id: m.id,
              start: m.content.indexOf(quote),
              end: m.content.indexOf(quote) + quote.length,
              quote,
              type: i ? 'incorrect' : 'correct',
              explanation: i ? '应当汇总 V。' : '不同的词得到不同权重。',
            }))
            .filter((a) => a.start >= 0),
        )
      add(
        'assistant',
        '你讲清了为什么权重有大有小。最后一步，K 用来和 Q 做匹配，真正加权求和的是 V。',
        'evaluation',
        {
          report: {
            points: ['用 Q 与 K 的匹配程度计算注意力权重。', '用权重对 V 进行加权求和。'],
            annotations: marks,
            score: 78,
            missing: ['V 里装的是什么信息？'],
            comments: [],
            turns: 2,
            hints: t.hint_level,
            suggestion: '试着用查字典的过程解释 Q、K、V。',
          },
        },
      )
      Object.assign(t, { last_score: 78, status: 'evaluated', suggest: false })
    }
  }
  state.revision++
  return snapshot()
}
apiClient.post = simulate as typeof apiClient.post
apiClient.postSse = async function* (path: string, body: Record<string, any>) {
  const event = (type: string, value: unknown) => ({ event: 'teach_back', rawData: '', data: { type, value } })
  const process = [
    { kind: 'step', text: '读取当前知识点与讲解记录' },
    { kind: 'step', text: body.action === 'finish' ? '核对讲解与采分点' : '准备题目' },
  ]
  yield event('step', process[0].text)
  await new Promise((r) => setTimeout(r, 350))
  yield event('step', process[1].text)
  const old = messages.length
  await simulate(path, body)
  const m = messages.at(-1)!
  if (messages.length > old) {
    Object.assign(m.parts[0].data!.teach_back as object, { process, duration: 1 })
    for (const ch of m.content) {
      yield event('text', ch)
      await new Promise((r) => setTimeout(r, 30))
    }
  }
  yield event('snapshot', snapshot())
} as typeof apiClient.postSse
apiClient.patch = simulate as typeof apiClient.patch
apiClient.upload = (async () => {
  throw Error('请在应用内上传真实资料')
}) as typeof apiClient.upload
if (params.has('dark')) document.documentElement.classList.add('dark')
const before = params.has('before')
const winter = params.has('winter')
if(winter) document.documentElement.setAttribute('data-winter','')
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}>
    <MemoryRouter>
      <AuthContext.Provider value={user}>
        <TooltipProvider>
          <main style={{ display:'block',position:'relative',isolation:'isolate',padding: '12px 0', minHeight: '100dvh', background: winter?'var(--winter-paper)':'var(--muted)' }}>
            {winter&&<WinterView welcome/>}
            <div style={{ width:'fit-content', margin: '0 auto 8px', fontSize: 13, paddingInline: 8,background:'var(--winter-glass)' }}>
              LearnGraph · {before ? '原侧聊（重建）' : '换我来讲（实际组件）'} · 示例数据
            </div>
            <section
              className="chat-canvas-page"
              style={{
                margin: winter?'0 auto 0 max(calc(57.5% - 220px), 5%)':'auto',
                width: '100%',
                maxWidth: winter?'min(440px, 90%)':440,
                height: 'calc(100dvh - 54px)',
                background: 'var(--background)',
              }}
            >
              {before ? (
                <div style={{ height: '100%', display: 'flex', flexDirection: 'column', padding: 16 }}>
                  <b>侧边对话</b>
                  <div style={{ flex: 1, overflow: 'auto' }}>
                    {messages.map((m) => (
                      <RailConversationMessage key={m.id} message={m} />
                    ))}
                  </div>
                  <RailConversationComposer
                    value=""
                    onChange={() => {}}
                    onSubmit={() => {}}
                    busy={false}
                    label="侧边会话输入"
                    placeholder="输入消息…"
                    sendLabel="发送"
                  />
                </div>
              ) : (
                <TeachBackRail workspaceId="preview" session={session} />
              )}
            </section>
          </main>
        </TooltipProvider>
      </AuthContext.Provider>
    </MemoryRouter>
  </QueryClientProvider>,
)
