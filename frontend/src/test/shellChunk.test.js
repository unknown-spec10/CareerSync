import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// F8b: framer-motion's `motion.*` runtime is the heaviest dependency in the
// build (≈111 kB raw / ≈36 kB gzip). It used to sit in the entry chunk because
// the shell imported `motion` for a mount fade and an `AnimatePresence` menu,
// although no `layout`/`layoutId` exists anywhere in `src/`.
//
// The shell now animates in CSS, and the entry may import only framer-motion's
// config-only export (`MotionConfig`, ≈1.4 kB raw / ≈0.6 kB gzip), which keeps
// `reducedMotion="user"` global for the lazily loaded pages that still use
// `motion.*`. Everything else — `motion`, `AnimatePresence`, `m`, `LazyMotion`,
// hooks — belongs behind a `React.lazy` chunk boundary.
//
// This guard walks the *static* import graph from the entry. Dynamic imports are
// deliberately not followed: that is exactly the chunk boundary being protected.

const SOURCE_ROOT = path.resolve('src')
const ENTRY = 'src/app/App.jsx'

// Reported when the graph is walked, so the failure names what the finding was
// about rather than only listing offenders.
const SHELL_FILES = [
  'src/app/App.jsx',
  'src/shared/components/Hero.jsx',
  'src/shared/components/Navbar.jsx',
  'src/shared/components/LoadingTransition.jsx',
]

// These three became CSS-only: not even the config export is needed there.
const CSS_ONLY_SHELL_FILES = SHELL_FILES.filter((file) => file !== ENTRY)

// The only framer-motion export allowed in the entry chunk.
const CONFIG_ONLY_EXPORTS = new Set(['MotionConfig'])

const relative = (file) => path.relative(process.cwd(), file).split(path.sep).join('/')
const read = (file) => fs.readFileSync(path.resolve(file), 'utf8')

function staticImports(source) {
  const specifiers = []
  for (const pattern of [/from\s+['"](\.[^'"]+)['"]/g, /\bimport\s+['"](\.[^'"]+)['"]/g]) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1])
  }
  return specifiers
}

function resolveModule(fromFile, specifier) {
  if (specifier.endsWith('.css')) return null
  const base = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [base, `${base}.js`, `${base}.jsx`, path.join(base, 'index.js'), path.join(base, 'index.jsx')]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  // A specifier this scan cannot resolve would silently shrink the graph it
  // checks, so fail loudly instead of skipping it.
  throw new Error(`${relative(fromFile)} imports ${specifier}, which this scan cannot resolve`)
}

function eagerClosure(entry) {
  const seen = new Set()
  const queue = [path.resolve(entry)]
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file)) continue
    seen.add(file)
    if (file.endsWith('.css') || file.includes('.test.')) continue
    for (const specifier of staticImports(fs.readFileSync(file, 'utf8'))) {
      const resolved = resolveModule(file, specifier)
      if (resolved) queue.push(resolved)
    }
  }
  return [...seen].map(relative).sort()
}

// The clause between `import` and `from 'framer-motion'`, one per import.
// Anchored backwards from the specifier so a multi-line import of a different
// module cannot be swallowed into the clause.
function framerImportClauses(source) {
  const clauses = []
  for (const match of source.matchAll(/from\s+['"]framer-motion['"]/g)) {
    const start = source.lastIndexOf('import', match.index)
    if (start === -1) continue
    clauses.push(source.slice(start + 'import'.length, match.index).trim())
  }
  return clauses
}

function namedSpecifiers(clause) {
  const named = clause.match(/^\{([^}]*)\}$/)
  if (!named) return null // default, namespace or mixed import
  return named[1]
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
}

// Every `prefers-reduced-motion: reduce` block body in a stylesheet, so a rule
// can be asserted without pinning the surrounding layout of the file.
function reduceMotionBlocks(css) {
  const blocks = []
  let index = 0
  while ((index = css.indexOf('@media (prefers-reduced-motion: reduce)', index)) !== -1) {
    const open = css.indexOf('{', index)
    if (open === -1) break
    let depth = 0
    let cursor = open
    for (; cursor < css.length; cursor += 1) {
      if (css[cursor] === '{') depth += 1
      else if (css[cursor] === '}') {
        depth -= 1
        if (depth === 0) break
      }
    }
    blocks.push(css.slice(open + 1, cursor))
    index = cursor
  }
  return blocks
}

describe('entry chunk stays free of the framer-motion runtime', () => {
  it('finds the four shell components in the eager import graph', () => {
    // Without this the scan could pass by the entry no longer importing them.
    const closure = eagerClosure(ENTRY)
    for (const file of SHELL_FILES) {
      expect(closure, `${file} is no longer reachable from ${ENTRY} by a static import`).toContain(file)
    }
  })

  it('imports, at most, the config-only export from the eager graph', () => {
    const offenders = []
    for (const file of eagerClosure(ENTRY)) {
      for (const clause of framerImportClauses(read(file))) {
        const names = namedSpecifiers(clause)
        const illegal = names ? names.filter((name) => !CONFIG_ONLY_EXPORTS.has(name)) : [clause]
        if (illegal.length > 0) offenders.push(`${file}: import ${clause} from 'framer-motion'`)
      }
    }
    expect(
      offenders,
      offenders.length
        ? `The entry chunk may only import MotionConfig from framer-motion; these pull the ` +
          `\`motion.*\` runtime (~111 kB raw / ~36 kB gzip) into the first download. Animate with ` +
          `CSS (.app-reveal / .app-collapse in src/app/index.css) or move the component behind a ` +
          `React.lazy chunk:\n\n${offenders.join('\n')}`
        : ''
    ).toEqual([])
  })

  it.each(CSS_ONLY_SHELL_FILES)('%s animates in CSS and does not import framer-motion', (file) => {
    expect(framerImportClauses(read(file))).toEqual([])
  })

  it('keeps reducedMotion="user" global for the lazily loaded pages', () => {
    // The config export is only worth its ~0.6 kB if it is actually applied.
    expect(read(ENTRY)).toMatch(/<MotionConfig\s+reducedMotion="user">/)
  })
})

describe('shell motion falls back to the end state under reduced motion', () => {
  const css = read(path.join(SOURCE_ROOT, 'app/index.css'))

  it('declares the CSS entrance animation the shell uses', () => {
    expect(css).toMatch(/\.app-reveal\s*{[\s\S]*?animation:/)
  })

  it('disables that animation inside prefers-reduced-motion: reduce', () => {
    // The base layer only neutralises Tailwind's loop classes and spatial
    // transitions, so a new keyframe animation must opt out explicitly.
    expect(reduceMotionBlocks(css).join('\n')).toMatch(/\.app-reveal\b[^{}]*{[^{}]*animation:\s*none/)
  })
})
