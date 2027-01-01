import { z } from 'zod'
import { NATIVE_SVG_LIMITS } from '@/lib/safe-illustration'

const label = z.string().trim().min(1).max(48)
const unit = z.string().max(16).default('')
const bounded = z.number().finite().min(-1e6).max(1e6)
const expression = z.array(z.union([z.number().finite().min(-1e9).max(1e9), z.string().max(24)])).min(1).max(48)
const controlSchema = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,23}$/), label, unit,
  kind: z.enum(['slider', 'number', 'toggle', 'choice', 'steps']),
  min: bounded, max: bounded, step: bounded.min(1e-6), value: bounded,
  options: z.array(label).max(12).default([]),
  bind: z.array(z.object({
    target: z.string().regex(/^[a-zA-Z0-9_-]{1,70}$/),
    attr: z.enum(['x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'opacity', 'stroke-width', 'visible', 'highlight']),
    expr: expression,
  }).strict()).max(16),
  output: z.object({label, unit, expr: expression, digits: z.number().int().min(0).max(6).default(2)}).strict().optional(),
}).strict()

export type DiagramControl = z.infer<typeof controlSchema>
export type DiagramValues = Record<string, number>

export function validDiagramValue(control: DiagramControl, value: number) {
  const ticks = (value - control.min) / control.step
  return Number.isFinite(value) && value >= control.min && value <= control.max && Math.abs(ticks - Math.round(ticks)) < 1e-7
}

export function diagramControls(raw: unknown): DiagramControl[] {
  if (!Array.isArray(raw) || raw.length > 6) return []
  const seen = new Set<string>()
  const controls: DiagramControl[] = []
  for (const item of raw) {
    const parsed = controlSchema.safeParse(item)
    if (!parsed.success) continue
    const c = parsed.data
    if (seen.has(c.name) || (!c.output && !c.bind.length) || !validDiagramValue(c, c.value)
      || c.max - c.min < c.step || (c.max - c.min) / c.step > 1e6) continue
    if (['toggle', 'choice', 'steps'].includes(c.kind)
      && (c.min !== 0 || c.step !== 1 || c.max !== (c.kind === 'toggle' ? 1 : c.options.length - 1))) continue
    seen.add(c.name)
    controls.push(c)
  }
  return controls
}

function calculate(expr: (number | string)[], values: Map<string, number>): number {
  const stack: number[] = []
  for (const token of expr) {
    if (typeof token === 'number') stack.push(token)
    else if (values.has(token)) stack.push(values.get(token)!)
    else {
      const b = stack.pop(), a = stack.pop()
      if (a === undefined || b === undefined) return NaN
      switch (token) {
        case '+': stack.push(a + b); break
        case '-': stack.push(a - b); break
        case '*': stack.push(a * b); break
        case '/': stack.push(a / b); break
        case '<': stack.push(Number(a < b)); break
        case '>': stack.push(Number(a > b)); break
        case '<=': stack.push(Number(a <= b)); break
        case '>=': stack.push(Number(a >= b)); break
        case '==': stack.push(Number(a === b)); break
        case '!=': stack.push(Number(a !== b)); break
        default: return NaN
      }
      if (!Number.isFinite(stack[stack.length - 1])) return NaN
    }
  }
  return stack.length === 1 ? stack[0] : NaN
}

// Only change numeric attributes. The resulting nodes still pass the native SVG allowlist.
export function adjustDiagram(nodes: unknown, controls: DiagramControl[], inputs: DiagramValues) {
  if (!controls.length || !Array.isArray(nodes) || nodes.length > NATIVE_SVG_LIMITS.maxNodes) return null
  const indexes = new Map(nodes.map((node, i) => [node?.id, i]))
  const adjusted = nodes.slice()
  const values = new Map<string, number>()
  const outputs = new Map<string, string>()
  for (const c of controls) {
    const input = inputs[c.name]
    values.set(c.name, validDiagramValue(c, input) ? input : c.value)
    for (const {target, attr, expr} of c.bind) {
      const index = indexes.get(target)
      const n = calculate(expr, values)
      if (index === undefined || !Number.isFinite(n) || Math.abs(n) > 10000
        || (['r', 'rx', 'ry', 'width', 'height', 'stroke-width', 'opacity'].includes(attr) && n < 0)
        || (attr === 'opacity' && n > 1)) return null
      const node = adjusted[index]
      if (!node?.attrs || typeof node.attrs !== 'object') return null
      const attrs = {...node.attrs}
      if (attr === 'visible' || attr === 'highlight') {
        if (!n) attrs.opacity = attr === 'visible' ? '0' : '0.28'
      } else attrs[attr] = String(n)
      if (Object.keys(attrs).length > 24) return null
      adjusted[index] = {...node, attrs}
    }
    if (c.output) {
      const n = calculate(c.output.expr, values)
      if (!Number.isFinite(n)) return null
      outputs.set(c.name, n.toFixed(c.output.digits))
    }
  }
  return {nodes: adjusted, values, outputs}
}
