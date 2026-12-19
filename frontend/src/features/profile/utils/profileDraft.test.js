import { describe, it, expect } from 'vitest'
import {
  buildProfileEditSnapshot,
  formatSectionList,
  getModifiedProfileSections,
  getPopulatedTemplateSections,
} from './profileDraft'

const baseProfile = {
  full_name: 'Ada Lovelace',
  phone: '+911234567890',
  location: 'Pune',
}

const baseSections = {
  skills: ['Python', 'React'],
  education: [
    {
      institution: 'MIT',
      degree: 'BSc',
      field: 'Computer Science',
      start_date: '2018',
      end_date: '2022',
    },
  ],
  experience: [
    {
      title: 'Engineer',
      company: 'Acme Corp',
      start_date: '2022',
      end_date: 'Present',
      description: 'Built APIs',
    },
  ],
  summary: 'Backend engineer with Python and React experience.',
}

describe('profileDraft utilities', () => {
  it('returns an empty list when current draft matches the edit-entry snapshot', () => {
    const snapshot = buildProfileEditSnapshot(baseProfile, baseSections)
    const current = {
      personal: { ...baseProfile },
      skills: [...baseSections.skills],
      education: baseSections.education.map((e) => ({ ...e })),
      experience: baseSections.experience.map((e) => ({ ...e })),
      summary: baseSections.summary,
    }
    expect(getModifiedProfileSections(snapshot, current)).toEqual([])
  })

  it('detects edits across each of the five sections and returns clean when reverted', () => {
    const snapshot = buildProfileEditSnapshot(baseProfile, baseSections)

    expect(
      getModifiedProfileSections(snapshot, {
        personal: { ...baseProfile, location: 'Bengaluru' },
        ...baseSections,
      })
    ).toEqual(['Personal Information'])

    expect(
      getModifiedProfileSections(snapshot, {
        personal: { ...baseProfile },
        ...baseSections,
        education: [...baseSections.education, { institution: 'Stanford', degree: 'MS' }],
        skills: ['Python', 'React', 'TypeScript'],
      })
    ).toEqual(['Education', 'Skills'])

    expect(
      getModifiedProfileSections(snapshot, {
        personal: { ...baseProfile, full_name: 'Grace Hopper' },
        education: [],
        experience: [{ ...baseSections.experience[0], title: 'Senior Engineer' }],
        summary: 'Updated summary',
        skills: ['Python'],
      })
    ).toEqual(['Personal Information', 'Education', 'Experience', 'Summary', 'Skills'])
  })

  it('treats missing optional keys and empty strings as equivalent in education/experience records', () => {
    const snapshot = buildProfileEditSnapshot(baseProfile, baseSections)
    const current = {
      personal: { ...baseProfile },
      ...baseSections,
      education: [{ ...baseSections.education[0], cgpa: '' }],
    }
    expect(getModifiedProfileSections(snapshot, current)).toEqual([])
  })

  it('identifies populated starter-template target sections and ignores whitespace-only summaries', () => {
    expect(
      getPopulatedTemplateSections({
        skills: [],
        education: [],
        experience: [],
        summary: '   ',
      })
    ).toEqual([])

    expect(
      getPopulatedTemplateSections({
        skills: ['Python'],
        education: [],
        experience: [{ title: 'Intern' }],
        summary: 'Short summary',
      })
    ).toEqual(['Skills', 'Experience', 'Summary'])

    expect(getPopulatedTemplateSections(baseSections)).toEqual([
      'Skills',
      'Education',
      'Experience',
      'Summary',
    ])
  })

  it('formats section lists naturally with an Oxford comma', () => {
    expect(formatSectionList([])).toBe('')
    expect(formatSectionList(['Skills'])).toBe('Skills')
    expect(formatSectionList(['Skills', 'Education'])).toBe('Skills and Education')
    expect(formatSectionList(['Skills', 'Education', 'Experience', 'Summary'])).toBe(
      'Skills, Education, Experience, and Summary'
    )
  })
})
