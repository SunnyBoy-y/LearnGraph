import { useState } from 'react'
import type { Card } from 'simple-intelligent-ui'
import { CardView, ZH_CARD_MESSAGES } from 'simple-intelligent-ui/react'
import 'simple-intelligent-ui/styles.css'
import type { ActivitySpec, ActivityState, Enrollment } from './node-learning-api'

interface InstrumentsProps {
  spec: ActivitySpec
  state: ActivityState
  busy: boolean
  onAction: (id: string) => Promise<unknown>
}

export function ActivityControls({spec, state, busy, onAction}: InstrumentsProps) {
  const stats = spec.variables.map(v => {
    const samples = state.attempts?.slice(-16).map(a=>a.values[v.id]).filter(Number.isFinite)
    return {
      tag:'stat' as const, label:v.label, value:v.states?.[String(state.values[v.id])] ?? String(state.values[v.id] ?? '—'),
      unit:v.unit, trend:samples && samples.length >= 3 && !Object.keys(v.states ?? {}).length ? samples : undefined,
    }
  })
  const readings: Card['body']['elements'] = []
  for (let i = 0; i < stats.length; i += 4) {
    const group = stats.slice(i, i + 4)
    readings.push(group.length === 1 ? group[0] : {tag:'stats', layout:'grid', elements:group})
  }
  const card: Card = {
    schema:'2.0', config:{formulas:false}, header:{title:'当前读数'}, body:{elements:[
      ...readings,
      ...spec.actions.map(a => ({tag:'button' as const, text:a.label, action_id:a.id,
        behaviors:[{type:'callback' as const, value:{action_id:a.id}}]})),
    ]},
  }
  return <div className="lab-console" aria-label="实验当前状态">
    <CardView card={card} formulas={false} mermaid={false} messages={ZH_CARD_MESSAGES} readOnly={busy} styles={{header:{display:'none'}}}
      onAction={async request => {
        const id = request.action_id ?? request.action.action_id
        if (busy || typeof id !== 'string' || !spec.actions.some(a=>a.id===id)) return {ok:false, message:'操作不可用'}
        try {
          const result = await onAction(id) as Enrollment | undefined
          const attempt = result?.progress?.activity?.attempts?.at(-1)
          if (attempt?.outcome === 'blocked') return {ok:false, message:attempt.feedback, final:true}
          return {ok:true}
        } catch { return {ok:false, message:'操作未保存，请重试。'} }
      }} />
  </div>
}

// Older packages and failed scene builds still have a validated state machine.
// Show its actual range and recorded samples, without simulating missing data.
export function ActivityMeter({spec, state}: Pick<InstrumentsProps,'spec'|'state'>) {
  const [selection, select] = useState('')
  const v = spec.variables.find(item=>item.id===selection) ?? spec.variables[0]
  if (!v) return null
  const value = state.values[v.id]
  const samples = (state.attempts ?? []).slice(-20).map(a=>a.values[v.id]).filter(Number.isFinite)
  const min = v.minimum ?? Math.min(0, value, ...samples)
  const max = v.maximum ?? Math.max(min + 1, value, ...samples)
  const ratio = (n:number) => Math.min(1, Math.max(0, (n - min) / Math.max(1, max - min)))
  const label = (n:number) => v.states?.[String(n)] ?? `${n}${v.unit ?? ''}`
  return <div className="lab-meter">
    <div className="flex flex-wrap justify-center gap-1">
      {spec.variables.map(variable=><button key={variable.id} type="button" aria-pressed={variable.id===v.id}
        className="rounded px-3 py-1 text-xs text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground" onClick={()=>select(variable.id)}>{variable.label}</button>)}
    </div>
    <svg role="img" aria-label={`${v.label}：${label(value)}`} viewBox="0 0 340 140" className="mx-auto w-full max-w-96">
      <path d="M52 128A118 118 0 0 1 288 128" fill="none" stroke="var(--border)" strokeWidth="10" strokeLinecap="round" />
      <path d="M52 128A118 118 0 0 1 288 128" fill="none" stroke="#0d9488" strokeWidth="10" strokeLinecap="round" pathLength="1" strokeDasharray={`${ratio(value)} 1`} />
      {Array.from({length:21}, (_,i)=><path key={i} transform={`rotate(${i*9} 170 128)`} d={`M65 128h${i%5 ? 4 : 10}`} stroke="currentColor" opacity=".45" />)}
      <g style={{transformOrigin:'170px 128px',transform:`rotate(${ratio(value)*180}deg)`}} className="motion-safe:transition-transform"><path d="M73 128L170 124V132Z" fill="#0d9488"/></g>
      <circle cx="170" cy="128" r="7" fill="#0d9488" />
    </svg>
    <div className="mx-auto grid max-w-96 grid-cols-[1fr_2fr_1fr] items-start gap-2 text-center text-xs text-muted-foreground">
      <span>{label(min)}</span><strong className="text-base text-foreground">{label(value)}</strong><span>{label(max)}</span>
    </div>
    {samples.length > 1 && <svg viewBox="0 0 320 44" className="mx-auto w-full max-w-96" role="img" aria-label="操作读数轨迹">
      <path d="M6 38H314M6 6H314" stroke="var(--border)" strokeDasharray="4 3"/>
      <polyline fill="none" stroke="#0d9488" strokeWidth="2" points={samples.map((n,i)=>`${6+308*i/(samples.length-1)},${38-32*ratio(n)}`).join(' ')} />
    </svg>}
  </div>
}
