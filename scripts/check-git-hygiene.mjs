import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export function ignoredTrackedFiles(cwd = process.cwd()) {
  return execFileSync('git', [
    'ls-files', '--cached', '--ignored', '--exclude-standard', '-z',
  ], { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    .split('\0').filter(Boolean)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const files = ignoredTrackedFiles()
    if (files.length) {
      console.error('Tracked files match Git ignore rules. Remove them from the index with git rm --cached:')
      for (const file of files) console.error(`  ${file}`)
      process.exitCode = 1
    } else {
      console.log('Git hygiene passed: no ignored logs, temporary files, or generated output are tracked.')
    }
  } catch (error) {
    console.error(`Git hygiene check failed: ${error.message}`)
    process.exitCode = 1
  }
}
