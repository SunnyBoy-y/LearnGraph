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

test('keeps maintained sources, fixtures, generators, and lockfiles versioned', (t) => {
  const repo = repository(t)
  const files = [
    'artifacts/lg08film/movie.py', 'artifacts/lg08film/native3.py',
    'artifacts/lg08film/reel.py', 'artifacts/lg08film/score.py',
    'frontend/scripts/fixtures/composer-refresh.tsx',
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
  repo.write('artifacts/local-check/results.json')
  repo.write('logs/local.log')
  repo.add('--all')
  assert.deepEqual(ignoredTrackedFiles(repo.directory), [])
  const result = spawnSync(process.execPath, [checker], { cwd: repo.directory, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.ok(result.stdout.includes('Git hygiene passed'))
  assert.equal(readFileSync(path.join(repo.directory, 'logs/local.log'), 'utf8'), 'fixture\n')
})
