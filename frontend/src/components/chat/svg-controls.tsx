import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from 'lucide-react'
import { tx, useI18n } from '@/lib/i18n'
import { validDiagramValue, type DiagramControl } from '@/genui/svg-controls'
import './svg-controls.css'

type InputProps = {control: DiagramControl; value: number; change: (value: number) => void}

function StepInput({control, value, change}: InputProps) {
  const [playing, setPlaying] = useState(false)
  useEffect(() => {
    if (!playing) return
    const timer = window.setTimeout(() => {
      if (value < control.max) change(value + 1)
      if (value + 1 >= control.max) setPlaying(false)
    }, 1300)
    return () => window.clearTimeout(timer)
  }, [change, control.max, playing, value])
  const playLabel = playing ? tx('暂停', 'Pause') : tx('播放', 'Play')
  return <div className="diagram-input__steps" role="group" aria-label={control.label}>
    <button type="button" aria-label={tx('上一步', 'Previous step')} title={tx('上一步', 'Previous step')} disabled={value === 0} onClick={() => { setPlaying(false); change(value - 1) }}><ChevronLeft /></button>
    <button type="button" aria-label={playLabel} title={playLabel} onClick={() => {
      if (!playing && value === control.max) change(0)
      setPlaying(!playing)
    }}>{playing ? <Pause /> : <Play />}</button>
    <button type="button" aria-label={tx('下一步', 'Next step')} title={tx('下一步', 'Next step')} disabled={value === control.max} onClick={() => { setPlaying(false); change(value + 1) }}><ChevronRight /></button>
    <span>{value + 1}/{control.options.length} · {control.options[value]}</span>
  </div>
}

function DiagramInput({control: c, value, change}: InputProps) {
  if (c.kind === 'steps') return <StepInput control={c} value={value} change={change} />
  if (c.kind === 'toggle') return <input aria-label={c.label} type="checkbox" checked={Boolean(value)} onChange={e => change(Number(e.target.checked))} />
  if (c.kind === 'choice') return <select aria-label={c.label} value={value} onChange={e => change(Number(e.target.value))}>
    {c.options.map((option, i) => <option value={i} key={i}>{option}</option>)}
  </select>
  const limits = {min: c.min, max: c.max, step: c.step, 'aria-label': c.label}
  if (c.kind === 'number') return <span><input {...limits} type="number" defaultValue={value}
    onChange={e => { if (validDiagramValue(c, e.target.valueAsNumber)) change(e.target.valueAsNumber) }}
    onBlur={e => { e.target.value = String(value) }} /> {c.unit}</span>
  return <div className="diagram-input__slider">
    <input {...limits} type="range" value={value} aria-valuetext={`${value} ${c.unit}`}
      style={{'--progress': `${(value - c.min) / (c.max - c.min) * 100}%`} as React.CSSProperties}
      onChange={e => change(e.target.valueAsNumber)} />
    <span>{value} {c.unit}</span>
  </div>
}

export function DiagramInputs({controls, values, outputs, onChange, reset}: {
  controls: DiagramControl[]; values: Map<string, number>; outputs?: Map<string, string>
  onChange: (name: string, value: number) => void; reset: () => void
}) {
  useI18n()
  const [revision, setRevision] = useState(0)
  const title = tx('重置', 'Reset')
  return <div className="diagram-inputs">
    <div key={revision} className="diagram-inputs__fields">
      {controls.map(c => <div className="diagram-input" key={c.name}>
        <span>{c.label}</span>
        <DiagramInput control={c} value={values.get(c.name) ?? c.value} change={n => onChange(c.name, n)} />
        {c.output && outputs && <output>{c.output.label} <strong>{outputs.get(c.name)} {c.output.unit}</strong></output>}
      </div>)}
      {!outputs && <small role="status">{tx('当前参数无法计算，已显示原图。', 'These values cannot be plotted. Showing the original.')}</small>}
    </div>
    <button className="diagram-inputs__reset" aria-label={title} title={title} type="button" onClick={() => {setRevision(n => n + 1); reset()}}><RotateCcw /></button>
  </div>
}
