import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { compactRuntime } from './compact_runtime.mjs'

test('staged modules retain exports, side effects, loaders, licenses and all resources', async () => {
  const host = await fs.mkdtemp(path.join(os.tmpdir(), 'lgcompact-'))
  try {
    const root = path.join(host, 'runtime-libs')
    const lib = path.join(root, 'three/0.186.1')
    await fs.mkdir(path.join(lib, 'addons'), { recursive: true })
    await fs.writeFile(path.join(host, 'desktop_host.py'), '# staged host')
    await fs.writeFile(path.join(host, 'package.json'), '{"type":"module"}')
    await fs.writeFile(path.join(lib, 'core.js'), `/*! Upstream MIT License */
      // Unneeded formatting must disappear, public names must survive.
      export class Renderer { render() { return 42; } }
      export const callback = function DisplayName() { return 42; };
      export const kind = class WidgetName {};
      globalThis.__lgCompactSideEffect = (globalThis.__lgCompactSideEffect || 0) + 1;
      export const resource = new URL('./decoder.wasm', import.meta.url);
      export function load() { return import('./addons/control.js'); }
    `)
    await fs.writeFile(path.join(lib, 'addons/control.js'), 'export const answer = 42;')
    await fs.writeFile(path.join(lib, 'decoder.wasm'), Buffer.from([0, 97, 115, 109]))
    await fs.writeFile(path.join(lib, 'LICENSE'), 'Full upstream license')
    await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({
      imports: { three: 'three/0.186.1/core.js' },
      libraries: { three: { name: 'three', version: '0.186.1', size_bytes: 0 } },
    }))
    const report = await compactRuntime(host)
    assert.ok(report.saved > 0)
    const output = await fs.readFile(path.join(lib, 'core.js'), 'utf8')
    assert.match(output, /Upstream MIT License/)
    const module = await import(pathToFileURL(path.join(lib, 'core.js')))
    assert.equal(module.Renderer.name, 'Renderer')
    assert.equal(new module.Renderer().render(), 42)
    assert.equal(module.callback.name, 'DisplayName')
    assert.equal(module.kind.name, 'WidgetName')
    assert.equal(globalThis.__lgCompactSideEffect, 1)
    assert.equal((await module.load()).answer, 42)
    assert.equal(module.resource.pathname.split('/').at(-1), 'decoder.wasm')
    assert.deepEqual(await fs.readFile(module.resource), Buffer.from([0, 97, 115, 109]))
    assert.equal(await fs.readFile(path.join(lib, 'LICENSE'), 'utf8'), 'Full upstream license')
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'))
    let actual = 0
    for (const relative of ['core.js', 'addons/control.js', 'decoder.wasm', 'LICENSE']) {
      actual += (await fs.stat(path.join(lib, relative))).size
    }
    assert.equal(manifest.total_size_bytes, actual)
    assert.equal(manifest.libraries.three.size_bytes, actual)
    assert.equal(manifest.imports.three, 'three/0.186.1/core.js')
    assert.equal((await compactRuntime(host)).saved, 0)
  } finally {
    delete globalThis.__lgCompactSideEffect
    await fs.rm(host, { recursive: true, force: true })
  }
})

test('refuses a directory without a staged host before changing it', async () => {
  const host = await fs.mkdtemp(path.join(os.tmpdir(), 'lgcompact-'))
  try {
    await assert.rejects(compactRuntime(host), /ENOENT/)
  } finally {
    await fs.rm(host, { recursive: true, force: true })
  }
})
