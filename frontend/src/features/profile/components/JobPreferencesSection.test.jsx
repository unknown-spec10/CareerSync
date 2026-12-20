import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import JobPreferencesSection from './JobPreferencesSection'

describe('JobPreferencesSection', () => {
  it('renders all preference controls and allows editing when editing=true', async () => {
    const user = userEvent.setup()
    const handleChange = vi.fn()
    const initial = {
      target_roles: ['Software Engineer'],
      preferred_locations: ['Bengaluru, KA'],
      work_types: ['remote'],
      experience_tiers: ['intern'],
      visa_sponsorship: false,
      min_salary: '',
    }

    render(<JobPreferencesSection preferences={initial} editing onChange={handleChange} />)

    // Toggle a Target Role pill
    await user.click(screen.getByRole('button', { name: 'Backend Developer' }))
    expect(handleChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target_roles: ['Software Engineer', 'Backend Developer'],
      })
    )

    // Add a preferred city via Enter
    const cityInput = screen.getByLabelText('Preferred Locations')
    await user.type(cityInput, 'Hyderabad, TS{Enter}')
    expect(handleChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        preferred_locations: ['Bengaluru, KA', 'Hyderabad, TS'],
      })
    )

    // Remove existing city chip
    await user.click(screen.getByRole('button', { name: 'Remove Bengaluru, KA' }))
    expect(handleChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        preferred_locations: [],
      })
    )

    // Toggle Work Arrangement
    await user.click(screen.getByRole('button', { name: 'Hybrid' }))
    expect(handleChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        work_types: ['remote', 'hybrid'],
      })
    )

    // Toggle Experience Tier
    await user.click(screen.getByRole('button', { name: 'Fresher' }))
    expect(handleChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        experience_tiers: ['intern', 'fresher'],
      })
    )

    // Enter minimum expected salary
    const salaryInput = screen.getByLabelText(/Minimum Expected Salary/i)
    fireEvent.change(salaryInput, { target: { value: '12 LPA' } })
    expect(handleChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        min_salary: '12 LPA',
      })
    )

    // Toggle visa sponsorship switch
    const visaSwitch = screen.getByRole('switch', { name: 'Require visa sponsorship' })
    expect(visaSwitch).toHaveAttribute('aria-checked', 'false')
    await user.click(visaSwitch)
    expect(handleChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        visa_sponsorship: true,
      })
    )
  })

  it('disables interactive controls in read-only mode', () => {
    render(
      <JobPreferencesSection
        preferences={{
          target_roles: ['Backend Developer'],
          preferred_locations: ['Bengaluru, KA'],
          work_types: ['remote'],
          experience_tiers: ['fresher'],
          visa_sponsorship: true,
          min_salary: '12 LPA',
        }}
        editing={false}
      />
    )

    expect(screen.getByRole('button', { name: 'Backend Developer' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Remote' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Fresher' })).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'Require visa sponsorship' })).toBeDisabled()
    expect(screen.getByLabelText(/Minimum Expected Salary/i)).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Remove Bengaluru, KA' })).not.toBeInTheDocument()
  })
})
