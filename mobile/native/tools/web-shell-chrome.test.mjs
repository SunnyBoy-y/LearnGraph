import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(new URL('../../../frontend/package.json', import.meta.url))
const { JSDOM } = require('jsdom')
const source = readFileSync(new URL('../app/src/main/java/com/learngraph/mobile/ui/web/WebAppScreen.kt', import.meta.url), 'utf8')
const connectionSource = readFileSync(new URL('../app/src/main/java/com/learngraph/mobile/ui/web/ConnectionSettingsBridge.kt', import.meta.url), 'utf8')
const menuScript = readFileSync(new URL('../app/src/main/assets/native-connection-menu.js', import.meta.url), 'utf8')

// Structural regression checks; Android rendering still requires device acceptance.
test('native shell does not restore the duplicate toolbar or floating composer obstruction', () => {
  assert.ok(!source.includes('.align(Alignment.BottomEnd)'))
  assert.ok(!source.includes('Uri.parse(authState.baseUrl).host.orEmpty()'))
  assert.ok(!source.includes('IconButton(onClick = onOpenConnectionSettings'))
  assert.ok(source.includes('ConnectionSettingsBridge.install(this, app.api.baseUrl)'))
})

test('connection navigation keeps the existing draft handoff', () => {
  assert.ok(source.includes('leaveWeb(onOpenConnectionSettings)'))
  assert.ok(source.includes('NativeComposerHandoff.captureReturn'))
})

test('connection settings are scoped to the configured main-frame origin', () => {
  assert.ok(connectionSource.includes('setOf(origin)'))
  assert.ok(connectionSource.includes('mainFrame && WebShellPolicy.origin(source.toString()) == origin'))
  assert.ok(connectionSource.includes('WebDownloadPolicy.sameOrigin(view.url.orEmpty(), server)'))
})

test('keyboard avoidance remains without a hardcoded light download pill', () => {
  assert.ok(source.includes('.imePadding()'))
  assert.ok(source.includes('.navigationBarsPadding()'))
  assert.ok(!source.includes('Color(0xEFFFFFFF)'))
  assert.ok(!source.includes('Color(0xFF2A2E35)'))
})

function fixture({ english = false, native = true, open = true, menu = true, template = true } = {}) {
  const dom = new JSDOM(`<!doctype html><button class="sidebar-user-menu" aria-label="${english ? 'Open user menu' : '打开用户菜单'}" aria-expanded="${open}" aria-controls="account-menu">Profile</button>${menu ? `<div id="account-menu" role="menu">${template ? '<div class="inherited-menu-item" role="menuitem" tabindex="-1"><svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg><span>Settings</span></div><div role="menuitem" tabindex="-1">Sign out</div>' : ''}</div>` : ''}`, {
    url: 'https://server.test/w/workspace/chat/new',
    runScripts: 'outside-only',
  })
  const { window } = dom
  const calls = []
  const observers = []
  const MutationObserver = window.MutationObserver
  window.MutationObserver = class extends MutationObserver {
    constructor(callback) {
      super(callback)
      observers.push(this)
    }
  }
  if (native) window.LearnGraphConnection = { postMessage: value => calls.push(value) }
  window.eval(menuScript)
  return { dom, window, calls, observers, item: () => window.document.querySelector('[data-native-connection-settings]') }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

async function usingFixture(options, run) {
  const f = fixture(options)
  try {
    await run(f)
    await flush()
  } finally {
    for (const observer of f.observers) observer.disconnect()
    f.dom.window.close()
  }
}

test('server connection is inserted in the associated avatar menu and inherits its theme', async () => {
  await usingFixture({}, async f => {
    const item = f.item()
    assert.ok(item)
    assert.equal(item.getAttribute('role'), 'menuitem')
    assert.equal(item.className, 'inherited-menu-item')
    assert.equal(item.previousElementSibling.textContent, 'Settings')
    assert.equal(item.querySelector('span').textContent, '服务器连接')
    assert.equal(item.lastElementChild.textContent, 'server.test')
    assert.equal(item.lastElementChild.title, 'https://server.test')
  })
})

test('the same avatar entry uses the English label for an English menu', async () => {
  await usingFixture({ english: true }, async f => {
    assert.equal(f.item().querySelector('span').textContent, 'Server connection')
  })
})

test('ordinary non-native webpages do not receive a dead connection action', async () => {
  await usingFixture({ native: false }, async f => {
    assert.equal(f.item(), null)
    assert.equal(f.window.__lgConnectionMenu, undefined)
  })
})

test('closed avatar menus receive the entry when they open', async () => {
  await usingFixture({ open: false }, async f => {
    assert.equal(f.item(), null)
    f.window.document.querySelector('button').setAttribute('aria-expanded', 'true')
    await flush()
    assert.ok(f.item())
  })
})

test('an avatar menu mounted after script installation is enhanced', async () => {
  await usingFixture({ menu: false }, async f => {
    const menu = f.window.document.createElement('div')
    menu.id = 'account-menu'
    menu.setAttribute('role', 'menu')
    const template = f.window.document.createElement('div')
    template.setAttribute('role', 'menuitem')
    template.textContent = 'Settings'
    menu.append(template)
    f.window.document.body.append(menu)
    await flush()
    assert.ok(f.item())
  })
})

test('reinstalling the script and reopening a menu never duplicate the action', async () => {
  await usingFixture({}, async f => {
    f.window.eval(menuScript)
    const trigger = f.window.document.querySelector('button')
    trigger.setAttribute('aria-expanded', 'false')
    await flush()
    trigger.setAttribute('aria-expanded', 'true')
    await flush()
    assert.equal(f.window.document.querySelectorAll('[data-native-connection-settings]').length, 1)
  })
})

test('clicking the entry calls the native bridge once and requests menu dismissal', async () => {
  await usingFixture({}, async f => {
    let dismissals = 0
    f.window.document.addEventListener('keydown', event => { if (event.key === 'Escape') dismissals++ })
    f.item().click()
    assert.deepEqual(f.calls, ['open'])
    assert.equal(dismissals, 1)
  })
})

test('both Enter and Space activate the focused connection entry', async () => {
  await usingFixture({}, async f => {
    for (const key of ['Enter', ' ']) {
      const event = new f.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      f.item().dispatchEvent(event)
      assert.equal(event.defaultPrevented, true)
    }
    assert.deepEqual(f.calls, ['open', 'open'])
  })
})

test('keyboard navigation crosses the inserted item without activating it', async () => {
  await usingFixture({}, async f => {
    const menu = f.window.document.getElementById('account-menu')
    const first = menu.querySelector('[role="menuitem"]')
    first.focus()
    const down = new f.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    first.dispatchEvent(down)
    assert.equal(down.defaultPrevented, true)
    assert.equal(f.window.document.activeElement, f.item())
    assert.ok(f.item().hasAttribute('data-highlighted'))
    f.item().dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    assert.equal(f.window.document.activeElement, first)
    assert.equal(f.item().hasAttribute('data-highlighted'), false)
    assert.deepEqual(f.calls, [])
  })
})

test('detached menu actions cannot navigate after their menu has unmounted', async () => {
  await usingFixture({}, async f => {
    const item = f.item()
    f.window.document.getElementById('account-menu').remove()
    item.click()
    assert.deepEqual(f.calls, [])
  })
})

test('unrelated menus and empty account menus are left intact', async () => {
  await usingFixture({ menu: false }, async f => {
    const unrelated = f.window.document.createElement('div')
    unrelated.setAttribute('role', 'menu')
    unrelated.textContent = 'Message actions'
    f.window.document.body.append(unrelated)
    await flush()
    assert.equal(f.item(), null)
    assert.equal(unrelated.textContent, 'Message actions')
  })
  await usingFixture({ template: false }, async f => {
    assert.equal(f.item(), null)
  })
})
