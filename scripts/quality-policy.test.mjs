import assert from 'node:assert/strict'
import test from 'node:test'
import { compareQuality, groupWarnings, reviewLimits } from './quality-policy.mjs'

const report = { cycles: [], warnings: {}, metrics: {} }
const budget = { cycles: [['a', 'b', 'c']], warnings: { hooks: { 'src/a.ts': 1 } }, review: {} }

test('a removed warning does not hide a new warning in another file or rule', () => {
  const warnings = groupWarnings([
    { filename: 'src\\b.ts', code: 'hooks', severity: 'warning' },
    { filename: 'src/a.ts', code: 'unused', severity: 'warning' },
  ])
  const { errors } = compareQuality({ ...report, warnings }, budget)
  assert.equal(errors.length, 2)
  assert.match(errors[0], /src\/b\.ts: hooks/)
  assert.match(errors[1], /unused/)
})

test('existing debt may shrink but cannot expand', () => {
  const item = { filename: 'src/a.ts', code: 'hooks', severity: 'warning' }
  const small = { ...report, warnings: groupWarnings([item]), cycles: [['a', 'c']] }
  assert.deepEqual(compareQuality(small, budget).errors, [])
  const larger = { ...small, warnings: groupWarnings([item, item]), cycles: [['a', 'c', 'd']] }
  assert.equal(compareQuality(larger, budget).errors.length, 2)
})

test('growing outliers trigger review, never an arbitrary size failure', () => {
  const stats = { name: 'example', at: 1, size: 20, branches: 2, lines: 50 }
  const files = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`item-${i}`, stats]))
  files.large = { ...stats, size: 50 }
  const limits = { ...budget, review: reviewLimits(files) }
  assert.equal(compareQuality({ ...report, metrics: files }, limits).notices.length, 0)
  const changed = { large: { ...stats, size: 51 }, other: { ...stats, lines: 51 } }
  const result = compareQuality({ ...report, metrics: changed }, limits)
  assert.deepEqual(result.errors, [])
  assert.equal(result.notices.length, 2)
})
