import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ignoredTrackedFiles } from './check-git-hygiene.mjs'

const checker = fileURLToPath(new URL('./check-git-hygiene.mjs', import.meta.url))
const ignoreRules = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8')

const retiredLocalFiles = [
  'url-canvas/index.html',
  'artifacts/lg08film/movie.py',
  'artifacts/lg08film/native3.py',
  'artifacts/lg08film/reel.py',
  'artifacts/lg08film/score.py',
  'frontend/public/course-graph-preview.html',
  'mobile/icon-preview.png',
  'frontend/mobile-hit-area-frame.html',
  'frontend/mobile-hit-area-review.html',
  'frontend/session-list-qa.html',
  '.github/assets/chat.jpg',
  '.github/assets/exam.png',
  '.github/assets/graph.png',
  '.github/assets/product-artifact-preview.png',
  '.github/assets/product-artifacts.png',
  '.github/assets/product-document-learning.png',
  '.github/assets/product-graph-shelf.png',
  '.github/assets/product-graph.png',
  '.github/assets/product-learning-exercise.png',
  '.github/assets/product-library.png',
  '.github/assets/product-memory-report.png',
  '.github/assets/product-review-center.png',
  '.github/assets/product-workspace-home.png',
]

function repository(t) {
  const tempRoot = realpathSync(tmpdir())
  const directory = mkdtempSync(path.join(tempRoot, 'lg-git-hygiene-'))
  t.after(() => {
    const resolved = realpathSync(directory)
    assert.equal(path.dirname(resolved), tempRoot)
    assert.ok(path.basename(resolved).startsWith('lg-git-hygiene-'))
    rmSync(resolved, { recursive: true, force: true })
  })
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '--quiet'], { cwd: directory })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: directory })
  writeFileSync(path.join(directory, '.gitignore'), ignoreRules)
  return {
    directory,
    add(...args) { execFileSync('git', ['add', ...args], { cwd: directory }) },
    write(file) {
      const target = path.join(directory, file)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, 'fixture\n')
    },
  }
}

test('keeps private work out of Git while allowing public developer docs and reusable fixtures', (t) => {
  const repo = repository(t)
  const local = [
    'doc/topic/plan.md', 'doc/topic/previews/index.html', 'doc/topic/previews/01.png',
    'doc/topic/previews/demo.mp4', 'doc/topic/notes.json', 'doc/other/README.md',
    'artifacts/topic/probe.py', 'artifacts/topic/report.json', '.worktrees/local/src/main.ts',
    'docs/previews/topic/index.html', 'docs/section/drafts/notes.md',
    'docs/section/artifacts/results.json', 'docs/screen-qa.json', 'docs/screenshot.png',
  ]
  const maintained = [
    'docs/README.md', 'docs/section/guide.md', 'docs/guide.html', 'docs/site/guide.png',
    'docs/site/guide.webp', 'frontend/scripts/fixtures/topic.html', 'backend/tests/test_topic.py',
  ]
  local.forEach(repo.write)
  maintained.forEach(repo.write)
  repo.add('--all')
  const staged = execFileSync('git', ['ls-files', '-z'], { cwd: repo.directory, encoding: 'utf8' })
  assert.deepEqual(staged.split('\0').filter(Boolean).sort(), ['.gitignore', ...maintained].sort())
  repo.add('--force', '--', ...local)
  assert.deepEqual(ignoredTrackedFiles(repo.directory).sort(), [...local].sort())
})

test('does not enumerate private documents or captures in shared ignore rules', () => {
  for (const line of ignoreRules.split(/\r?\n/)) {
    const rule = line.trim()
    if (!rule.startsWith('/docs/') && !rule.startsWith('/doc/') && !rule.startsWith('/artifacts/')) continue
    assert.ok(rule.endsWith('/') || rule.includes('*'), `Use a directory or output category: ${rule}`)
  }
})

test('rejects force-added output, logs, rotated logs, and temporary files', (t) => {
  const repo = repository(t)
  const files = [
    'artifacts/issue31/results.json', 'artifacts/demo.mp4', 'artifacts/preview.png',
    'logs/development.log', 'backend/server.log.1', 'scratch.tmp', 'editor.swp',
    'frontend/test-results/junit.xml', 'backend/__pycache__/app.pyc',
  ]
  files.forEach(repo.write)
  repo.add('--force', '--', ...files)
  assert.deepEqual(ignoredTrackedFiles(repo.directory).sort(), [...files].sort())
  const result = spawnSync(process.execPath, [checker], { cwd: repo.directory, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes('backend/server.log.1'))
})

test('rejects force-added retired previews, demo generators, and unused screenshots', (t) => {
  const repo = repository(t)
  retiredLocalFiles.forEach(repo.write)
  repo.add('--force', '--', ...retiredLocalFiles)
  assert.deepEqual(ignoredTrackedFiles(repo.directory).sort(), [...retiredLocalFiles].sort())
  const result = spawnSync(process.execPath, [checker], { cwd: repo.directory, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes('url-canvas/index.html'))
  assert.ok(result.stderr.includes('.github/assets/product-library.png'))
})

test('keeps maintained sources, fixtures, generators, and lockfiles versioned', (t) => {
  const repo = repository(t)
  const files = [
    'frontend/scripts/build-code-trainer.mjs', 'frontend/scripts/fluent-emoji-assets.ts',
    'frontend/scripts/fixtures/composer-refresh.tsx',
    'frontend/scripts/test-code-file-preview-browser.mjs', 'frontend/code-file-preview-qa.html',
    'frontend/fluent-emoji-preview.html', 'frontend/src/dev/fluent-emoji-preview.tsx',
    'frontend/graph-sidebar-qa.html', 'frontend/sidebar-navigation-qa.html',
    '.github/assets/learngraph-readme-hero.png', '.github/assets/product-v07-workspace.png',
    '.github/assets/product-graph-clean.png', '.github/assets/product-document-learning-clean.png',
    '.github/assets/product-intellectual-ui.jpg', '.github/assets/product-voice.png',
    '.github/assets/product-android-home.png', '.github/assets/product-codebase-walkthrough.gif',
    '.github/assets/product-question-to-notes.gif', 'docs/site/library.png',
    'docs/site/codebase.mp4', 'docs/site/question-to-notes.mp4',
    'backend/app/services/skill_local_probe.py',
    'desktop/macos/Runner/DebugProfile.entitlements',
    'runtime-libs/package.json', 'runtime-libs/package-lock.json', 'backend/uv.lock',
  ]
  files.forEach(repo.write)
  repo.add('--', ...files)
  assert.deepEqual(ignoredTrackedFiles(repo.directory), [])
})

test('allows ignored output to remain on disk without entering Git', (t) => {
  const repo = repository(t)
  const files = [...retiredLocalFiles, 'artifacts/local-check/results.json', 'logs/local.log']
  files.forEach(repo.write)
  repo.add('--all')
  assert.deepEqual(ignoredTrackedFiles(repo.directory), [])
  assert.deepEqual(execFileSync('git', ['ls-files', '-z'], { cwd: repo.directory, encoding: 'utf8' })
    .split('\0').filter(Boolean), ['.gitignore'])
  const result = spawnSync(process.execPath, [checker], { cwd: repo.directory, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.ok(result.stdout.includes('Git hygiene passed'))
  for (const file of files) assert.equal(readFileSync(path.join(repo.directory, file), 'utf8'), 'fixture\n')
})
