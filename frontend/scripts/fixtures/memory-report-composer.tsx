import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { ArrowUp, ChevronDown, Mic } from 'lucide-react'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { TooltipProvider } from '@/components/ui/tooltip'
import { MemoryReportComposer } from '@/features/memory/components/memory-report-composer'
import { apiClient } from '@/api/client'
import { documentPreviewProviders } from '@/test/fixtures/document-model'
import '@/index.css'
import './memory-report-composer.css'

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
apiClient.get = (async (path: string) => {
  if (path === '/providers') return documentPreviewProviders
  if (path.includes('catalog')) return [{ provider_type: 'openai_compatible_chat', role: 'model' }]
  return []
}) as typeof apiClient.get
const auth = { workspaceId: 'memory-report-preview', userId: 'preview', authenticated: true } as AuthContextValue

function Report() {
  return <div className="memory-input-preview__report"><h3>本阶段复盘</h3><p>你正在学习数据结构与算法。接下来可以先梳理哈希表和树的核心概念，再结合练习巩固理解。</p><h3>接下来的重点</h3><p>继续掌握基本概念，结合例子验证理解，并及时记录学习偏好的变化。</p></div>
}
function Preview() {
  const [dark, setDark] = useState(false)
  const [narrow, setNarrow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [selection, setSelection] = useState(false)
  const [draft, setDraft] = useState('')
  const [model, setModel] = useState({ providerId: documentPreviewProviders[0].id, modelId: 'demo-model-a' })
  const [submitted, setSubmitted] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  return <main className="memory-input-preview">
    <header><h1>AI 学习报告输入框</h1><label><input type="checkbox" checked={dark} onChange={e => { setDark(e.target.checked); document.documentElement.classList.toggle('dark', e.target.checked) }} />深色</label><label><input type="checkbox" checked={narrow} onChange={e => setNarrow(e.target.checked)} />窄栏</label><label><input type="checkbox" checked={selection} onChange={e => setSelection(e.target.checked)} />选文纠正</label><label><input type="checkbox" checked={busy} onChange={e => setBusy(e.target.checked)} />整理中</label></header>
    <p className="memory-input-preview__notice">修改前为截图样式重建；修改后为实际组件。模型和报告均为测试数据，不更新真实记忆。</p>
    <div className={`memory-input-preview__comparison ${narrow ? 'is-narrow' : ''}`}>
      <section aria-label="修改前"><h2>修改前（重建）</h2><div className="memory-input-preview__panel"><Report /><div className="memory-input-preview__old"><textarea aria-label="修改前输入（重建）" placeholder="告诉 AI 导师需要记住、修改或忘记什么……" value={draft} readOnly /><span>demo-model-a <ChevronDown size={16} /></span><Mic size={19} /><ArrowUp size={20} /></div></div></section>
      <section aria-label="修改后"><h2>修改后（实际组件）</h2><div className="memory-input-preview__panel"><Report /><MemoryReportComposer
        busy={busy} draft={draft} inputRef={input} {...model} onDraftChange={setDraft} onModelChange={setModel}
        onSubmit={async text => { setSubmitted(text); setDraft(''); setSelection(false); return true }}
        onClearSelection={() => setSelection(false)} selection={selection ? { text: '你偏好长篇理论讲解', atomIds: ['preview-memory'] } : null}
      /></div></section>
    </div>
    {submitted ? <output aria-label="预览提交结果">已模拟提交：{submitted}</output> : null}
  </main>
}
const root = createRoot(document.getElementById('root')!)
root.render(<QueryClientProvider client={client}><MemoryRouter><AuthContext.Provider value={auth}><TooltipProvider><Preview /></TooltipProvider></AuthContext.Provider></MemoryRouter></QueryClientProvider>)
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount())
