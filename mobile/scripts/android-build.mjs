import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const tasks = {
  debug: ':app:assembleDebug',
  compact: ':app:assembleCompact',
  release: ':app:assembleRelease',
  test: ':app:testDebugUnitTest',
  camera: ':app:assembleCompact',
  webshell: ':app:assembleDebug',
}
const task = tasks[process.argv[2] ?? 'compact']
if (!task) throw new Error('Expected debug, compact, release, test, camera or webshell')
const windows = process.platform === 'win32'
const args = [task, '--no-daemon']
// gradlew reads JAVA_HOME itself; passing it through cmd arguments breaks paths with spaces.
const result = spawnSync(windows ? 'gradlew.bat' : 'bash', windows ? args : ['./gradlew', ...args], {
  cwd: fileURLToPath(new URL('../native/', import.meta.url)),
  stdio: 'inherit',
  shell: windows,
})
if (result.error) throw result.error
process.exit(result.status ?? 1)
