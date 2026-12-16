import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The app animates with CSS now. `framer-motion` used to be the heaviest
// dependency in the build (≈111 kB raw / ≈36 kB gzip), first in the entry chunk
// and later behind lazy pages. Every page-level entrance animation is now the
// `.app-reveal` utility from `src/app/index.css` (which honours
// `prefers-reduced-motion`), spinners use Tailwind's `animate-spin`, and the
// remaining SVG transition is CSS on `stroke-dashoffset`.
//
// This guard keeps it that way: no source file may import the library, and the
// package must not come back as a dependency.

const SOURCE_ROOT = path.resolve('src')

function sourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'test' || entry.name === 'node_modules') continue
      sourceFiles(full, out)
    } else if (/\.(jsx|js)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const relative = (file) =>
  path.relative(process.cwd(), file).split(path.sep).join('/')
const read = (file) => fs.readFileSync(path.resolve(file), 'utf8')

// Every `prefers-reduced-motion: reduce` block body in a stylesheet, so a rule
// can be asserted without pinning the surrounding layout of the file.
function reduceMotionBlocks(css) {
  const blocks = []
  let index = 0
  while (
    (index = css.indexOf('@media (prefers-reduced-motion: reduce)', index)) !==
    -1
  ) {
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

describe('animation stays in CSS', () => {
  it('no source file imports framer-motion', () => {
    const offenders = sourceFiles(SOURCE_ROOT)
      .filter((file) => /from\s+['"]framer-motion['"]/.test(read(file)))
      .map(relative)
    expect(
      offenders,
      offenders.length
        ? `Animate with CSS (.app-reveal / .app-collapse / animate-spin in src/app/index.css) ` +
            `instead of framer-motion:\n\n${offenders.join('\n')}`
        : '',
    ).toEqual([])
  })

  it('does not depend on framer-motion in package.json', () => {
    const pkg = JSON.parse(read('package.json'))
    const declared = {
      ...(pkg.dependencies || {}),
      ...(pkg.devDependencies || {}),
      ...(pkg.peerDependencies || {}),
    }
    expect(declared['framer-motion']).toBeUndefined()
  })

  it('declares the CSS entrance animation used by pages', () => {
    const css = read(path.join(SOURCE_ROOT, 'app/index.css'))
    expect(css).toMatch(/\.app-reveal\s*{[\s\S]*?animation:/)
  })

  it('disables that animation inside prefers-reduced-motion: reduce', () => {
    // The base layer only neutralises Tailwind's loop classes and spatial
    // transitions, so a new keyframe animation must opt out explicitly.
    const css = read(path.join(SOURCE_ROOT, 'app/index.css'))
    expect(reduceMotionBlocks(css).join('\n')).toMatch(
      /\.app-reveal\b[^{}]*{[^{}]*animation:\s*none/,
    )
  })
})
