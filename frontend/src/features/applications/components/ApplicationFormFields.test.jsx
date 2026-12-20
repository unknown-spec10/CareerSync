import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import ApplicationFormFields from './ApplicationFormFields'
import { STAGE_OPTIONS } from './ApplicationTracker'
import * as calendarExport from '../../../shared/utils/calendarExport'

const BASE_VALUES = {
  external_title: '',
  external_company: '',
  status: 'applied',
  interview_date: '',
  salary_range: '',
  external_url: '',
  student_notes: '',
}

describe('ApplicationFormFields', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })
  it('renders all seven fields with prefixed IDs, constraints, and custom placeholders for external applications', () => {
    const onFieldChange = vi.fn()
    const onSubmit = vi.fn((e) => e.preventDefault())

    const { container } = render(
      <ApplicationFormFields
        formId="add-external-job-form"
        idPrefix="ext"
        values={BASE_VALUES}
        onFieldChange={onFieldChange}
        onSubmit={onSubmit}
        showExternalFields
        placeholders={{
          title: 'e.g. Software Engineer',
          company: 'e.g. Stripe',
          notes: 'Interview prep topics, recruiter contact, or key requirements...',
        }}
      />
    )

    const form = container.querySelector('form#add-external-job-form')
    expect(form).toBeInTheDocument()

    const titleInput = screen.getByLabelText('Job Title')
    expect(titleInput).toHaveAttribute('id', 'ext-job-title')
    expect(titleInput).toBeRequired()
    expect(titleInput).toHaveAttribute('maxLength', '255')
    expect(titleInput).toHaveAttribute('placeholder', 'e.g. Software Engineer')

    const companyInput = screen.getByLabelText('Company')
    expect(companyInput).toHaveAttribute('id', 'ext-company')
    expect(companyInput).toBeRequired()
    expect(companyInput).toHaveAttribute('maxLength', '255')
    expect(companyInput).toHaveAttribute('placeholder', 'e.g. Stripe')

    const stageSelect = screen.getByLabelText('Stage')
    expect(stageSelect).toHaveAttribute('id', 'ext-stage')
    const optionValues = Array.from(stageSelect.querySelectorAll('option')).map((o) => ({
      value: o.value,
      label: o.textContent,
    }))
    expect(optionValues).toEqual(STAGE_OPTIONS)

    const dateInput = screen.getByLabelText('Interview Date')
    expect(dateInput).toHaveAttribute('id', 'ext-interview-date')
    expect(dateInput).toHaveAttribute('type', 'date')

    const timeInput = screen.getByLabelText(/Interview Time/i)
    expect(timeInput).toHaveAttribute('id', 'ext-interview-time')
    expect(timeInput).toHaveAttribute('type', 'time')
    const tzBadge = screen.getByTestId('ext-interview-timezone')
    expect(tzBadge).toHaveAttribute('id', 'ext-interview-timezone')
    expect(timeInput).toHaveAttribute('aria-describedby', 'ext-interview-timezone')
    expect(tzBadge.textContent.trim()).toMatch(/^Local timezone:\s+\S+/)

    fireEvent.change(timeInput, { target: { value: '14:30' } })
    expect(onFieldChange).toHaveBeenCalledWith('interview_time', '14:30')

    const salaryInput = screen.getByLabelText('Salary Range')
    expect(salaryInput).toHaveAttribute('id', 'ext-salary')
    expect(salaryInput).toHaveAttribute('maxLength', '120')
    expect(salaryInput.closest('.grid')).toHaveClass('sm:grid-cols-2')

    const urlInput = screen.getByLabelText('External Job URL')
    expect(urlInput).toHaveAttribute('id', 'ext-url')
    expect(urlInput).toHaveAttribute('type', 'url')
    expect(urlInput).toHaveAttribute('maxLength', '1000')

    const notesInput = screen.getByLabelText('Student Notes')
    expect(notesInput).toHaveAttribute('id', 'ext-notes')
    expect(notesInput).toHaveAttribute('maxLength', '5000')
    expect(notesInput).toHaveAttribute('rows', '3')
    expect(notesInput).toHaveAttribute(
      'placeholder',
      'Interview prep topics, recruiter contact, or key requirements...'
    )

    fireEvent.change(titleInput, { target: { value: 'Staff Engineer' } })
    expect(onFieldChange).toHaveBeenCalledWith('external_title', 'Staff Engineer')

    fireEvent.submit(form)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('hides external-only fields and switches Salary Range to a single-column grid when showExternalFields is false', () => {
    render(
      <ApplicationFormFields
        formId="application-details-form"
        idPrefix="detail"
        values={BASE_VALUES}
        onFieldChange={vi.fn()}
        onSubmit={vi.fn()}
        showExternalFields={false}
      />
    )

    expect(screen.queryByLabelText('Job Title')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Company')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('External Job URL')).not.toBeInTheDocument()

    const salaryInput = screen.getByLabelText('Salary Range')
    expect(salaryInput).toHaveAttribute('id', 'detail-salary')
    expect(salaryInput.closest('.grid')).not.toHaveClass('sm:grid-cols-2')

    const timeInput = screen.getByLabelText(/Interview Time/i)
    const tzBadge = screen.getByTestId('detail-interview-timezone')
    expect(tzBadge).toHaveAttribute('id', 'detail-interview-timezone')
    expect(timeInput).toHaveAttribute('aria-describedby', 'detail-interview-timezone')
    expect(tzBadge.textContent.trim()).toMatch(/^Local timezone:\s+\S+/)
  })

  it('omits aria-describedby and hides the timezone badge when getLocalTimeZoneAbbr returns an empty string', () => {
    vi.spyOn(calendarExport, 'getLocalTimeZoneAbbr').mockReturnValue('')

    render(
      <ApplicationFormFields
        formId="add-external-job-form"
        idPrefix="ext"
        values={BASE_VALUES}
        onFieldChange={vi.fn()}
        onSubmit={vi.fn()}
        showExternalFields
      />
    )

    const timeInput = screen.getByLabelText(/Interview Time/i)
    expect(timeInput).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByTestId('ext-interview-timezone')).not.toBeInTheDocument()
  })

  it.each([
    ['accepted', 'Accepted'],
    ['declined', 'Offer declined'],
    ['under_review', 'Under review'],
    ['shortlisted', 'Shortlisted'],
  ])('renders read-only status option %s (%s) when active', (status, label) => {
    render(
      <ApplicationFormFields
        formId="application-details-form"
        idPrefix="detail"
        values={{ ...BASE_VALUES, status }}
        onFieldChange={vi.fn()}
        onSubmit={vi.fn()}
        showExternalFields={false}
        readOnlyStatus={status}
      />
    )

    const stageSelect = screen.getByLabelText('Stage')
    const options = Array.from(stageSelect.querySelectorAll('option'))
    expect(options[0]).toHaveValue(status)
    expect(options[0]).toHaveTextContent(label)
    expect(options).toHaveLength(STAGE_OPTIONS.length + 1)
  })

  it('disables the withdrawn option when disableWithdrawn is true', () => {
    render(
      <ApplicationFormFields
        formId="application-details-form"
        idPrefix="detail"
        values={{ ...BASE_VALUES, status: 'rejected' }}
        onFieldChange={vi.fn()}
        onSubmit={vi.fn()}
        showExternalFields={false}
        readOnlyStatus="rejected"
        disableWithdrawn
      />
    )

    const stageSelect = screen.getByLabelText('Stage')
    const withdrawnOption = stageSelect.querySelector('option[value="withdrawn"]')
    expect(withdrawnOption).toBeDisabled()
  })
})
