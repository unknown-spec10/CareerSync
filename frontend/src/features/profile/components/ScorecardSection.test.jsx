import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ScorecardSection from './ScorecardSection'

const sampleScorecard = {
  total: 68,
  target_job_title: 'Backend Engineer Intern',
  breakdown: {
    keyword_match: 55,
    completeness: 75,
    experience_depth: 50,
    formatting: 85,
    contact_info: 80,
  },
  suggestions: [
    'Add key technical skills required by this job description: Docker, Kubernetes.',
    'Quantify your achievements! Add metrics like % increased.',
    'Add an Education section detailing your degrees.',
    'Excellent keyword coverage! Your skills perfectly match the target profile.',
  ],
}

describe('ScorecardSection', () => {
  it('renders targeted section edit buttons on actionable Improvement Checklist cards and Tailor & Export PDF', async () => {
    const user = userEvent.setup()
    const onEditSuggestion = vi.fn()
    const onExportTailoredPdf = vi.fn()

    render(
      <ScorecardSection
        scorecard={sampleScorecard}
        loading={false}
        error=""
        selectedJobId=""
        onSelectJob={vi.fn()}
        recommendations={[]}
        onRetry={vi.fn()}
        onEditSuggestion={onEditSuggestion}
        onExportTailoredPdf={onExportTailoredPdf}
      />
    )

    await user.click(screen.getByRole('button', { name: /edit skills/i }))
    expect(onEditSuggestion).toHaveBeenCalledWith('#skills')

    await user.click(screen.getByRole('button', { name: /edit experience/i }))
    expect(onEditSuggestion).toHaveBeenCalledWith('#experience')

    await user.click(screen.getByRole('button', { name: /edit education/i }))
    expect(onEditSuggestion).toHaveBeenCalledWith('#education')

    await user.click(screen.getByRole('button', { name: /tailor & export pdf/i }))
    expect(onExportTailoredPdf).toHaveBeenCalledTimes(1)
  })
})
