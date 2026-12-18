import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import AiGuruPage from './AiGuruPage'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}))

import api from '../../../shared/api/api'

const profilePayload = {
  sessions_count: 3,
  summary: 'Steady progress across mock sessions.',
  last_updated: '2026-01-01T00:00:00',
  answer_patterns: {},
  strengths: ['Clear communication'],
  weaknesses: ['System design depth'],
  practice_links: [
    {
      weakness: 'System design depth',
      problem_slug: 'notification-webhook-system',
      problem_title: 'Design a Reliable Webhook Delivery System',
      mode: 'discussion',
      url: '/dashboard/interview?problem=notification-webhook-system&mode=discussion',
    },
  ],
  session_links: [
    {
      session_id: 'sess-101',
      problem_id: 'rate-limiter',
      mode: 'coding',
      overall_score: 0.8,
      url: '/dashboard/interview/results/sess-101',
    },
  ],
  role_readiness: {
    junior: 80,
    mid_level: 55,
    senior: 30,
    verdict: 'Ready for junior roles.',
  },
  technical_skills: {
    React: { level: 'Strong', score_history: [0.8], trend_summary: 'Improving.' },
  },
}

const renderAiGuru = () =>
  render(
    <MemoryRouter>
      <AiGuruPage />
    </MemoryRouter>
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
      await screen.findByRole('heading', { level: 1, name: 'AI Guru' })
    ).toBeInTheDocument()
    expect(screen.queryByText(/Living Candidate/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Living Persona/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Living Model/i)).not.toBeInTheDocument()
  })

  it('keeps readiness and trajectories as stacked full-width sections (no sticky rail)', async () => {
    renderAiGuru()

    await screen.findByText('Role readiness')
    const readiness = screen.getByText('Role readiness').closest('section')
    const trajectories = screen.getByText('Skill trajectories').closest('section')
    expect(readiness).not.toBeNull()
    expect(trajectories).not.toBeNull()

    // One flat column: both sections are siblings in the same stack.
    expect(readiness.parentElement).toBe(trajectories.parentElement)

    const hasStickyRail = [...document.querySelectorAll('*')].some((el) =>
      /(^|\s)sticky(\s|$)|lg:sticky/.test(typeof el.className === 'string' ? el.className : '')
    )
    expect(hasStickyRail).toBe(false)
  })

  it('shows ErrorNotice with Retry when generation_failed is returned instead of empty state', async () => {
    const user = userEvent.setup()
    api.get
      .mockResolvedValueOnce({
        data: {
          status: 'generation_failed',
          sessions_count: 2,
          message: 'Could not generate AI Guru insights right now.',
        },
      })
      .mockResolvedValueOnce({ data: profilePayload })

    renderAiGuru()

    expect(await screen.findByText('AI Guru insights could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('Could not generate AI Guru insights right now.')).toBeInTheDocument()
    expect(screen.queryByText('Unlock your AI Guru')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /retry/i }))
    expect(await screen.findByText('Persona analysis')).toBeInTheDocument()
  })

  it('renders Practice now links on weaknesses and clickable debrief links on score chips', async () => {
    renderAiGuru()

    const practiceLink = await screen.findByRole('link', { name: /Practice now/i })
    expect(practiceLink).toHaveAttribute(
      'href',
      '/dashboard/interview?problem=notification-webhook-system&mode=discussion'
    )

    const scoreLink = screen.getByRole('link', { name: '80%' })
    expect(scoreLink).toHaveAttribute('href', '/dashboard/interview/results/sess-101')
  })

  it('refreshes insights via POST /api/interview/ai-guru/refresh', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { ...profilePayload, summary: 'Updated coaching summary after refresh.' },
    })

    renderAiGuru()
    await screen.findByText('Steady progress across mock sessions.')

    await user.click(screen.getByRole('button', { name: /Refresh insights/i }))

    expect(api.post).toHaveBeenCalledWith('/api/interview/ai-guru/refresh')
    expect(await screen.findByText('Updated coaching summary after refresh.')).toBeInTheDocument()
  })

  it('submits a follow-up question in the inline Ask AI Guru card and renders the answer', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { answer: 'Pause for 60 seconds to verify boundary inputs before finishing.' },
    })

    renderAiGuru()
    const input = await screen.findByLabelText('Ask AI Guru a follow-up question')
    await user.type(input, 'How do I avoid rushing edge cases?')
    await user.click(screen.getByRole('button', { name: 'Ask' }))

    expect(api.post).toHaveBeenCalledWith('/api/interview/ai-guru/coach', {
      question: 'How do I avoid rushing edge cases?',
      history: [],
    })
    const log = screen.getByRole('log', { name: 'AI Guru conversation' })
    expect(
      await within(log).findByText(/Pause for 60 seconds to verify boundary inputs/i)
    ).toBeInTheDocument()
  })

  it('renders Ask AI Guru below a compact banner in pre-mock state with pre-mock starter prompts', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/interview/ai-guru') {
        return Promise.resolve({
          data: { status: 'no_sessions', message: 'Complete at least one live interview session.' },
        })
      }
      if (url === '/api/interview/ai-guru/coach/messages') {
        return Promise.resolve({ data: { messages: [] } })
      }
      return Promise.resolve({ data: {} })
    })

    renderAiGuru()

    expect(await screen.findByText('Unlock full session insights')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Start your first mock session/i })
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Ask AI Guru' })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'What should I review first for my target role?' })
    ).toBeInTheDocument()
    expect(
      screen.getByPlaceholderText('Ask a question about your resume or upcoming interviews...')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear history' })).not.toBeInTheDocument()
  })

  it('hydrates saved coaching messages on mount and clears history via DELETE', async () => {
    const user = userEvent.setup()
    api.get.mockImplementation((url) => {
      if (url === '/api/interview/ai-guru') {
        return Promise.resolve({
          data: { status: 'no_sessions', message: 'Complete at least one live interview session.' },
        })
      }
      if (url === '/api/interview/ai-guru/coach/messages') {
        return Promise.resolve({
          data: {
            messages: [
              { id: 1, role: 'user', text: 'What should I review first for Backend Engineer?' },
              { id: 2, role: 'assistant', text: 'Focus on FastAPI async patterns and SQL indexing.' },
            ],
          },
        })
      }
      return Promise.resolve({ data: {} })
    })
    api.delete.mockResolvedValueOnce({ data: { deleted: 2, messages: [] } })

    renderAiGuru()

    expect(
      await screen.findByText('What should I review first for Backend Engineer?')
    ).toBeInTheDocument()
    expect(
      screen.getByText('Focus on FastAPI async patterns and SQL indexing.')
    ).toBeInTheDocument()

    const clearBtn = screen.getByRole('button', { name: 'Clear history' })
    await user.click(clearBtn)

    expect(api.delete).toHaveBeenCalledWith('/api/interview/ai-guru/coach/messages')
    expect(
      screen.queryByText('What should I review first for Backend Engineer?')
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear history' })).not.toBeInTheDocument()
  })
})
