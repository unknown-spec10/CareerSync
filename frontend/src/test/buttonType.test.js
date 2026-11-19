import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SOURCE_ROOT = path.resolve('src')

// Files that the a11y sweep does not own. The jobs page was rewritten in a
// parallel change and its five remaining buttons are tracked there; remove an
// entry once that file declares every type.
const ALLOWED_FILES = new Set(['src/features/jobs/pages/JobsPage.jsx'])

// A `<button>` inside a form defaults to `submit`, so an interactive control
// that forgets `type` can submit (or reload) the page. Parse the opening tag
// with brace/quote awareness because an onClick arrow (`=>`) must not be
// mistaken for the end of the tag.
export function findButtonTags(source) {
  const tags = []
  let i = 0
  while ((i = source.indexOf('<button', i)) !== -1) {
    const next = source[i + 7]
    if (next && /[A-Za-z0-9_-]/.test(next)) {
      i += 7
      continue
    }
    let j = i + 7
    let braces = 0
    let quote = null
    for (; j < source.length; j += 1) {
      const char = source[j]
      if (quote) {
        if (char === '\\') j += 1
        else if (char === quote) quote = null
        continue
      }
      if (char === "'" || char === '"' || char === '`') quote = char
      else if (char === '{') braces += 1
      else if (char === '}') braces -= 1
      else if (char === '>' && braces === 0) break
    }
    tags.push({ tag: source.slice(i, j + 1), line: source.slice(0, i).split('\n').length })
    i = j + 1
  }
  return tags
}

export function buttonsMissingType(source) {
  return findButtonTags(source).filter(({ tag }) => !/\btype\s*=/.test(tag))
}

const sourceFiles = (directory, out = []) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (entry.name.endsWith('.jsx') && !entry.name.includes('.test.')) out.push(full)
  }
  return out
}

describe('buttons declare their type', () => {
  it('flags a button without type and accepts button/submit/reset', () => {
    expect(buttonsMissingType('<button onClick={go}>Go</button>')).toHaveLength(1)
    expect(buttonsMissingType('<button type="button" onClick={() => go()}>Go</button>')).toEqual([])
    expect(buttonsMissingType('<button type="submit">Save</button>')).toEqual([])
    expect(buttonsMissingType('<button type="reset">Clear</button>')).toEqual([])
  })

  it('still finds a missing type when the tag spans lines', () => {
    const source = '<button\n  onClick={() => go()}\n  className="btn"\n>\n  Go\n</button>'
    const found = buttonsMissingType(source)
    expect(found).toHaveLength(1)
    expect(found[0].line).toBe(1)
  })

  it('has no interactive button without type', () => {
    const offenders = []
    for (const file of sourceFiles(SOURCE_ROOT)) {
      const relative = path.relative(process.cwd(), file).split(path.sep).join('/')
      if (ALLOWED_FILES.has(relative)) continue
      for (const { tag, line } of buttonsMissingType(fs.readFileSync(file, 'utf8'))) {
        offenders.push(`${relative}:${line}\n  ${tag.replace(/\s+/g, ' ').slice(0, 140)}`)
      }
    }
    expect(
      offenders,
      offenders.length
        ? `A <button> is missing an explicit type. Add type="button" (or type="submit" for a real submit control):\n\n${offenders.join('\n\n')}`
        : ''
    ).toEqual([])
  })
})
