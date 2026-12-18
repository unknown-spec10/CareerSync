import { describe, expect, it } from 'vitest'
import {
  FENCE_LANG,
  LANGS,
  LANG_LABEL,
  LIVE_BASE,
  MODE_LABEL,
  MONACO_LANG,
  VALID_LANGS,
  VALID_MODES,
} from './interviewConfig'

describe('interviewConfig', () => {
  it('defines canonical supported languages and labels', () => {
    expect(LANGS).toEqual([
      { value: 'python', label: 'Python 3' },
      { value: 'javascript', label: 'JavaScript' },
      { value: 'cpp', label: 'C++' },
    ])
  })

  it('derives VALID_MODES and VALID_LANGS from canonical lists', () => {
    expect(VALID_MODES).toEqual(new Set(['coding', 'discussion', 'behavioral']))
    expect(VALID_LANGS).toEqual(new Set(['python', 'javascript', 'cpp']))
    expect([...VALID_MODES]).toEqual(Object.keys(MODE_LABEL))
    expect([...VALID_LANGS]).toEqual(LANGS.map((l) => l.value))
  })

  it('exports MODE_LABEL and LANG_LABEL including notes', () => {
    expect(MODE_LABEL).toEqual({
      coding: 'Coding interview',
      discussion: 'System design & discussion',
      behavioral: 'Behavioral (STAR)',
    })
    expect(LANG_LABEL).toEqual({
      python: 'Python 3',
      javascript: 'JavaScript',
      cpp: 'C++',
      notes: 'Design notes',
    })
  })

  it('exports FENCE_LANG and MONACO_LANG for every coding language', () => {
    for (const { value } of LANGS) {
      expect(FENCE_LANG[value]).toBe(value)
      expect(MONACO_LANG[value]).toBe(value)
    }
    expect(FENCE_LANG).toEqual({ python: 'python', javascript: 'javascript', cpp: 'cpp' })
    expect(MONACO_LANG).toEqual({ python: 'python', javascript: 'javascript', cpp: 'cpp' })
  })

  it('exports LIVE_BASE API path', () => {
    expect(LIVE_BASE).toBe('/api/live-interview')
  })
})
