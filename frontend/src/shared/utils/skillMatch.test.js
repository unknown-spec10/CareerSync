import { describe, it, expect } from 'vitest'
import { checkSkillMatch, normalizeMatchScore } from './skillMatch'

describe('normalizeMatchScore', () => {
  it('returns null for missing or non-finite inputs instead of fabricating 0', () => {
    expect(normalizeMatchScore(null)).toBeNull()
    expect(normalizeMatchScore(undefined)).toBeNull()
    expect(normalizeMatchScore('')).toBeNull()
    expect(normalizeMatchScore(NaN)).toBeNull()
    expect(normalizeMatchScore('not-a-number')).toBeNull()
  })

  it('normalizes 0-1 decimals and preserves 0-100 percentages', () => {
    expect(normalizeMatchScore(0)).toBe(0)
    expect(normalizeMatchScore(0.924)).toBeCloseTo(92.4)
    expect(normalizeMatchScore(88)).toBe(88)
  })
})

describe('checkSkillMatch', () => {
  it('returns false for missing or empty inputs', () => {
    expect(checkSkillMatch(null, 'React')).toBe(false)
    expect(checkSkillMatch(undefined, 'React')).toBe(false)
    expect(checkSkillMatch([], 'React')).toBe(false)
    expect(checkSkillMatch(['React'], '')).toBe(false)
    expect(checkSkillMatch(['React'], null)).toBe(false)
  })

  it('matches exact skills case-insensitively with surrounding whitespace', () => {
    expect(checkSkillMatch(['  React  ', 'Python'], 'react')).toBe(true)
    expect(checkSkillMatch(['Node.js'], '  NODE.JS ')).toBe(true)
    expect(checkSkillMatch(['Go'], 'go')).toBe(true)
  })

  it('matches on word boundaries without false substring matches', () => {
    expect(checkSkillMatch(['React Native'], 'React')).toBe(true)
    expect(checkSkillMatch(['React'], 'React Native')).toBe(true)
    expect(checkSkillMatch(['SQL Server'], 'SQL')).toBe(true)

    // Partial word substrings must not match across word boundaries.
    expect(checkSkillMatch(['JavaScript'], 'Java')).toBe(false)
    expect(checkSkillMatch(['PostgreSQL'], 'SQL')).toBe(false)
  })

  it('handles skills containing regex metacharacters safely', () => {
    expect(checkSkillMatch(['C++', 'Python'], 'c++')).toBe(true)
    expect(checkSkillMatch(['C#', 'Java'], 'C#')).toBe(true)
    expect(checkSkillMatch(['.NET', 'Azure'], '.net')).toBe(true)
    expect(checkSkillMatch(['Node.js', 'Express'], 'Node.js')).toBe(true)
    expect(checkSkillMatch(['ASP.NET Core'], 'ASP.NET')).toBe(true)
    expect(checkSkillMatch(['NodeXjs'], 'Node.js')).toBe(false)
  })

  it('does not run word-boundary regexes when both skills are shorter than 3 chars', () => {
    expect(checkSkillMatch(['Go'], 'JS')).toBe(false)
    expect(checkSkillMatch(['C'], 'C')).toBe(true)
    expect(checkSkillMatch(['Go lang'], 'Go')).toBe(true)
  })

  it('returns consistent results across repeated calls and large skill vocabularies', () => {
    const candidateSkills = ['JavaScript', 'TypeScript', 'React', 'Node.js', 'Docker', 'Kubernetes']
    for (let i = 0; i < 10; i++) {
      expect(checkSkillMatch(candidateSkills, 'React')).toBe(true)
      expect(checkSkillMatch(candidateSkills, 'Kubernetes')).toBe(true)
      expect(checkSkillMatch(candidateSkills, 'Rust')).toBe(false)
    }

    // Exercise bounded cache eviction with > 500 distinct skill patterns.
    for (let i = 0; i < 600; i++) {
      expect(checkSkillMatch([`custom skill ${i}`], `skill ${i}`)).toBe(true)
      expect(checkSkillMatch([`custom skill ${i}`], `other ${i}`)).toBe(false)
    }
    expect(checkSkillMatch(candidateSkills, 'React')).toBe(true)
    expect(checkSkillMatch(['JavaScript'], 'Java')).toBe(false)
  })
})
