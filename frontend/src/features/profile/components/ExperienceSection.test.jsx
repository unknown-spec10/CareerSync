import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ExperienceSection from './ExperienceSection'

describe('ExperienceSection', () => {
  it('adds a new experience entry with dates and description', async () => {
    const user = userEvent.setup()
    const onAdd = vi.fn()

    render(<ExperienceSection experience={[]} editing onAdd={onAdd} />)

    await user.click(screen.getByRole('button', { name: /add experience/i }))
    await user.type(screen.getByLabelText('Job Title'), 'Software Engineering Intern')
    await user.type(screen.getByLabelText('Company'), 'FinStack Labs')

    await user.click(screen.getByRole('button', { name: /start date/i }))
    const startCalendar = screen.getByRole('dialog', { name: 'Start Date calendar' })
    await user.selectOptions(within(startCalendar).getByLabelText('Year'), '2024')
    await user.selectOptions(within(startCalendar).getByLabelText('Month'), '6')
    await user.click(within(startCalendar).getByRole('button', { name: 'Jun 1, 2024' }))

    await user.click(screen.getByRole('button', { name: /end date/i }))
    const endCalendar = screen.getByRole('dialog', { name: 'End Date calendar' })
    await user.selectOptions(within(endCalendar).getByLabelText('Year'), '2024')
    await user.selectOptions(within(endCalendar).getByLabelText('Month'), '8')
    await user.click(within(endCalendar).getByRole('button', { name: 'Aug 31, 2024' }))

    await user.type(screen.getByLabelText('Description'), 'Built API integrations.')
    await user.click(screen.getByRole('button', { name: /^add$/i }))

    expect(onAdd).toHaveBeenCalledWith({
      title: 'Software Engineering Intern',
      company: 'FinStack Labs',
      start_date: '2024-06-01',
      end_date: '2024-08-31',
      description: 'Built API integrations.',
    })
  })

  it('sets per-field errors for empty job title and company and focuses exp-title first', async () => {
    const user = userEvent.setup()
    const onAdd = vi.fn()

    render(<ExperienceSection experience={[]} editing onAdd={onAdd} />)

    await user.click(screen.getByRole('button', { name: /add experience/i }))
    await user.click(screen.getByRole('button', { name: /^add$/i }))

    const titleInput = screen.getByLabelText('Job Title')
    const companyInput = screen.getByLabelText('Company')

    expect(titleInput).toHaveAttribute('id', 'exp-title')
    expect(titleInput).toHaveAttribute('aria-invalid', 'true')
    expect(titleInput).toHaveAttribute('aria-describedby', 'exp-title-error')
    expect(titleInput).toHaveFocus()

    expect(companyInput).toHaveAttribute('id', 'exp-company')
    expect(companyInput).toHaveAttribute('aria-invalid', 'true')
    expect(companyInput).toHaveAttribute('aria-describedby', 'exp-company-error')

    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toHaveAttribute('id', 'exp-title-error')
    expect(alerts[0]).toHaveTextContent('Job title is required.')
    expect(alerts[1]).toHaveAttribute('id', 'exp-company-error')
    expect(alerts[1]).toHaveTextContent('Company is required.')
    expect(onAdd).not.toHaveBeenCalled()

    // Filling title clears only its error; re-submitting focuses company.
    await user.type(titleInput, 'Frontend Engineer')
    expect(titleInput).toHaveAttribute('aria-invalid', 'false')
    expect(companyInput).toHaveAttribute('aria-invalid', 'true')

    await user.click(screen.getByRole('button', { name: /^add$/i }))
    expect(companyInput).toHaveFocus()
  })

  it('marks exp-end-date invalid when end date is earlier than start date and focuses it', async () => {
    const user = userEvent.setup()
    const onAdd = vi.fn()

    render(<ExperienceSection experience={[]} editing onAdd={onAdd} />)

    await user.click(screen.getByRole('button', { name: /add experience/i }))
    await user.type(screen.getByLabelText('Job Title'), 'Backend Engineer')
    await user.type(screen.getByLabelText('Company'), 'Acme Corp')

    await user.click(screen.getByRole('button', { name: /end date/i }))
    const endCalendar = screen.getByRole('dialog', { name: 'End Date calendar' })
    await user.selectOptions(within(endCalendar).getByLabelText('Year'), '2023')
    await user.selectOptions(within(endCalendar).getByLabelText('Month'), '3')
    await user.click(within(endCalendar).getByRole('button', { name: 'Mar 15, 2023' }))

    await user.click(screen.getByRole('button', { name: /start date/i }))
    const startCalendar = screen.getByRole('dialog', { name: 'Start Date calendar' })
    await user.selectOptions(within(startCalendar).getByLabelText('Year'), '2024')
    await user.selectOptions(within(startCalendar).getByLabelText('Month'), '9')
    await user.click(within(startCalendar).getByRole('button', { name: 'Sep 1, 2024' }))

    await user.click(screen.getByRole('button', { name: /^add$/i }))

    const endDateButton = screen.getByRole('button', { name: /end date/i })
    expect(endDateButton).toHaveAttribute('id', 'exp-end-date')
    expect(endDateButton).toHaveAttribute('aria-invalid', 'true')
    expect(endDateButton).toHaveAttribute('aria-describedby', 'exp-end-date-error')
    expect(endDateButton).toHaveFocus()

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('id', 'exp-end-date-error')
    expect(alert).toHaveTextContent('End date cannot be earlier than start date.')
    expect(onAdd).not.toHaveBeenCalled()

    await user.click(screen.getByLabelText(/currently work here/i))
    expect(endDateButton).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
