import { describe, it, expect } from 'vitest'
import {
  calculateProfileCompletion,
  extractEducationCgpa,
  getProfileCompletionBreakdown,
} from './profileCompletion'

const fullProfile = {
  personal_info: {
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    phone: '+911234567890',
    location: 'Pune',
  },
  education: [
    {
      institution: 'National Institute of Technology',
      degree: 'B.Tech',
      field: 'Computer Science',
      cgpa: '8.9 / 10',
    },
  ],
  skills: [
    'Python',
    'React',
    'TypeScript',
    'SQL',
    'Docker',
    'FastAPI',
    'Git',
    'Linux',
    'REST',
    'Testing',
  ],
  experience: [
    { title: 'Software Engineer Intern', company: 'Acme Corp' },
    { title: 'Research Assistant', company: 'NIT Lab' },
  ],
}

describe('profileCompletion', () => {
  it('returns 0% and all section missing items for an empty profile', () => {
    const breakdown = getProfileCompletionBreakdown({})
    expect(breakdown.percentage).toBe(0)
    expect(calculateProfileCompletion({})).toBe(0)
    expect(breakdown.missingItems.map((item) => item.anchor)).toEqual([
      '#personal',
      '#education',
      '#education',
      '#skills',
      '#experience',
    ])
  })

  it('reaches 100% using only editable My Profile fields (Personal, Education+CGPA, 10 Skills, 2 Experience)', () => {
    const breakdown = getProfileCompletionBreakdown(fullProfile)
    expect(breakdown.percentage).toBe(100)
    expect(breakdown.missingItems).toEqual([])
  })

  it('ignores non-editable projects, certifications, and jee_rank when scoring', () => {
    const withExtras = {
      ...fullProfile,
      projects: [{ name: 'Compiler' }],
      certifications: [{ name: 'AWS' }],
      jee_rank: '1200',
    }
    expect(calculateProfileCompletion(withExtras)).toBe(100)

    const withoutExtras = { ...fullProfile }
    expect(calculateProfileCompletion(withoutExtras)).toBe(100)
  })

  it('scores 82% and lists CGPA and remaining skills when CGPA is missing and 8 skills are present', () => {
    const profile = {
      ...fullProfile,
      education: [{ institution: 'NIT', degree: 'B.Tech' }],
      skills: fullProfile.skills.slice(0, 8),
    }

    const breakdown = getProfileCompletionBreakdown(profile)
    expect(breakdown.percentage).toBe(82)
    expect(breakdown.missingItems).toEqual([
      {
        id: 'cgpa',
        label: 'Add CGPA',
        section: 'Education',
        anchor: '#education',
      },
      {
        id: 'skills',
        label: 'Add 2 more skills',
        section: 'Skills',
        anchor: '#skills',
      },
    ])
  })

  it('derives CGPA from education[].cgpa or education[].grade', () => {
    expect(extractEducationCgpa([{ institution: 'NIT', cgpa: '8.9' }])).toBe(
      '8.9',
    )
    expect(
      extractEducationCgpa([
        { institution: 'NIT', cgpa: '', grade: '3.8 / 4.0' },
      ]),
    ).toBe('3.8 / 4.0')
    expect(extractEducationCgpa([{ institution: 'NIT', cgpa: 9.1 }])).toBe(9.1)
    expect(extractEducationCgpa([{ institution: 'NIT' }])).toBeNull()

    const withGradeOnly = {
      ...fullProfile,
      education: [{ institution: 'NIT', grade: '3.9 / 4.0' }],
    }
    expect(calculateProfileCompletion(withGradeOnly)).toBe(100)
  })

  it('uses singular labels when 1 personal field, 1 skill, or 1 experience is missing', () => {
    const profile = {
      ...fullProfile,
      personal_info: {
        ...fullProfile.personal_info,
        phone: '',
      },
      skills: fullProfile.skills.slice(0, 9),
      experience: fullProfile.experience.slice(0, 1),
    }

    const breakdown = getProfileCompletionBreakdown(profile)
    expect(breakdown.missingItems).toEqual([
      {
        id: 'personal-phone',
        label: 'Add phone number',
        section: 'Personal Information',
        anchor: '#personal',
      },
      {
        id: 'skills',
        label: 'Add 1 more skill',
        section: 'Skills',
        anchor: '#skills',
      },
      {
        id: 'experience',
        label: 'Add 1 more experience',
        section: 'Experience',
        anchor: '#experience',
      },
    ])
  })
})
