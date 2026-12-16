import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import AiGuruPage from './AiGuruPage'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn() },
}))

import api from '../../../shared/api/api'

const profilePayload = {
  sessions_count: 3,
  summary: 'Steady progress across mock sessions.',
  last_updated: '2026-01-01T00:00:00',
  answer_patterns: {},
  strengths: ['Clear communication'],
  weaknesses: ['System design depth'],
  role_readiness: {
    junior: 80,
    mid_level: 55,
    senior: 30,
    verdict: 'Ready for junior roles.',
  },
  technical_skills: {
    React: {
      level: 'Strong',
      score_history: [0.8],
      trend_summary: 'Improving.',
    },
  },
}

const renderAiGuru = () =>
  render(
    <MemoryRouter>
      <AiGuruPage />
    </MemoryRouter>,
  )

describe('AiGuruPage — layout and naming contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    api.get.mockResolvedValue({ data: profilePayload })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses the AI Guru name, not the retired "living candidate model" label', async () => {
    renderAiGuru()

    expect(
      await screen.findByRole('heading', { level: 1, name: 'AI Guru' }),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Living Candidate/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Living Persona/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Living Model/i)).not.toBeInTheDocument()
  })

  it('keeps readiness and trajectories as stacked full-width sections (no sticky rail)', async () => {
    renderAiGuru()

    await screen.findByText('Role readiness')
    const readiness = screen.getByText('Role readiness').closest('section')
    const trajectories = screen
      .getByText('Skill trajectories')
      .closest('section')
    expect(readiness).not.toBeNull()
    expect(trajectories).not.toBeNull()

    // One flat column: both sections are siblings in the same stack.
    expect(readiness.parentElement).toBe(trajectories.parentElement)

    const hasStickyRail = [...document.querySelectorAll('*')].some((el) =>
      /(^|\s)sticky(\s|$)|lg:sticky/.test(
        typeof el.className === 'string' ? el.className : '',
      ),
    )
    expect(hasStickyRail).toBe(false)
  })
})
