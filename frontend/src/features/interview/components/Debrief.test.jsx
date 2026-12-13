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
    // The weakest rubric (AI Collaboration, 2/5) is flagged.
    expect(screen.getByText(/Weakest area/)).toBeInTheDocument()
    expect(screen.getByText('AI Collaboration')).toBeInTheDocument()
    expect(screen.getByText('Pasted the eviction helper')).toBeInTheDocument()
    expect(screen.getByText(/Verify AI snippets/)).toBeInTheDocument()
  })

  it('renders header actions when provided (learning path / AI Guru)', () => {
    render(
      <Debrief title="T" debrief={debrief} onNewMock={vi.fn()} topActions={<button type="button">Create Learning Path</button>} />
    )
    expect(screen.getByRole('button', { name: 'Create Learning Path' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start new mock' })).toBeInTheDocument()
  })

  it('renders a discussion debrief with its own rubric and the role context', () => {
    render(
      <Debrief
        title="Design a RAG Pipeline"
        mode="discussion"
        role={{ source: 'job', title: 'ML / AI Engineer', company: 'Acme', skills: [] }}
        onNewMock={vi.fn()}
        debrief={{
          session_id: 'sess-2',
          status: 'READY',
          executive_summary: 'Clear architecture, weak evaluation plan.',
          rubric: {
            problem_framing: { score: 4, max: 5, summary: 'Scoped it well.' },
            architecture_depth: { score: 3, max: 5, summary: 'Surface level on indexing.' },
            tradeoffs_edge_cases: { score: 3, max: 5, summary: 'Named cost but not failure modes.' },
            communication: { score: 5, max: 5, summary: 'Very clear.' },
          },
          key_moments: [],
          study_plan: [{ title: 'Evaluation', detail: 'Design an offline eval set.' }],
        }}
      />
    )

    expect(screen.getByText('Problem Framing')).toBeInTheDocument()
    expect(screen.getByText('Architecture & Domain Depth')).toBeInTheDocument()
    expect(screen.getByText('Trade-offs & Edge Cases')).toBeInTheDocument()
    // The coding-only rubric never appears in a discussion report.
    expect(screen.queryByText('Code Quality')).not.toBeInTheDocument()
    expect(screen.queryByText('AI Collaboration')).not.toBeInTheDocument()
    expect(screen.getByText(/ML \/ AI Engineer · Acme — System design & discussion/)).toBeInTheDocument()
  })

  it('keeps reader labels for an older debrief whose keys are outside the mode list', () => {
    render(
      <Debrief
        title="Legacy"
        debrief={{ ...debrief, rubric: { legacy_key: { score: 4, max: 5, summary: 'Old shape.' } } }}
        onNewMock={vi.fn()}
      />
    )
    expect(screen.getByText('Legacy Key')).toBeInTheDocument()
    expect(screen.getByText('80%')).toBeInTheDocument()
  })
})
