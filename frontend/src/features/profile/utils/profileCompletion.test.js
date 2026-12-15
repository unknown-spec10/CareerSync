import { describe, it, expect } from 'vitest'
import { calculateProfileCompletion } from './profileCompletion'

describe('calculateProfileCompletion', () => {
  it('returns 100 when personal info, education, CGPA, skills, experience, projects, and certifications are complete without jee_rank', () => {
    const score = calculateProfileCompletion({
      personal_info: {
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        phone: '+1-555-0100',
        location: 'London',
      },
      education: [{ degree: 'B.S. Computer Science', institution: 'University of London' }],
      cgpa: 3.9,
      skills: ['Python', 'JavaScript', 'React', 'SQL', 'Git', 'Docker', 'AWS', 'Node.js', 'CSS', 'Testing'],
      experience: [
        { role: 'Software Intern', company: 'Stripe' },
        { role: 'Research Assistant', company: 'Lab' },
      ],
      projects: [
        { name: 'Analytical Engine' },
        { name: 'Compiler' },
      ],
      certifications: [{ name: 'AWS Cloud Practitioner' }],
    })

    expect(score).toBe(100)
  })

  it('splits the 20-point academic weight evenly between education and CGPA', () => {
    expect(
      calculateProfileCompletion({
        education: [{ degree: 'B.S.' }],
      })
    ).toBe(10)

    expect(
      calculateProfileCompletion({
        cgpa: 8.5,
      })
    ).toBe(10)

    expect(
      calculateProfileCompletion({
        education: [{ degree: 'B.S.' }],
        cgpa: 8.5,
      })
    ).toBe(20)
  })
})
