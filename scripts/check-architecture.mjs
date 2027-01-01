// Source only: count branch sites (including closures), not cyclomatic complexity.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix as path } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ts = createRequire(new URL('../frontend/package.json', import.meta.url))('typescript')
const root = fileURLToPath(new URL('../', import.meta.url))
const snapshot = process.argv[2] && JSON.parse(readFileSync(process.argv[2], 'utf8'))
const source = snapshot?.base ?? root
const read = p => readFileSync(join(source, p), 'utf8')
const paths = snapshot ? Object.keys(snapshot.hashes) : execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0')
const files = paths.filter(p => !/\/(tests?|__tests__)\/|\.(test|spec)\./.test(p))
  .filter(p => /^(backend\/app|desktop\/host|sandboxd\/sandboxd|updater)\/.*\.py$/.test(p)
    || /^frontend\/src\/.*\.tsx?$/.test(p) || /^(desktop|mobile)\/.*\.(kt|java|dart|swift)$/.test(p))
  .filter(p => snapshot || existsSync(join(root, p)))
  .sort()
const python = files.filter(p => p.endsWith('.py'))
const py = JSON.parse(execFileSync(process.env.PYTHON || 'python', [join(root,'scripts/quality-python.py')], {
  input: JSON.stringify(python), cwd: source, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, PYTHONUTF8: '1' },
}))
const modules = new Map(python.map(p => [p.replace(/^(backend|sandboxd)\//, '').replace(/(\/__init__)?\.py$/, '').replaceAll('/', '.'), p]))
const sources = new Set(files)

function typescript(p, text) {
  const tree = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true)
  const line = x => tree.getLineAndCharacterOfPosition(x).line + 1
  const functions = [], imports = []
  let branches = 0
  function visit(node) {
    const start = branches
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isCaseClause(node)
      || ts.isIterationStatement(node, false) || ts.isCatchClause(node)) branches++
    ts.forEachChild(node, visit)
    if (ts.isFunctionLike(node) && node.body) {
      const at = line(node.getStart(tree))
      functions.push([node.name?.getText(tree) ?? node.parent.name?.getText(tree) ?? '<closure>', at, line(node.end) - at + 1, branches - start])
    }
  }
  visit(tree)
  for (const stmt of tree.statements) {
    if (!(ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) || !stmt.moduleSpecifier) continue
    const clause = stmt.importClause
    const elements = clause?.namedBindings?.elements ?? stmt.exportClause?.elements
    if (stmt.isTypeOnly || clause?.isTypeOnly || (!clause?.name && elements?.length && elements.every(x => x.isTypeOnly))) continue
    const spec = stmt.moduleSpecifier.text
    if (!spec.startsWith('.') && !spec.startsWith('@/')) continue
    const base = spec.startsWith('@/') ? 'frontend/src/' + spec.slice(2) : path.join(path.dirname(p), spec)
    const target = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
      .map(suffix => base.replace(/\.jsx?$/, '') + suffix).find(q => sources.has(q))
    if (target) imports.push(target)
  }
  return { imports, functions }
}

const graph = new Map(), blocks = new Set(), metrics = {}
for (const p of files) {
  const text = read(p).trimEnd()
  const lines = text.split(/\r?\n/)
  const stats = py[p] ?? (/\.tsx?$/.test(p) ? typescript(p, text) : { imports: [], functions: [] })
  const deps = py[p] ? stats.imports.map(s => modules.get(s)).filter(Boolean) : stats.imports
  graph.set(p, new Set(deps.filter(q => q !== p)))
  const code = lines.map(s => s.trim()).filter(s => s && !/^(#|\/\/)/.test(s))
  let repeats = 0
  for (let i = 0; i + 8 <= code.length; i++) {
    const id = createHash('sha256').update(code.slice(i, i + 8).join('\n')).digest('base64')
    if (blocks.has(id)) repeats++
    else blocks.add(id)
  }
  const [name, at, size, branches] = stats.functions.sort((a,b) => b[2] - a[2])[0] ?? [null,0,0,0]
  metrics[p] = { lines: lines.length, repeats, name, at, size, branches, imports: graph.get(p).size }
}

// A cycle is a strongly connected component in the resolved static import graph.
const ids = new Map(), low = new Map(), active = new Set(), stack = [], cycles = []
function visit(p) {
  ids.set(p, ids.size)
  low.set(p, ids.get(p))
  stack.push(p)
  active.add(p)
  for (const q of graph.get(p)) {
    if (!ids.has(q)) {
      visit(q)
      low.set(p, Math.min(low.get(p), low.get(q)))
    } else if (active.has(q)) low.set(p, Math.min(low.get(p), ids.get(q)))
  }
  if (low.get(p) !== ids.get(p)) return
  const component = []
  while (active.has(p)) {
    const q = stack.pop()
    active.delete(q)
    component.push(q)
  }
  if (component.length > 1) cycles.push(component.sort())
}
for (const p of files) if (!ids.has(p)) visit(p)
console.log(JSON.stringify({ metrics, cycles }))
