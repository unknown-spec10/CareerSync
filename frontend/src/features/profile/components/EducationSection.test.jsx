import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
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

    await user.click(screen.getByRole('button', { name: /start date/i }))
    const startCalendar = screen.getByRole('dialog', { name: 'Start Date calendar' })
    await user.selectOptions(within(startCalendar).getByLabelText('Year'), '2022')
    await user.selectOptions(within(startCalendar).getByLabelText('Month'), '8')
    await user.click(within(startCalendar).getByRole('button', { name: 'Aug 15, 2022' }))

    await user.click(screen.getByRole('button', { name: /end date/i }))
    const endCalendar = screen.getByRole('dialog', { name: 'End Date calendar' })
    await user.selectOptions(within(endCalendar).getByLabelText('Year'), '2026')
    await user.selectOptions(within(endCalendar).getByLabelText('Month'), '5')
    await user.click(within(endCalendar).getByRole('button', { name: 'May 10, 2026' }))

    await user.click(screen.getByRole('button', { name: /^add$/i }))

    expect(onAdd).toHaveBeenCalledWith({
      institution: 'National Institute of Technology',
      degree: 'B.Tech',
      field: 'Computer Science',
      cgpa: '8.9 / 10',
      start_date: '2022-08-15',
      end_date: '2026-05-10',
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

  it('marks empty institution invalid with linked alert, focuses it, and clears error on edit', async () => {
    const user = userEvent.setup()
    const onAdd = vi.fn()

    render(<EducationSection education={[]} editing onAdd={onAdd} />)

    await user.click(screen.getByRole('button', { name: /add education/i }))
    await user.click(screen.getByRole('button', { name: /^add$/i }))

    const institutionInput = screen.getByLabelText('Institution')
    expect(institutionInput).toHaveAttribute('aria-invalid', 'true')
    expect(institutionInput).toHaveAttribute('aria-describedby', 'edu-institution-error')
    expect(institutionInput).toHaveFocus()

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('id', 'edu-institution-error')
    expect(alert).toHaveTextContent('Institution is required.')
    expect(onAdd).not.toHaveBeenCalled()

    await user.type(institutionInput, 'Stanford University')
    expect(institutionInput).toHaveAttribute('aria-invalid', 'false')
    expect(institutionInput).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('marks end date invalid when earlier than start date and focuses edu-end-date', async () => {
    const user = userEvent.setup()
    const onAdd = vi.fn()

    render(<EducationSection education={[]} editing onAdd={onAdd} />)

    await user.click(screen.getByRole('button', { name: /add education/i }))
    await user.type(screen.getByLabelText('Institution'), 'MIT')

    // Pick an end date first, then a later start date to produce an invalid range.
    await user.click(screen.getByRole('button', { name: /end date/i }))
    const endCalendar = screen.getByRole('dialog', { name: 'End Date calendar' })
    await user.selectOptions(within(endCalendar).getByLabelText('Year'), '2022')
    await user.selectOptions(within(endCalendar).getByLabelText('Month'), '5')
    await user.click(within(endCalendar).getByRole('button', { name: 'May 10, 2022' }))

    await user.click(screen.getByRole('button', { name: /start date/i }))
    const startCalendar = screen.getByRole('dialog', { name: 'Start Date calendar' })
    await user.selectOptions(within(startCalendar).getByLabelText('Year'), '2024')
    await user.selectOptions(within(startCalendar).getByLabelText('Month'), '8')
    await user.click(within(startCalendar).getByRole('button', { name: 'Aug 15, 2024' }))

    await user.click(screen.getByRole('button', { name: /^add$/i }))

    const endDateButton = screen.getByRole('button', { name: /end date/i })
    expect(endDateButton).toHaveAttribute('id', 'edu-end-date')
    expect(endDateButton).toHaveAttribute('aria-invalid', 'true')
    expect(endDateButton).toHaveAttribute('aria-describedby', 'edu-end-date-error')
    expect(endDateButton).toHaveFocus()

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('id', 'edu-end-date-error')
    expect(alert).toHaveTextContent('End date cannot be earlier than start date.')
    expect(onAdd).not.toHaveBeenCalled()

    await user.click(screen.getByLabelText(/currently studying here/i))
    expect(endDateButton).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
