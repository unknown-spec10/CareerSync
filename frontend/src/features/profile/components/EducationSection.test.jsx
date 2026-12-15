import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import EducationSection from './EducationSection'

describe('EducationSection', () => {
  it('displays CGPA from edu.cgpa or edu.grade on education cards', () => {
    render(
      <EducationSection
        education={[
          { institution: 'NIT', degree: 'B.Tech', cgpa: '8.9 / 10' },
          { institution: 'MIT', degree: 'MS', grade: '3.9 / 4.0' },
        ]}
      />
    )

    expect(screen.getByText('CGPA: 8.9 / 10')).toBeInTheDocument()
    expect(screen.getByText('CGPA: 3.9 / 4.0')).toBeInTheDocument()
  })

  it('adds a new education entry with an optional CGPA value', async () => {
    const user = userEvent.setup()
    const onAdd = vi.fn()

    render(<EducationSection education={[]} editing onAdd={onAdd} />)

    await user.click(screen.getByRole('button', { name: /add education/i }))
    await user.type(screen.getByLabelText('Institution'), 'National Institute of Technology')
    await user.type(screen.getByLabelText('Degree'), 'B.Tech')
    await user.type(screen.getByLabelText('Field of Study'), 'Computer Science')
    await user.type(screen.getByLabelText('CGPA'), '8.9 / 10')
    await user.type(screen.getByLabelText('Start Date'), 'Aug 2022')
    await user.type(screen.getByLabelText('End Date'), 'May 2026')
    await user.click(screen.getByRole('button', { name: /^add$/i }))

    expect(onAdd).toHaveBeenCalledWith({
      institution: 'National Institute of Technology',
      degree: 'B.Tech',
      field: 'Computer Science',
      cgpa: '8.9 / 10',
      start_date: 'Aug 2022',
      end_date: 'May 2026',
    })
  })

  it('pre-fills CGPA when editing an existing entry and persists updates or clears', async () => {
    const user = userEvent.setup()
    const onUpdate = vi.fn()

    render(
      <EducationSection
        education={[
          {
            institution: 'NIT',
            degree: 'B.Tech',
            field: 'CS',
            grade: '8.5',
            start_date: '2022',
            end_date: '2026',
          },
        ]}
        editing
        onUpdate={onUpdate}
      />
    )

    await user.click(screen.getByRole('button', { name: /edit nit/i }))
    const cgpaInput = screen.getByLabelText('CGPA')
    expect(cgpaInput).toHaveValue('8.5')

    await user.clear(cgpaInput)
    await user.type(cgpaInput, '9.1 / 10')
    await user.click(screen.getByRole('button', { name: /^update$/i }))

    expect(onUpdate).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        institution: 'NIT',
        cgpa: '9.1 / 10',
      })
    )

    await user.click(screen.getByRole('button', { name: /edit nit/i }))
    await user.clear(screen.getByLabelText('CGPA'))
    await user.click(screen.getByRole('button', { name: /^update$/i }))

    expect(onUpdate).toHaveBeenLastCalledWith(
      0,
      expect.objectContaining({
        institution: 'NIT',
        cgpa: null,
        grade: null,
      })
    )
  })
})
