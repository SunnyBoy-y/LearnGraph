import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { GenerationConfigMenu } from '@/components/chat/generation-config/generation-config-menu'
import { DictationBar } from '@/components/chat/dictation-bar'
import { DictationFinishing, DictationOptions } from '@/components/chat/dictation-options'
import { VoiceSessionDetails } from '@/features/voice/voice-session-details'
import { VoiceActivityIndicator } from '@/features/voice/voice-activity-indicator'
import { voiceStatusText } from '@/features/voice/voice-status'
import { setLocalePreference } from '@/lib/i18n'
import type { ResponseMode, ThinkingMode } from '@/lib/session-composer-prefs'
import '@/index.css'

setLocalePreference('zh-CN')
const groups = [{ id: 'preview', label: '预览服务', models: [{ id: 'preview-standard', remote: true }, { id: 'preview-reasoning', remote: true }] }]

function Preview() {
  const [view, setView] = useState<'models' | 'voice'>('models')
  const [phase, setPhase] = useState('after')
  const [open, setOpen] = useState(true)
  const [mode, setMode] = useState<ResponseMode>('agentic')
  const [thinking, setThinking] = useState<ThinkingMode>('high')
  const [model, setModel] = useState('preview-reasoning')
  const [required, setRequired] = useState(true)
  const [agent, setAgent] = useState(true)
  const [voice, setVoice] = useState('processing')
  const [notice, setNotice] = useState('')
  useEffect(() => {
    document.body.dataset.previewPhase = phase
    if (phase !== 'before' || view !== 'models') return
    const inject = () => {
      const response = document.querySelector('[data-slot="response-mode-selector"]')
      const reasoning = document.querySelector('[data-slot="reasoning-selector"]')
      if (response && !response.querySelector('[data-preview-old]')) {
        const p = document.createElement('p'); p.dataset.previewOld = ''; p.className = 'text-[11px] leading-relaxed text-muted-foreground'
        p.textContent = mode === 'fast' ? '直接快速回答，不调用联网搜索、沙箱或大文件分段读取。' : mode === 'thinking' ? '先深度推理再回答，不调用外部工具或沙箱。' : '可调用搜索、沙箱、图谱与文件工具完成复杂任务。'
        response.append(p)
        if (required) { const hint = p.cloneNode() as HTMLParagraphElement; hint.textContent = '当前模型要求开启思考，不支持极速模式'; response.append(hint) }
      }
      if (reasoning && !reasoning.querySelector('[data-preview-old]')) {
        const p = document.createElement('p'); p.dataset.previewOld = ''; p.className = 'text-[11px] leading-relaxed text-muted-foreground'; p.textContent = '适合复杂分析、多步推理与代码调试。'; reasoning.append(p)
      }
    }
    const observer = new MutationObserver(inject); observer.observe(document.body, { childList: true, subtree: true }); inject()
    return () => { observer.disconnect(); document.querySelectorAll('[data-preview-old]').forEach(node => node.remove()) }
  }, [phase, view, mode, required])
  const options = <DictationOptions languageLabel="语音 · 自动" onSaveVocabulary={() => setNotice('预览：已触发保存操作')} />
  return <>
    <style>{`
      body.compact-ui-preview{overflow:auto;min-width:0}
      .compact-ui-preview #root{max-width:900px;margin:auto;padding:24px}
      .compact-ui-preview h1{font-size:22px;font-weight:650;line-height:1.4;margin:0 0 8px}
      .preview-meta{font-size:12px;color:var(--muted-foreground);margin:8px 0 18px}
      .preview-tabs{display:flex;gap:20px;border-bottom:1px solid var(--border);margin-bottom:16px}
      .preview-tabs button{padding:8px 0;border-bottom:2px solid transparent;font-size:14px}
      .preview-tabs button[aria-selected=true]{border-color:var(--foreground);font-weight:650}
      .preview-controls{display:flex;flex-wrap:wrap;gap:14px;font-size:12px;margin:14px 0}
      .preview-controls label{display:flex;gap:6px;align-items:center}
      .preview-controls select{border:1px solid var(--border);padding:3px 5px;border-radius:4px}
      .preview-stage{position:relative;width:min(100%,394px);height:540px;margin:24px auto 0;border:1px solid var(--border);border-radius:6px;background:var(--background)}
      .model-anchor{position:absolute;left:24px;bottom:20px}
      .preview-trigger{border:1px solid var(--border);border-radius:6px;padding:8px 16px;font-size:14px;background:var(--background)}
      .voice-stage{position:relative;min-height:200px;margin:20px 16px;padding:18px 12px;border-block:1px solid var(--border)}
      .voice-heading{display:flex;align-items:center;gap:4px;font-size:13px;margin-bottom:18px}
      .voice-transcript{font-size:16px;line-height:1.6;margin:16px 0;color:var(--muted-foreground)}
      .legacy-voice{display:flex;flex-wrap:wrap;gap:6px;font-size:11px;color:var(--muted-foreground);margin:12px 0}
      .legacy-voice span{padding:3px 6px;background:var(--muted);border-radius:4px}
      .voice-wave-host{position:relative;height:84px;margin-top:24px}
      [data-preview-phase=before] [data-slot=response-mode-selector] [data-capability]{display:none}
      @media(max-width:420px){.compact-ui-preview #root{padding:16px}.compact-ui-preview h1{font-size:20px}}
    `}</style>
    <h1>LearnGraph 模型与语音</h1>
    <p className="preview-meta">修改后使用实际组件；修改前的说明文字按原布局复现。语音为状态示例，不会开启麦克风或保存设置。</p>
    <div className="preview-tabs" role="tablist" aria-label="预览区域">
      <button role="tab" aria-selected={view === 'models'} onClick={() => { setView('models'); setOpen(true) }}>模型选择</button>
      <button role="tab" aria-selected={view === 'voice'} onClick={() => { setView('voice'); setOpen(false) }}>语音输入</button>
    </div>
    <div className="preview-controls">
      <label>对照<select aria-label="对照" value={phase} onChange={event => setPhase(event.target.value)}><option value="after">修改后 · 实际组件</option><option value="before">修改前 · 布局复现</option></select></label>
      {view === 'models' ? <>
        <label><input type="checkbox" checked={required} onChange={event => { setRequired(event.target.checked); if (event.target.checked && mode === 'fast') setMode(agent ? 'agentic' : 'thinking') }} />模型要求思考</label>
        <label><input type="checkbox" checked={agent} onChange={event => { setAgent(event.target.checked); if (!event.target.checked && mode === 'agentic') setMode('thinking') }} />支持工具</label>
      </> : <label>语音状态<select aria-label="语音状态" value={voice} onChange={event => setVoice(event.target.value)}><option value="listening">聆听中</option><option value="processing">处理中</option><option value="call">语音通话</option><option value="error">连接失败</option></select></label>}
      <label><input type="checkbox" onChange={event => document.documentElement.classList.toggle('dark', event.target.checked)} />深色</label>
    </div>
    <section className="preview-stage" aria-label={view === 'models' ? '模型预览' : '语音预览'}>
      {view === 'models' ? <div className="model-anchor">
        <GenerationConfigMenu key={phase} layout="inline" open={open} onOpenChange={setOpen} groups={groups} providerId="preview" modelId={model} responseMode={mode} thinkingMode={thinking} thinkingModes={['low', 'medium', 'high', 'max']} supportsAgent={agent} thinkingRequired={required} onModelChange={(_, next) => setModel(next)} onModeChange={setMode} onThinkingChange={setThinking} trigger={<button className="preview-trigger">{mode === 'fast' ? '极速' : mode === 'thinking' ? '思考' : '智能体'}</button>} />
      </div> : <div className="voice-stage">
        {voice === 'call' || voice === 'error' ? <div className="voice-heading">{voice === 'error' ? '麦克风权限被拒绝' : voiceStatusText('connected', 'thinking', null, phase === 'after')}
          {phase === 'after' && voice === 'call' ? <><VoiceSessionDetails lines={['正在准备本地语音模型，首次可能需要下载…', '当前语音模型与工具配置']} /><VoiceActivityIndicator activity="thinking" compact /></> : null}
          {phase === 'before' && voice === 'call' ? <VoiceActivityIndicator activity="thinking" /> : null}
        </div> : null}
        {phase === 'before' ? <div className="legacy-voice">
          {voice === 'listening' ? <span>语音 · 自动</span> : null}
          {voice === 'listening' || voice === 'processing' ? <span>存入热词表 新增 3</span> : null}
          {voice === 'processing' ? <span>正在润色语音转写… 点击跳过</span> : null}
          {voice === 'call' ? <span>正在准备本地语音模型，首次可能需要下载…</span> : null}
        </div> : null}
        <p className="voice-transcript">请帮我梳理今天的学习内容。</p>
        {voice === 'processing' ? phase === 'after' ? <DictationFinishing onSkip={() => { setNotice('预览：保留原始转写'); setVoice('listening') }} options={options} /> : null : voice === 'error' ? <button className="preview-trigger" onClick={() => setVoice('call')}>重试连接</button> : voice === 'listening' ? <div className="voice-wave-host"><DictationBar level={0.4} extraActions={phase === 'after' ? options : undefined} onCancel={() => setNotice('预览：取消输入')} onStop={() => setVoice('processing')} onSend={() => setNotice('预览：发送转写')} /></div> : null}
        {notice ? <p className="preview-meta" role="status">{notice}</p> : null}
      </div>}
    </section>
  </>
}

createRoot(document.getElementById('root')!).render(<Preview />)
