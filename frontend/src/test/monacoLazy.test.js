/**
 * Static guard: Monaco must stay behind a lazy boundary.
 *
 * A discussion session never shows an editor, so its page chunk must not drag
 * the ~4.5 MB Monaco bundle in with it. `Interview.jsx` is the only importer,
 * and it must import the editor with `lazy(() => import(...))` rather than a
 * static `import`.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(process.cwd(), 'src')
const INTERVIEW = path.join(ROOT, 'features/interview/components/Interview.jsx')

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return walk(full)
    return /\.(js|jsx)$/.test(entry.name) && !/\.test\./.test(entry.name)
      ? [full]
      : []
  })
}

describe('Monaco stays lazily loaded', () => {
  it('imports EditorPane (and therefore Monaco) only through a dynamic import', () => {
    const source = read(INTERVIEW)
    expect(source).toMatch(/lazy\(\(\) => import\('\.\/EditorPane'\)\)/)
    expect(source).not.toMatch(/^import EditorPane from/m)
    expect(source).not.toMatch(/from '@monaco-editor\/react'/)
    expect(source).not.toMatch(/from 'monaco-editor'/)
  })

  it('has no other static importer of the editor', () => {
    const offenders = walk(ROOT)
      .filter((file) => file !== INTERVIEW && !file.endsWith('EditorPane.jsx'))
      .filter((file) => /^import\s+EditorPane\s+from/m.test(read(file)))
      .map((file) => path.relative(ROOT, file))
    expect(offenders).toEqual([])
  })
})
