import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SOURCE_ROOT = path.resolve('src')
// Test files may name the URL as a mock; this scan owns non-test source only.
const OWNER = 'src/shared/api/queries.js'
const APPLICATIONS_URL = '/api/student/applications/jobs'

const sourceFiles = (directory, out = []) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (/\.jsx?$/.test(entry.name) && !entry.name.includes('.test.'))
      out.push(full)
  }
  return out
}

const relative = (file) =>
  path.relative(process.cwd(), file).split(path.sep).join('/')

describe('one owner for the applications read', () => {
  it('names /api/student/applications/jobs only in shared/api/queries.js', () => {
    // Five surfaces used to fetch this endpoint with five different
    // normalisations, so a status write left the others stale. Every consumer
    // reads it through `loadApplications` and `CACHE_KEYS.applications`.
    const offenders = []
    for (const file of sourceFiles(SOURCE_ROOT)) {
      if (relative(file) === OWNER) continue
      if (fs.readFileSync(file, 'utf8').includes(APPLICATIONS_URL))
        offenders.push(relative(file))
    }

    expect(
      offenders,
      offenders.length
        ? `These files name ${APPLICATIONS_URL} directly. Import loadApplications from shared/api/queries.js instead:\n\n${offenders.join('\n')}`
        : '',
    ).toEqual([])
  })

  it('keeps the literal in the one owner, so the scan cannot pass by deleting it', () => {
    expect(fs.readFileSync(path.resolve(OWNER), 'utf8')).toContain(
      APPLICATIONS_URL,
    )
  })
})
