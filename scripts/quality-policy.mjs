// Only new import cycles and lint regressions block CI. Size changes prompt review.
export function groupWarnings(diagnostics) {
  const groups = new Map()
  for (const { filename, code, severity } of diagnostics) {
    if (severity !== 'warning') continue
    if (!groups.has(code)) groups.set(code, new Map())
    const counts = groups.get(code)
    const file = filename.replaceAll('\\', '/')
    counts.set(file, (counts.get(file) ?? 0) + 1)
  }
  return Object.fromEntries([...groups.keys()].sort().map(rule => [rule, Object.fromEntries(
    [...groups.get(rule).keys()].sort().map(file => [file, groups.get(rule).get(file)]),
  )]))
}

export function reviewLimits(metrics) {
  const limits = {}
  for (const metric of ['lines', 'size', 'branches']) {
    const entries = Object.entries(metrics).map(([file, values]) => [file, values[metric]])
    const sorted = entries.map(([, value]) => value).sort((a, b) => a - b)
    const p99 = sorted[Math.ceil(sorted.length * 0.99) - 1] ?? 0
    limits[metric] = { p99, existing: Object.fromEntries(entries.filter(([, value]) => value > p99)) }
  }
  return limits
}

export function compareQuality(report, baseline) {
  const errors = [], notices = []
  for (const cycle of report.cycles) {
    // Breaking a large component into subsets is progress, not a new cycle.
    if (!baseline.cycles.some(group => cycle.every(file => group.includes(file)))) {
      errors.push(`New static import cycle: ${cycle.join(', ')}`)
    }
  }
  for (const [code, files] of Object.entries(report.warnings)) {
    for (const [file, current] of Object.entries(files)) {
      const allowed = baseline.warnings[code]?.[file] ?? 0
      if (current > allowed) errors.push(`frontend/${file}: ${code} ${allowed} -> ${current}`)
    }
  }
  for (const [file, stats] of Object.entries(report.metrics)) {
    for (const [metric, { p99, existing }] of Object.entries(baseline.review)) {
      if (stats[metric] <= (existing[file] ?? p99)) continue
      const scope = metric === 'lines' ? file : `${file}:${stats.at} (${stats.name})`
      notices.push(`${scope}: review ${metric} ${stats[metric]} (previous ${existing[file] ?? `p99 ${p99}`})`)
    }
  }
  return { errors, notices }
}
