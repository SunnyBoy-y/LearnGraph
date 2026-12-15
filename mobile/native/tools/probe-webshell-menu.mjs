import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'

const adb = join(process.env.ANDROID_HOME || join(homedir(), 'AppData/Local/Android/Sdk'), 'platform-tools/adb.exe')
const pkg = process.env.LG_TEST_PACKAGE || 'com.learngraph.mobile'
const shell = (...args) => execFileSync(adb, ['-s', 'VGLBQCON9LXWVONF', ...args], { timeout: 20_000 }).toString()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const output = resolve(process.env.LG_TEST_OUTPUT || 'logs/android-unified-0163')
mkdirSync(output, { recursive: true })
const pid = shell('shell', 'pidof', pkg).trim().split(/\s+/)[0]
shell('forward', 'tcp:19226', `localabstract:webview_devtools_remote_${pid}`)
const targets = await (await fetch('http://127.0.0.1:19226/json', { signal: AbortSignal.timeout(5_000) })).json()
const target = targets.find(entry => entry.type === 'page' && /^https?:/.test(entry.url))
if (!target) throw new Error('No active LearnGraph WebView page')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
let nextId = 0
const replies = new Map()
ws.onmessage = ({ data }) => {
  const response = JSON.parse(data)
  const callback = replies.get(response.id)
  if (callback) { replies.delete(response.id); callback(response) }
}
async function request(method, params = {}) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { replies.delete(id); reject(Error(`${method} timed out`)) }, 15_000)
    replies.set(id, response => {
      clearTimeout(timer)
      if (response.error || response.result?.exceptionDetails) reject(Error(JSON.stringify(response.error || response.result.exceptionDetails)))
      else resolve(response.result)
    })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) { return (await request('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value }
async function tap(selector) {
  const rect = await evaluate(`(() => {const e=Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e=>{const r=e.getBoundingClientRect();return r.width&&r.height&&r.left>=0&&r.top>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1&&getComputedStyle(e).visibility==='visible'});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
  if (!rect) throw Error(`No visible control: ${selector}`)
  for (const type of ['mousePressed', 'mouseReleased']) await request('Input.dispatchMouseEvent', { type, ...rect, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })
  await sleep(250)
}
try {
  const state = await evaluate(`({width:innerWidth,height:innerHeight,textLength:document.body?.innerText.length,buttons:document.querySelectorAll('button').length,avatars:document.querySelectorAll('.sidebar-user-menu').length,ready:document.readyState,connection:typeof window.LearnGraphConnection,visibility:document.visibilityState,body:{display:getComputedStyle(document.body).display,visibility:getComputedStyle(document.body).visibility,opacity:getComputedStyle(document.body).opacity},root:{height:document.getElementById('root')?.getBoundingClientRect().height,visibility:document.getElementById('root')&&getComputedStyle(document.getElementById('root')).visibility},visibleButtons:Array.from(document.querySelectorAll('button')).filter(e=>e.getBoundingClientRect().width&&e.getBoundingClientRect().height&&getComputedStyle(e).visibility==='visible').length})`)
  console.log(JSON.stringify(state))
  if (!process.argv.includes('--inspect')) {
    if (!await evaluate(`Array.from(document.querySelectorAll('.sidebar-user-menu')).some(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth+1&&getComputedStyle(e).visibility==='visible'})`)) {
      await tap('button[aria-label="打开导航"],button[aria-label="Open navigation"]')
    }
    await tap('.sidebar-user-menu')
    let ready = false
    for (let i = 0; i < 30; i++) {
      ready = await evaluate(`!!document.querySelector('[role=menu] [data-native-connection-settings]')`)
      if (ready) break
      await sleep(100)
    }
    if (!ready) throw Error('Native connection entry is missing from the avatar menu')
    const menu = await evaluate(`(() => {const e=document.querySelector('[data-native-connection-settings]'),p=e.previousElementSibling,r=e.getBoundingClientRect(),s=getComputedStyle(e),t=getComputedStyle(p);return {count:document.querySelectorAll('[data-native-connection-settings]').length,label:e.textContent,font:s.fontFamily,templateFont:t.fontFamily,fontSize:s.fontSize,templateFontSize:t.fontSize,color:s.color,templateColor:t.color,inViewport:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight}})()`)
    if (menu.count !== 1 || !menu.inViewport || menu.font !== menu.templateFont || menu.fontSize !== menu.templateFontSize || menu.color !== menu.templateColor) throw Error(`Menu parity failed: ${JSON.stringify(menu)}`)
    shell('shell', 'screencap', '-p', '/sdcard/lg-unified-menu.png')
    shell('pull', '/sdcard/lg-unified-menu.png', join(output, 'after-menu.png'))
    writeFileSync(join(output, 'menu-state.json'), JSON.stringify({ ...state, menu }, null, 2))
    console.log(JSON.stringify({ menu, passed: true }))
    if (process.argv.includes('--test-connect')) {
      await tap('[data-native-connection-settings]')
      await sleep(800)
      shell('shell', 'uiautomator', 'dump', '/sdcard/lg-unified-connect.xml')
      const xml = shell('shell', 'cat', '/sdcard/lg-unified-connect.xml')
      if (!xml.includes('服务器') || !xml.includes('连接')) throw Error('Connection settings did not open')
      shell('shell', 'screencap', '-p', '/sdcard/lg-unified-connect.png')
      shell('pull', '/sdcard/lg-unified-connect.png', join(output, 'connection-settings.png'))
      shell('shell', 'input', 'keyevent', '4')
      console.log('PASS: avatar connection entry opens native settings')
    }
  }
} finally { ws.close() }
