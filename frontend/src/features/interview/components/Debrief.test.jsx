import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import Debrief from './Debrief'

const debrief = {
  session_id: 'sess-1',
  status: 'READY',
  executive_summary: 'Solid sliding-window formulation.',
  rubric: {
    problem_solving: { score: 4, max: 5, summary: 'Sound approach.' },
    code_quality: { score: 3.5, max: 5, summary: 'Clean structure.' },
    communication: { score: 5, max: 5, summary: 'Clear explanations.' },
    ai_collaboration: { score: 2, max: 5, summary: 'Pasted without verifying.' },
  },
  key_moments: [
    { id: 'm1', timestamp: '03:12', headline: 'Pasted the eviction helper', code_diff: '- old\n+ new', note: 'Could not explain worst case.' },
  ],
  study_plan: [{ title: 'Verify AI snippets', detail: 'State complexity first.' }],
}

describe('Debrief', () => {
  it('renders rubric cards, key moments and study plan', () => {
    render(<Debrief title="Rate Limiter" debrief={debrief} onNewMock={vi.fn()} />)
    expect(screen.getByText('Rate Limiter')).toBeInTheDocument()
    expect(screen.getByText('Solid sliding-window formulation.')).toBeInTheDocument()
    expect(screen.getByText('Problem Solving')).toBeInTheDocument()
    // Score renders as `4.0` + muted ` / 5` in nested spans, so match the
    // direct text node rather than the combined string.
    expect(screen.getByText('4.0')).toBeInTheDocument()
    // Overall hero score: mean(4/5, 3.5/5, 5/5, 2/5) = 72.5% rounds to 73%.
    expect(screen.getByText('73%')).toBeInTheDocument()
    expect(screen.getByText('Overall score')).toBeInTheDocument()
    // The weakest rubric (AI Collaboration, 2/5) is flagged in the stylized design.
    expect(screen.getByText(/Weakest area/)).toBeInTheDocument()
    expect(screen.getByText('AI Collaboration')).toBeInTheDocument()
    expect(screen.getByText('Pasted the eviction helper')).toBeInTheDocument()
    expect(screen.getByText(/Verify AI snippets/)).toBeInTheDocument()
  })

  it('renders footer actions when provided (learning path / AI Guru)', () => {
    render(
      <Debrief title="T" debrief={debrief} onNewMock={vi.fn()} footerActions={<button type="button">Create Learning Path</button>} />
    )
    expect(screen.getByRole('button', { name: 'Create Learning Path' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start new mock' })).toBeInTheDocument()
  })
})
