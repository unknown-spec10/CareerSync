import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SOURCE_ROOT = path.resolve('src')
// Test files may name the URLs as mocks; this scan owns non-test source only.
const OWNER = 'src/shared/api/queries.js'
const PROFILE_URL = '/api/student/profile'
const APPLICANT_URL = '/api/student/applicant'

// Matches direct `.get('/api/student/profile')` or `.get('/api/student/applicant')`
// calls (including multiline chains like `api\n  .get(...)`), while allowing
// `PATCH /api/student/profile` mutations and the intentional `?t=` cache-busted
// upload poll in `JobsPage.jsx`.
const RAW_PROFILE_GET_RE = /\.get\s*\(\s*['"`]\/api\/student\/profile['"`]/
const RAW_APPLICANT_GET_RE = /\.get\s*\(\s*['"`]\/api\/student\/applicant(?:[?'"`])/

const sourceFiles = (directory, out = []) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (/\.jsx?$/.test(entry.name) && !entry.name.includes('.test.')) out.push(full)
  }
  return out
}

const relative = (file) => path.relative(process.cwd(), file).split(path.sep).join('/')

describe('one owner for student profile and applicant reads', () => {
  it('allows GET /api/student/profile only in shared/api/queries.js', () => {
    const offenders = []
    for (const file of sourceFiles(SOURCE_ROOT)) {
      if (relative(file) === OWNER) continue
      const content = fs.readFileSync(file, 'utf8')
      if (RAW_PROFILE_GET_RE.test(content)) offenders.push(relative(file))
    }

    expect(
      offenders,
      offenders.length
        ? `These files call GET ${PROFILE_URL} directly. Import loadStudentProfile from shared/api/queries.js and read via useCachedQuery/fetchCachedQuery instead:\n\n${offenders.join('\n')}`
        : ''
    ).toEqual([])
  })

  it('allows GET /api/student/applicant only in shared/api/queries.js', () => {
    const offenders = []
    for (const file of sourceFiles(SOURCE_ROOT)) {
      if (relative(file) === OWNER) continue
      const content = fs.readFileSync(file, 'utf8')
      if (RAW_APPLICANT_GET_RE.test(content)) offenders.push(relative(file))
    }

    expect(
      offenders,
      offenders.length
        ? `These files call GET ${APPLICANT_URL} directly. Import loadStudentApplicant from shared/api/queries.js and read via useCachedQuery/fetchCachedQuery instead:\n\n${offenders.join('\n')}`
        : ''
    ).toEqual([])
  })

  it('keeps both literals in the one owner, so the scan cannot pass by deleting them', () => {
    const ownerSource = fs.readFileSync(path.resolve(OWNER), 'utf8')
    expect(ownerSource).toContain(PROFILE_URL)
    expect(ownerSource).toContain(APPLICANT_URL)
  })
})
