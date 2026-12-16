/**
 * Static guard: Monaco must stay behind a lazy boundary.
 *
 * A discussion session never shows an editor, so its page chunk must not drag
 * the ~4.5 MB Monaco bundle in with it. `Interview.jsx` and `Debrief.jsx` must
 * load `EditorPane` and `DebriefCodeViewer` with `lazy(() => import(...))`,
 * `monacoSetup.js` may only be imported by those lazy Monaco components, and
 * `interviewConfig.js` must stay free of Monaco dependencies.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(process.cwd(), 'src')
const INTERVIEW = path.join(ROOT, 'features/interview/components/Interview.jsx')
const DEBRIEF = path.join(ROOT, 'features/interview/components/Debrief.jsx')
const EDITOR_PANE = path.join(ROOT, 'features/interview/components/EditorPane.jsx')
const DEBRIEF_CODE_VIEWER = path.join(ROOT, 'features/interview/components/DebriefCodeViewer.jsx')
const INTERVIEW_CONFIG = path.join(ROOT, 'features/interview/utils/interviewConfig.js')
const MONACO_SETUP = path.join(ROOT, 'features/interview/utils/monacoSetup.js')

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return walk(full)
    return /\.(js|jsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : []
  })
}

describe('Monaco stays lazily loaded', () => {
  it('imports EditorPane (and therefore Monaco) only through a dynamic import', () => {
    const source = read(INTERVIEW)
    expect(source).toMatch(/lazy\(\(\) => import\('\.\/EditorPane'\)\)/)
    expect(source).not.toMatch(/^import EditorPane from/m)
    expect(source).not.toMatch(/from '@monaco-editor\/react'/)
    expect(source).not.toMatch(/from 'monaco-editor'/)
    expect(source).not.toMatch(/monacoSetup/)
  })

  it('imports DebriefCodeViewer (and therefore Monaco) only through a dynamic import', () => {
    const source = read(DEBRIEF)
    expect(source).toMatch(/lazy\(\(\) => import\('\.\/DebriefCodeViewer'\)\)/)
    expect(source).not.toMatch(/^import DebriefCodeViewer from/m)
    expect(source).not.toMatch(/from '@monaco-editor\/react'/)
    expect(source).not.toMatch(/from 'monaco-editor'/)
    expect(source).not.toMatch(/monacoSetup/)
  })

  it('has no other static importer of EditorPane or DebriefCodeViewer', () => {
    const offenders = walk(ROOT)
      .filter((file) => file !== INTERVIEW && file !== DEBRIEF && file !== EDITOR_PANE && file !== DEBRIEF_CODE_VIEWER)
      .filter((file) => /^import\s+(?:EditorPane|DebriefCodeViewer)\s+from/m.test(read(file)))
      .map((file) => path.relative(ROOT, file))
    expect(offenders).toEqual([])
  })

  it('allows only lazy Monaco components to import monacoSetup.js', () => {
    const allowed = new Set([EDITOR_PANE, DEBRIEF_CODE_VIEWER, MONACO_SETUP])
    const offenders = walk(ROOT)
      .filter((file) => !allowed.has(file))
      .filter((file) => /monacoSetup(?:\.js)?['"]/.test(read(file)))
      .map((file) => path.relative(ROOT, file))
    expect(offenders).toEqual([])
  })

  it('keeps interviewConfig.js free of Monaco dependencies', () => {
    const source = read(INTERVIEW_CONFIG)
    expect(source).not.toMatch(/monaco-editor/)
    expect(source).not.toMatch(/@monaco-editor\/react/)
    expect(source).not.toMatch(/monacoSetup/)
  })
})
