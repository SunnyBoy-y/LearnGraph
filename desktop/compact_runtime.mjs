/** Minify only the staged, offline Three.js distribution; never tree-shake addons. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const requireFrontend = createRequire(new URL('../frontend/package.json', import.meta.url))

async function files(directory) {
  const result = []
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Unexpected link in staged runtime: ${target}`)
    if (entry.isDirectory()) result.push(...await files(target))
    else if (entry.isFile()) result.push(target)
  }
  return result
}

export async function compactRuntime(host) {
  host = path.resolve(host)
  await fs.access(path.join(host, 'desktop_host.py'))
  const root = path.join(host, 'runtime-libs')
  const manifestPath = path.join(root, 'manifest.json')
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
  const three = manifest.libraries.three
  if (three.name !== 'three' || !/^\d+\.\d+\.\d+$/.test(three.version)) {
    throw new Error('Review the offline Three.js layout before compacting it')
  }
  // Inspect the complete tree before any write, including version-directory links.
  const tree = await files(root)
  const library = path.join(root, 'three', three.version) + path.sep
  const { transform } = requireFrontend('esbuild')
  let before = 0, after = 0, changed = 0
  for (const file of tree.filter(file => file.startsWith(library) && /\.m?js$/.test(file))) {
    const source = await fs.readFile(file)
    // Syntax compaction can erase named expressions even without identifier
    // minification. Three.js and addons use reflected constructor names.
    const output = Buffer.from((await transform(source.toString('utf8'), {
      sourcefile: file, target: 'es2022', treeShaking: false, keepNames: true,
      // Retain identifiers, class/function names, exports and relative URLs.
      // Whitespace/syntax compaction also keeps worker and loader modules separate.
      minifyWhitespace: true, minifySyntax: true, legalComments: 'inline',
    })).code)
    before += source.length
    after += Math.min(source.length, output.length)
    if (output.length < source.length) {
      await fs.writeFile(file, output)
      changed++
    }
  }
  // Keep the public manifest accurate after changing representations.
  let total = 0
  for (const [name, entry] of Object.entries(manifest.libraries)) {
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid runtime library name')
    const prefix = path.join(root, name) + path.sep
    entry.size_bytes = 0
    for (const file of tree.filter(file => file.startsWith(prefix))) {
      entry.size_bytes += (await fs.stat(file)).size
    }
    total += entry.size_bytes
  }
  manifest.total_size_bytes = total
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  return { changed, before, after, saved: before - after }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (!process.argv[2]) throw new Error(`Usage: node ${fileURLToPath(import.meta.url)} STAGED_HOST`)
  console.log(JSON.stringify(await compactRuntime(process.argv[2])))
}
