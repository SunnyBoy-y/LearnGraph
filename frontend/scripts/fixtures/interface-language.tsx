import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Moon } from 'lucide-react'
import { applyLocale, useI18n } from '@/lib/i18n'
import { NewChatSuggestions } from '@/features/chat/new-chat-welcome'
import { NEW_CHAT_EXAMPLE_PROMPTS } from '@/features/chat/new-chat-examples'
import { ChatGoalPanel } from '@/features/chat/chat-goal-panel'
import { ResponseModeSelector } from '@/components/chat/generation-config/response-mode-selector'
import { ReasoningSummaryRow } from '@/components/chat/reasoning-summary-row'
import { TurnErrorNotice } from '@/components/chat/turn-error-notice'
import type { ResponseMode } from '@/lib/session-composer-prefs'
import '@/index.css'
import '@/features/chat/new-chat-welcome.css'

applyLocale('en-US')
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const goal = {
  id: 'preview-goal', objective: 'Explore context windows', status: 'paused' as const,
  rounds_used: 3, max_rounds: null, summary: 'Compare the key trade-offs using verified evidence.',
  last_message_id: null, updated_at: '2026-12-11T12:00:00Z',
}

function Preview() {
  const { locale, setPreference, tx } = useI18n()
  const [mode, setMode] = useState<ResponseMode>('agentic')
  const [dark, setDark] = useState(false)
  const [selected, setSelected] = useState('')
  const [retries, setRetries] = useState(0)
  return <div style={{ minHeight: '100dvh', background: 'var(--background)', color: 'var(--foreground)' }}>
    <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, padding: 16, borderBottom: '1px solid var(--border)' }}>
      <strong>LearnGraph</strong><span style={{ fontSize: 12, color: 'var(--muted-foreground)' }}>Actual-component preview · No live AI calls</span>
      <select aria-label="Interface language" value={locale} onChange={event => setPreference(event.target.value as 'en-US' | 'zh-CN')} style={{ marginLeft: 'auto', border: '1px solid var(--border)', padding: '4px 8px', borderRadius: 4 }}>
        <option value="en-US">English</option><option value="zh-CN">Chinese</option>
      </select>
      <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}><Moon size={14}/><input aria-label="Dark theme" type="checkbox" checked={dark} onChange={event => { setDark(event.target.checked); document.documentElement.classList.toggle('dark', event.target.checked) }}/>Dark</label>
    </header>
    <main style={{ maxWidth: 760, margin: '0 auto', padding: '24px 16px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 24 }}>
      <section data-ui-surface="suggestions"><NewChatSuggestions prompts={NEW_CHAT_EXAMPLE_PROMPTS} pending={false} disabled={false} onSelect={setSelected} onRefresh={() => setSelected('')}/></section>
      <section data-ui-surface="modes"><ResponseModeSelector variant="inline" value={mode} onChange={setMode} supportsAgent hasThinkingModes/></section>
      <section data-ui-surface="task"><ChatGoalPanel workspaceId="preview" sessionId="preview" goal={goal} readOnly/></section>
      <section><ReasoningSummaryRow part={{ id: 'reasoning', type: 'reasoning', status: 'completed', content: '这是已有的 AI 中文正文，不应被界面翻译覆盖。' }} streaming={false}/></section>
      <section data-ui-surface="error"><TurnErrorNotice error={{ kind: 'timeout', code: 'provider_timeout', message: 'Preview timeout' }} onRetry={() => setRetries(value => value + 1)} onOpenProviderSettings={() => setSelected('Settings')}/></section>
      <div data-ui-surface="composer"><label htmlFor="draft" style={{ fontSize: 12 }}>{tx('输入消息', 'Message')}</label><textarea id="draft" aria-label={tx('输入消息', 'Message')} value={selected} onChange={event => setSelected(event.target.value)} placeholder={tx('输入消息…', 'Enter a message…')} style={{ display: 'block', width: '100%', resize: 'vertical', minHeight: 72, marginTop: 6, padding: 12, border: '1px solid var(--border)', borderRadius: 8 }}/></div>
      <output data-testid="retries" style={{ fontSize: 12 }}>Retries: {retries}</output>
    </main>
  </div>
}

createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><Preview/></QueryClientProvider>)
