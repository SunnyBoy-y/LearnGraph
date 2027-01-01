import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { compareQuality, groupWarnings, reviewLimits } from './quality-policy.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const frontend = fileURLToPath(new URL('../frontend/', import.meta.url))
const run = (cwd, args) => JSON.parse(execFileSync(process.execPath, args, {
  cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
}))
const { metrics, cycles } = run(root, ['scripts/check-architecture.mjs'])
const { diagnostics } = run(frontend, [
  'node_modules/oxlint/bin/oxlint', 'src', 'scripts', 'e2e', 'vite.config.ts', '--format=json',
])
const warnings = groupWarnings(diagnostics)
if (process.argv.includes('--report-limits')) {
  // Emit a review candidate only. Never update the thresholds during checks.
  console.log(JSON.stringify({ cycles, warnings, review: reviewLimits(metrics) }, null, 2))
} else {
  const limits = JSON.parse(readFileSync(new URL('./quality-budget.json', import.meta.url), 'utf8'))
  const { errors, notices } = compareQuality({ metrics, cycles, warnings }, limits)
  for (const item of notices) console.warn(`Review: ${item}`)
  for (const item of errors) console.error(item)
  console.log(`${Object.keys(metrics).length} files, ${cycles.length} cyclic groups, ${diagnostics.length} diagnostics, ${errors.length} regressions`)
  if (errors.length) process.exitCode = 1
}
