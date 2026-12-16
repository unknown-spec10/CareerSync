import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  findDeadErrorStates,
  findDoubleReports,
  scanDirectory,
} from '../../scripts/audit-ui-feedback.mjs'

// Rule 1 is the release guard for the "banner + toast" class. Entries are
// `src/path/file.jsx:line`; keep this empty unless a hit is a proven false
// positive (an auditor finding still needs a human decision).
const ALLOWED = []

const SOURCE_ROOT = path.resolve('src')

const describeFinding = (finding) =>
  `${finding.file}:${finding.line}\n  ${finding.message}\n  ${finding.evidence.join('\n  ')}`

// Fixtures exist so a broken regex cannot make the guard pass silently.
const OFFENDING = `
async function loadThings() {
  try {
    await api.get('/api/things')
  } catch (err) {
    toast.error(getApiError(err, 'Unable to load things'))
    setLoadError(getApiError(err, 'Unable to load things'))
  }
}
`

const CLEAN = `
async function loadThings() {
  try {
    await api.get('/api/things')
  } catch (err) {
    toast.error(getApiError(err, 'Unable to load things'))
    setLoading(false)
  }
}
`

describe('UI feedback: one failure, one channel', () => {
  it('has no un-allowlisted double-report catches', () => {
    const { rules } = scanDirectory(SOURCE_ROOT)
    const offenders = rules['double-report'].filter(
      (finding) => !ALLOWED.includes(`${finding.file}:${finding.line}`),
    )
    const message = offenders.length
      ? `A catch reports the same failure twice. Remove one channel, or add an explicit allowlist entry:\n\n${offenders.map(describeFinding).join('\n\n')}`
      : ''
    expect(offenders, message).toEqual([])
  })

  it('still detects an offending catch fixture', () => {
    const found = findDoubleReports(OFFENDING, 'inline-offending.jsx')
    expect(found).toHaveLength(1)
    expect(found[0].line).toBe(5)
    expect(found[0].evidence[0]).toContain('toast.error')
    expect(found[0].evidence[1]).toContain('setLoadError')
  })

  it('does not flag a catch with a single feedback channel', () => {
    expect(findDoubleReports(CLEAN, 'inline-clean.jsx')).toEqual([])
  })
})

describe('UI feedback: an error state must actually be rendered', () => {
  // Regression for the miss: `console.error` used to count as a "read" of a
  // state named `error`, so a banner state that was never rendered passed.
  const DEAD = `
import React, { useState } from 'react'
export default function Page() {
  const [error, setError] = useState(null)
  const load = async () => {
    try {
      await api.get('/api/things')
    } catch (err) {
      console.error('Error fetching:', err)
      setError('Failed to load')
    }
  }
  return <div onClick={load}>x</div>
}
`

  const RENDERED = `
import React, { useState } from 'react'
export default function Page() {
  const [error, setError] = useState(null)
  const load = async () => setError('Failed to load')
  return (
    <div>
      <button type="button" onClick={load}>Retry</button>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
`

  it('flags an error state that is written but never rendered', () => {
    const found = findDeadErrorStates(DEAD, 'inline-dead.jsx')
    expect(found).toHaveLength(1)
    expect(found[0].message).toContain('"error"')
  })

  it('does not flag a rendered error state', () => {
    expect(findDeadErrorStates(RENDERED, 'inline-rendered.jsx')).toEqual([])
  })

  it('has no dead error state in the app', () => {
    const { rules } = scanDirectory(SOURCE_ROOT)
    const offenders = rules['dead-error-state']
    expect(
      offenders,
      offenders.length
        ? `An error state is set but never rendered — the user sees nothing:\n\n${offenders.map(describeFinding).join('\n\n')}`
        : '',
    ).toEqual([])
  })

  it('has no unexplained silent catch (every console-only catch is marked silent-ok)', () => {
    const { rules } = scanDirectory(SOURCE_ROOT)
    const offenders = rules['silent-catch']
    expect(
      offenders,
      offenders.length
        ? `A catch swallows a failure. Surface it, or justify it with \`// silent-ok: <reason>\`:\n\n${offenders.map(describeFinding).join('\n\n')}`
        : '',
    ).toEqual([])
  })
})
