import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const han = /\p{Script=Han}/u
const catalog = new Map()
const files = []
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!['dev', 'test', 'previews', 'native-renderer'].includes(entry.name)) walk(file)
    } else if (/\.tsx?$/.test(file) && !/\.(test|spec)\./.test(file)) files.push(file)
  }
}
walk('src')
const sources = files.map(file => ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS))
for (const source of sources) {
  const visit = node => {
    if (ts.isCallExpression(node) && /^(tx|t)$/.test(node.expression.getText(source))) {
      const [zh, en] = node.arguments
      if (zh && en && ts.isStringLiteralLike(zh) && ts.isStringLiteralLike(en) && han.test(zh.text) && !han.test(en.text)) catalog.set(zh.text, en.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}
const additions = JSON.parse(fs.readFileSync(new URL('./interface-translations.json', import.meta.url), 'utf8'))
for (const [zh, en] of Object.entries(additions)) catalog.set(zh, en)

const counts = []
for (const source of sources) {
  if (source.fileName.endsWith('i18n.ts')) continue
  const edits = []
  const components = new Set()
  const memos = new Set()
  let usesLocale = false
  const translatedCall = node => ts.isCallExpression(node) && /^(tx|t|translateUi)$/.test(node.expression.getText(source))
  function renderExpression(expression) {
    const changes = []
    const start = expression.getStart(source)
    function scan(node) {
      if (translatedCall(node)) return
      if (ts.isStringLiteralLike(node) && catalog.has(node.text)) {
        changes.push({ start: node.getStart(source) - start, end: node.end - start, value: `translateUi(${JSON.stringify(node.text)}, ${JSON.stringify(catalog.get(node.text))})` })
        return
      }
      ts.forEachChild(node, scan)
    }
    scan(expression)
    let text = expression.getText(source)
    for (const change of changes.sort((a, b) => b.start - a.start)) text = text.slice(0, change.start) + change.value + text.slice(change.end)
    return text
  }
  function ancestors(node) {
    const list = []
    for (let p = node.parent; p; p = p.parent) list.push(p)
    return list
  }
  const isFunction = n => ts.isFunctionLike(n) && !!n.body
  const componentName = node => node.name?.getText(source) ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : '')
  function note(node) {
    for (const a of ancestors(node)) {
      if (isFunction(a) && /^[A-Z]/.test(componentName(a)) && ts.isBlock(a.body)) components.add(a)
      if (ts.isCallExpression(a) && /^(useMemo|useCallback|React\.useMemo|React\.useCallback)$/.test(a.expression.getText(source)) && a.arguments[1] && ts.isArrayLiteralExpression(a.arguments[1])) memos.add(a)
    }
  }
  function visit(node) {
    if (translatedCall(node)) { note(node); return }
    if (ts.isStringLiteral(node) && node.text === 'zh-CN') {
      const parent = node.parent
      const method = (ts.isCallExpression(parent) || ts.isNewExpression(parent)) ? parent.expression.getText(source) : ''
      const index = parent.arguments ? [...parent.arguments].indexOf(node) : -1
      const dateCall = /\.(toLocaleDateString|toLocaleTimeString|toLocaleString)$/.test(method) && index === 0
      const intl = /^Intl\.(DateTimeFormat|NumberFormat)$/.test(method) && index === 0
      const sort = /\.localeCompare$/.test(method) && index === 1
      if (dateCall || intl || sort) {
        edits.push({ start: node.getStart(source), end: node.end, value: 'uiLocale()' })
        usesLocale = true
        note(node)
        return
      }
    }
    if (ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent)) {
      const pattern = node.head.text + node.templateSpans.map((span, index) => `{v${index}}${span.literal.text}`).join('')
      const en = catalog.get(pattern)
      if (en !== undefined) {
        const vars = node.templateSpans.map((span, index) => `v${index}: String(${renderExpression(span.expression)})`).join(', ')
        edits.push({ start: node.getStart(source), end: node.end, value: `translateUi(${JSON.stringify(pattern)}, ${JSON.stringify(en)}, { ${vars} })` })
        note(node)
        return
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
      const zh = ts.isJsxText(node) ? node.text.trim().replace(/\s+/g, ' ') : node.text
      const en = catalog.get(zh)
      if (en === undefined) return
      const parents = ancestors(node)
      if (parents.some(a => ts.isTypeNode(a)) || (ts.isPropertyAssignment(node.parent) && node.parent.name === node) || ts.isCaseClause(node.parent)) return
      if (ts.isBinaryExpression(node.parent) && [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.parent.operatorToken.kind)) return
      if (ts.isCallExpression(node.parent) && /\.(includes|startsWith|endsWith|replace|replaceAll|split|indexOf|search|match|test)$|^(RegExp|Set)$/.test(node.parent.expression.getText(source))) return
      const expression = `translateUi(${JSON.stringify(zh)}, ${JSON.stringify(en)})`
      if (ts.isJsxText(node)) {
        const raw = source.text.slice(node.pos, node.end)
        edits.push({ start: node.pos, end: node.end, value: raw.replace(/\S[\s\S]*\S|\S/, `{${expression}}`) })
      } else if (ts.isJsxAttribute(node.parent)) {
        edits.push({ start: node.getStart(source), end: node.end, value: `{${expression}}` })
      } else if (parents.some(isFunction)) {
        edits.push({ start: node.getStart(source), end: node.end, value: expression })
      } else if (ts.isPropertyAssignment(node.parent) && node.parent.initializer === node) {
        const prop = node.parent
        // Accessors resolve module-level label maps at render time, not at import time.
        edits.push({ start: prop.getStart(source), end: prop.end, value: `get ${prop.name.getText(source)}() { return ${expression} }` })
      } else return
      note(node)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  for (const fn of components) {
    const body = fn.body.getText(source)
    if (!/\buseI18n\s*\(|\buseUiLocale\s*\(/.test(body)) edits.push({ start: fn.body.getStart(source) + 1, end: fn.body.getStart(source) + 1, value: '\n  useUiLocale();' })
  }
  for (const call of memos) {
    const deps = call.arguments[1]
    if (!deps.elements.some(element => element.getText(source) === 'uiLocale()')) {
      edits.push({ start: deps.end - 1, end: deps.end - 1, value: `${deps.elements.length && !deps.elements.hasTrailingComma ? ', ' : ' '}uiLocale()` })
    }
  }
  if (!edits.length) continue
  const hasHooks = components.size > 0 && edits.some(e => e.value.includes('useUiLocale();'))
  const names = [...(edits.some(edit => edit.value.includes('translateUi(')) ? ['tx as translateUi'] : []), ...(hasHooks ? ['useI18n as useUiLocale'] : []), ...(memos.size || usesLocale ? ['getLocale as uiLocale'] : [])]
  const missingNames = names.filter(name => !source.text.includes(name))
  if (missingNames.length) edits.push({ start: 0, end: 0, value: `import { ${missingNames.join(', ')} } from '@/lib/i18n'\n` })
  let text = source.text
  edits.sort((a, b) => b.start - a.start)
  for (const edit of edits) text = text.slice(0, edit.start) + edit.value + text.slice(edit.end)
  fs.writeFileSync(source.fileName, text)
  counts.push({ file: source.fileName, replacements: edits.length - 1 })
}
console.log(JSON.stringify({ files: counts.length, replacements: counts.reduce((n, f) => n + f.replacements, 0) }))
for (const file of files) {
  const before = fs.readFileSync(file, 'utf8')
  const after = before.replace(/,\s*(?:uiLocale\(\),\s*)+uiLocale\(\)/g, ', uiLocale()')
    .replace(/,\s*,\s*uiLocale\(\)/g, ', uiLocale()')
    .replace(/^((?:import \{[^\r\n]+from '@\/lib\/i18n'\r?\n)+)(["']use client["'];?)/, '$2\n\n$1')
  if (after !== before) fs.writeFileSync(file, after)
}
