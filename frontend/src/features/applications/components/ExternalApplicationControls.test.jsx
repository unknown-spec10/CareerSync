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

    const select = within(lane).getByLabelText('Status for SDE Intern')
    expect(select.id).toBeTruthy()
    expect(lane.querySelector(`label[for="${CSS.escape(select.id)}"]`)).toBeInTheDocument()
    await userEvent.selectOptions(select, 'applied')
    expect(onExternalStatusChange).toHaveBeenCalledWith(applications[0], 'applied')

    const notes = within(lane).getByLabelText('Notes for SDE Intern')
    expect(notes.id).toBeTruthy()
    expect(lane.querySelector(`label[for="${CSS.escape(notes.id)}"]`)).toBeInTheDocument()

    const saveBtn = within(lane).getByRole('button', { name: 'Save notes for SDE Intern' })
    expect(saveBtn.closest('label')).toBeNull()

    await userEvent.clear(notes)
    await userEvent.type(notes, 'Interview scheduled')
    await userEvent.click(saveBtn)
    expect(onSaveNotes).toHaveBeenCalledWith(applications[0], 'Interview scheduled')
  })

  it('scopes external card controls to roleTitle across multiple cards and keeps Save notes outside label', () => {
    const applications = [
      {
        id: 1,
        application_id: 1,
        job_id: 55,
        job_title: 'Frontend Engineer',
        company: 'Acme',
        status: 'saved',
        source_type: 'external',
        job_is_active: true,
        apply_url: 'https://acme.example/jobs/55',
        notes: '',
      },
      {
        id: 2,
        application_id: 2,
        job_id: 56,
        job_title: 'Backend Engineer',
        company: 'Globex',
        status: 'in_progress',
        source_type: 'external',
        job_is_active: true,
        apply_url: 'https://globex.example/jobs/56',
        notes: '',
      },
    ]

    render(
      <MemoryRouter>
        <ApplicationTracker applications={applications} pendingStatusIds={new Set()} />
      </MemoryRouter>
    )

    const lane = screen.getByRole('region', { name: 'In Progress' })

    const frontendApply = within(lane).getByRole('link', { name: 'Apply on Company Site for Frontend Engineer' })
    const backendApply = within(lane).getByRole('link', { name: 'Apply on Company Site for Backend Engineer' })
    expect(frontendApply).toHaveAttribute('href', 'https://acme.example/jobs/55')
    expect(backendApply).toHaveAttribute('href', 'https://globex.example/jobs/56')

    const frontendStatus = within(lane).getByLabelText('Status for Frontend Engineer')
    const backendStatus = within(lane).getByLabelText('Status for Backend Engineer')
    expect(frontendStatus.id).not.toBe(backendStatus.id)

    const frontendNotes = within(lane).getByLabelText('Notes for Frontend Engineer')
    const backendNotes = within(lane).getByLabelText('Notes for Backend Engineer')
    expect(frontendNotes.id).not.toBe(backendNotes.id)

    const frontendSave = within(lane).getByRole('button', { name: 'Save notes for Frontend Engineer' })
    const backendSave = within(lane).getByRole('button', { name: 'Save notes for Backend Engineer' })
    expect(frontendSave.closest('label')).toBeNull()
    expect(backendSave.closest('label')).toBeNull()
  })

  it('disambiguates duplicate role titles with company name and falls back to Untitled role', () => {
    const applications = [
      {
        id: 1,
        application_id: 1,
        job_id: 71,
        job_title: 'Software Engineer',
        company: 'Acme',
        status: 'saved',
        source_type: 'external',
        job_is_active: true,
        apply_url: 'https://acme.example/jobs/71',
        notes: '',
      },
      {
        id: 2,
        application_id: 2,
        job_id: 72,
        job_title: 'Software Engineer',
        company: 'Globex',
        status: 'saved',
        source_type: 'external',
        job_is_active: true,
        apply_url: 'https://globex.example/jobs/72',
        notes: '',
      },
      {
        id: 3,
        application_id: 3,
        job_id: 73,
        company: 'Initech',
        status: 'saved',
        source_type: 'external',
        job_is_active: true,
        apply_url: 'https://initech.example/jobs/73',
        notes: '',
      },
    ]

    render(
      <MemoryRouter>
        <ApplicationTracker applications={applications} pendingStatusIds={new Set()} />
      </MemoryRouter>
    )

    const lane = screen.getByRole('region', { name: 'In Progress' })
    expect(within(lane).getByLabelText('Status for Software Engineer at Acme')).toBeInTheDocument()
    expect(within(lane).getByLabelText('Status for Software Engineer at Globex')).toBeInTheDocument()
    expect(within(lane).getByRole('button', { name: 'Save notes for Software Engineer at Acme' })).toBeInTheDocument()
    expect(within(lane).getByRole('button', { name: 'Save notes for Software Engineer at Globex' })).toBeInTheDocument()
    expect(within(lane).getByRole('link', { name: 'Apply on Company Site for Untitled role' })).toBeInTheDocument()
    expect(within(lane).getByLabelText('Status for Untitled role')).toBeInTheDocument()
  })
})
