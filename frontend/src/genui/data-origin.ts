import { tx } from '@/lib/i18n'

// A reference describes the source, not whether the values have been verified.
export function dataOriginLabel(kind: unknown, component: string) {
  if (kind === 'example') return tx('示例数据', 'Example data')
  if (kind !== 'provided' && (component === 'chart' || component === 'metric')) {
    return tx('数据未核实', 'Unverified data')
  }
  return ''
}
