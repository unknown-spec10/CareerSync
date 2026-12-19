import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import ApplicationTracker, { mapStatusToColumn } from './ApplicationTracker'

describe('unified tracker external application controls', () => {
  it('maps saved/in-progress statuses into the In Progress lane', () => {
    expect(mapStatusToColumn('saved')).toBe('in_progress')
    expect(mapStatusToColumn('in_progress')).toBe('in_progress')
    expect(mapStatusToColumn('clicked')).toBe('in_progress')
    expect(mapStatusToColumn('applied')).toBe('applied')
  })

  it('shows In Progress lane, closed badge, status select, and notes for external rows', async () => {
    const onExternalStatusChange = vi.fn()
    const onSaveNotes = vi.fn()
    const applications = [
      {
        id: 1,
        application_id: 1,
        job_id: 55,
        job_title: 'SDE Intern',
        company: 'Acme',
        status: 'saved',
        source_type: 'external',
        job_is_active: false,
        apply_url: 'https://acme.example/jobs/55',
        notes: 'Referral pending',
      },
    ]
    render(
      <MemoryRouter>
        <ApplicationTracker
          applications={applications}
          pendingStatusIds={new Set()}
          onExternalStatusChange={onExternalStatusChange}
          onSaveNotes={onSaveNotes}
        />
      </MemoryRouter>
    )

    const lane = screen.getByRole('region', { name: 'In Progress' })
    expect(within(lane).getByText('SDE Intern')).toBeInTheDocument()
    expect(within(lane).getByText('Listing closed')).toBeInTheDocument()
    expect(within(lane).queryByText('Apply on Company Site')).not.toBeInTheDocument()

    const select = within(lane).getByLabelText('Application status')
    await userEvent.selectOptions(select, 'applied')
    expect(onExternalStatusChange).toHaveBeenCalledWith(applications[0], 'applied')

    const notes = within(lane).getByLabelText('Application notes')
    await userEvent.clear(notes)
    await userEvent.type(notes, 'Interview scheduled')
    await userEvent.click(within(lane).getByRole('button', { name: /save notes/i }))
    expect(onSaveNotes).toHaveBeenCalledWith(applications[0], 'Interview scheduled')
  })
})
