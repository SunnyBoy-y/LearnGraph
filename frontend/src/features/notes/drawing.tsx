import { Eraser, PenLine, Undo2 } from 'lucide-react'
import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { tx } from '@/lib/i18n'

type Point = [number, number]
type Stroke = { color: string, points: Point[] }

function paint(canvas: HTMLCanvasElement, { color, points }: Stroke) {
  const ctx = canvas.getContext('2d')!
  ctx.strokeStyle = color
  ctx.lineCap = ctx.lineJoin = 'round'
  ctx.lineWidth = color === '#ffffff' ? 24 : 4
  ctx.beginPath()
  ctx.moveTo(...points[0])
  for (const p of points) ctx.lineTo(...p)
  ctx.stroke()
}

function point(e: PointerEvent<HTMLCanvasElement>): Point {
  const box = e.currentTarget.getBoundingClientRect()
  return [Math.round(1200 * (e.clientX - box.left) / box.width), Math.round(675 * (e.clientY - box.top) / box.height)]
}

export function Board({ ink, save }: { ink: string, save: (value: string) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const stroke = useRef<Stroke | null>(null)
  const [color, setColor] = useState('#202733')
  useEffect(() => {
    const el = canvas.current!
    el.getContext('2d')!.clearRect(0, 0, el.width, el.height)
    for (const line of JSON.parse(ink)) paint(el, line)
  }, [ink])
  function finish() {
    if (!stroke.current) return
    save(JSON.stringify([...JSON.parse(ink), stroke.current]))
    stroke.current = null
  }
  return <div className="study-board" contentEditable={false} onMouseDown={event => event.stopPropagation()}>
    <div className="study-tools">
      {['#202733', '#2264d1', '#db3838', '#168566', '#ffffff'].map(value =>
        <button key={value} title={value === '#ffffff' ? tx('橡皮擦', 'Erase') : tx('画笔', 'Pen')} aria-pressed={color === value}
          onClick={() => setColor(value)}>{value === '#ffffff' ? <Eraser /> : <PenLine color={value} />}</button>)}
      <button title={tx('撤销一笔', 'Undo stroke')} disabled={ink === '[]'} onClick={() => save(JSON.stringify(JSON.parse(ink).slice(0, -1)))}><Undo2 /></button>
    </div>
    <canvas aria-label={tx('手写画板', 'Drawing board')} width={1200} height={675} ref={canvas}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        stroke.current = { color, points: [point(event)] }
        paint(event.currentTarget, stroke.current)
      }}
      onPointerMove={event => {
        if (!stroke.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
        const points = stroke.current.points
        points.push(point(event))
        paint(event.currentTarget, { color, points: points.slice(-2) })
      }} onLostPointerCapture={finish} />
  </div>
}
