#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const MINIMUM_NODE_MAJOR = 20
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const frontendDir = path.join(repoRoot, 'frontend')
const backendDir = path.join(repoRoot, 'backend')
const sandboxdDir = path.join(repoRoot, 'sandboxd')

function assertSupportedNode() {
  const major = Number.parseInt(process.versions.node.split('.')[0], 10)
  if (!Number.isInteger(major) || major < MINIMUM_NODE_MAJOR) {
    throw new Error(
      `LearnGraph requires Node.js ${MINIMUM_NODE_MAJOR} or newer; found ${process.versions.node}.`,
    )
  }
}

function parseArguments(argv) {
  const options = {
    install: false,
    skipBackend: false,
    skipFrontend: false,
    help: false,
  }

  for (const argument of argv) {
    if (argument === '--') continue
    if (argument === '--install') options.install = true
    else if (argument === '--skip-backend') options.skipBackend = true
    else if (argument === '--skip-frontend') options.skipFrontend = true
    else if (argument === '--help' || argument === '-h') options.help = true
    else throw new Error(`Unknown option: ${argument}`)
  }

  if (options.skipFrontend && options.skipBackend) {
    throw new Error('Both frontend and backend checks were skipped.')
  }
  return options
}

function printHelp() {
  console.log(`Usage: node scripts/check.mjs [options]

Run the frontend, backend, and sandboxd checks used by CI.

Options:
  --install          Install locked dependencies and build backend runtime libraries
  --skip-frontend    Skip frontend lint, tests, and production build
  --skip-backend     Skip backend and sandboxd checks
  -h, --help         Show this help`)
}

function requireFile(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`Required file is missing: ${path.relative(repoRoot, filePath)}`)
  }
}

function npmCommand(args) {
  if (process.platform !== 'win32') return { command: 'npm', args }
  if (process.env.npm_execpath) {
    return {
      command: process.execPath,
      args: [process.env.npm_execpath, ...args],
    }
  }
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', 'npm.cmd', ...args],
  }
}

async function runCommand(label, invocation, cwd, env = process.env) {
  console.log(`\n==> ${label}`)
  const result = await new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      env,
      stdio: 'inherit',
      windowsHide: true,
    })
    child.once('error', (error) => resolve({ code: null, error, signal: null }))
    child.once('exit', (code, signal) => resolve({ code, error: null, signal }))
  })

  if (result.error) {
    console.error(`FAILED: ${label} could not start: ${result.error.message}`)
    return false
  }
  if (result.code !== 0) {
    const detail = result.code === null ? `signal ${result.signal}` : `exit code ${result.code}`
    console.error(`FAILED: ${label} (${detail})`)
    return false
  }
  console.log(`PASSED: ${label}`)
  return true
}

async function main() {
  assertSupportedNode()
  const options = parseArguments(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const failures = []
  let frontendReady = !options.skipFrontend
  let backendReady = !options.skipBackend
  let backendTestsReady = false
  const pythonEnv = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    NLTK_DATA: path.join(repoRoot, 'docker', 'nltk_data'),
  }

  if (!options.skipFrontend) {
    requireFile(path.join(frontendDir, 'package.json'))
    requireFile(path.join(frontendDir, 'package-lock.json'))
    if (options.install) {
      frontendReady = await runCommand(
        'Installing frontend dependencies from package-lock.json',
        npmCommand(['ci']),
        frontendDir,
      )
      if (!frontendReady) failures.push('Frontend dependency installation')
    } else if (!existsSync(path.join(frontendDir, 'node_modules'))) {
      frontendReady = false
      failures.push('Frontend dependencies are missing (run "npm run check:install")')
    }
  }

  if (!options.skipBackend) {
    requireFile(path.join(backendDir, 'pyproject.toml'))
    requireFile(path.join(backendDir, 'uv.lock'))
    if (options.install) {
      const runtimeReady = await runCommand(
        'Installing offline runtime dependencies',
        npmCommand(['ci', '--prefix', 'runtime-libs']),
        repoRoot,
      ) && await runCommand(
        'Building offline runtime libraries',
        { command: process.execPath, args: ['scripts/sync-runtime-libs.mjs'] },
        repoRoot,
      )
      if (!runtimeReady) failures.push('Offline runtime libraries')
      backendReady = await runCommand(
        'Synchronizing backend dependencies from uv.lock',
        { command: 'uv', args: ['sync', '--locked', '--extra', 'test', '--extra', 'voice'] },
        backendDir,
      )
      if (!backendReady) failures.push('Backend dependency synchronization')
    }
  }

  // Catch stale imports and missing fixtures before the longer frontend run.
  if (backendReady) {
    backendTestsReady = await runCommand(
      'Backend test collection',
      {
        command: 'uv',
        args: ['run', '--locked', '--extra', 'test', '--extra', 'voice',
          'pytest', 'tests', '--collect-only', '-q', '-m', 'not integration',
          '--junitxml=test-results/collection.xml'],
      },
      backendDir,
      pythonEnv,
    )
    if (!backendTestsReady) failures.push('Backend test collection')
  }

  if (frontendReady) {
    if (
      !(await runCommand('Frontend lint', npmCommand(['run', 'lint']), frontendDir))
    ) {
      failures.push('Frontend lint')
    }
    if (
      !(await runCommand('Frontend typecheck', npmCommand(['run', 'typecheck']), frontendDir))
    ) {
      failures.push('Frontend typecheck')
    }
    if (
      !(await runCommand('Frontend behavior tests', npmCommand(['run', 'test:ci']), frontendDir))
    ) {
      failures.push('Frontend behavior tests')
    }
    if (
      !(await runCommand(
        'Frontend production build',
        npmCommand(['run', 'build']),
        frontendDir,
      ))
    ) {
      failures.push('Frontend production build')
    }
  }

  if (backendReady) {
    const syntaxCheck = [
      'from pathlib import Path',
      'files = sorted(Path("app").rglob("*.py"))',
      'assert files, "No backend Python files found"',
      '[compile(file.read_bytes(), str(file), "exec") for file in files]',
      'print(f"Syntax checked {len(files)} Python files.")',
    ].join('; ')

    if (
      !(await runCommand(
        'Backend Python syntax',
        { command: 'uv', args: ['run', '--locked', '--extra', 'test', '--extra', 'voice', 'python', '-c', syntaxCheck] },
        backendDir,
        pythonEnv,
      ))
    ) {
      failures.push('Backend Python syntax')
    }

    const importCheck = [
      'from app.main import app',
      'assert app is not None',
      'print("Imported app.main:app successfully.")',
    ].join('; ')
    if (
      !(await runCommand(
        'Backend application import',
        { command: 'uv', args: ['run', '--locked', '--extra', 'test', '--extra', 'voice', 'python', '-c', importCheck] },
        backendDir,
        pythonEnv,
      ))
    ) {
      failures.push('Backend application import')
    }

    if (
      backendTestsReady && !(await runCommand(
        'Backend unit, API, security, and offline voice tests',
        {
          command: 'uv',
          args: [
            'run',
            '--locked',
            '--extra',
            'test',
            '--extra',
            'voice',
            'pytest',
            '-q',
            'tests',
            '-m',
            'not integration',
            '--junitxml=test-results/junit.xml',
          ],
        },
        backendDir,
        pythonEnv,
      ))
    ) {
      failures.push('Backend tests')
    }

    if (
      !(await runCommand(
        'Official Skill package verification',
        {
          command: 'uv',
          args: ['run', '--locked', '--extra', 'test', '--extra', 'voice', 'python', 'scripts/verify_skill_packages.py'],
        },
        backendDir,
        pythonEnv,
      ))
    ) {
      failures.push('Official Skill package verification')
    }
  }

  if (!options.skipBackend) {
    if (
      !(await runCommand(
        'sandboxd unit and contract tests (fake runtime)',
        { command: 'uv', args: ['run', '--locked', '--extra', 'test', 'pytest', 'tests', '-q'] },
        sandboxdDir,
      ))
    ) {
      failures.push('sandboxd tests')
    }
  }

  if (failures.length > 0) {
    console.error('\nChecks failed:')
    for (const failure of failures) console.error(`  - ${failure}`)
    process.exitCode = 1
    return
  }

  console.log('\nAll requested checks passed.')
}

try {
  await main()
} catch (error) {
  console.error(`\nError: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
