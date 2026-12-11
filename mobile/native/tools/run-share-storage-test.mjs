import { spawn, execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'AppData', 'Local', 'Android', 'Sdk')
const adb = join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
const fixture = (mode) => execFileSync(adb, ['shell', 'am', 'start', '-W', '-n',
  'com.learngraph.mobile.test/com.learngraph.mobile.fixture.ShareFixtureActivity', '--es', 'mode', mode], { encoding: 'utf8' })
const test = spawn(adb, ['shell', 'am', 'instrument', '-w',
  'com.learngraph.mobile.test/com.learngraph.mobile.fixture.ShareStorageRunner'])
let output = ''
let granted = false
test.stdout.on('data', (chunk) => {
  const text = chunk.toString()
  process.stdout.write(text)
  output += text
  if (!granted && output.includes('WAITING_FOR_URI_GRANT')) {
    granted = true
    // Vendor background-start policies may block a sender launched by instrumentation.
    fixture('grant-only')
  }
})
test.stderr.pipe(process.stderr)
test.on('close', (code) => {
  try { fixture('revoke') } finally { process.exitCode = code === 0 && output.includes('PASS:') ? 0 : 1 }
})
