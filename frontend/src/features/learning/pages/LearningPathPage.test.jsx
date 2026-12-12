import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import LearningPathPage from './LearningPathPage'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'

function renderPath(pathId = 'lp-1') {
  return render(
    <MemoryRouter initialEntries={[`/dashboard/learning-path/${pathId}`]}>
      <Routes>
        <Route path="/dashboard/learning-path/:pathId" element={<LearningPathPage />} />
        <Route path="/dashboard/interview" element={<div>INTERVIEW_SETUP</div>} />
      </Routes>
    </MemoryRouter>
  )
}

describe('LearningPathPage — honest media CTA contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders Play Video only when a video id exists, with honest fallbacks otherwise', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        recommended_courses: [
          { title: 'Real Course', video_id: 'abc123', focus_skills: ['Python'] },
          { title: 'Course Without Video', focus_skills: ['SQL'] },
        ],
        recommended_projects: [{ title: 'Orphan Project', description: 'no link attached' }],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    renderPath()

    await screen.findByText('Your Personalized Learning Journey')

    // Live video item keeps its working CTA.
    expect(screen.getByRole('button', { name: /play video/i })).toBeInTheDocument()
    // Items without generated media/source render no control at all: a disabled
    // "coming soon" button is a dead affordance, not an honest fallback.
    expect(screen.queryByRole('button', { name: /video coming soon/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /link coming soon/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/coming soon/i)).not.toBeInTheDocument()
    // The items themselves are still listed.
    expect(screen.getByText('Course Without Video')).toBeInTheDocument()
    expect(screen.getByText('Orphan Project')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/lp-1')
  })

  it('renders the stage explanation and keeps legacy bookkeeping out of the skill map', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [
          {
            week: 'Week 1',
            skill_focus: 'Graphs',
            action: 'Practise BFS on five problems.',
            why_recommended: 'Graph questions are common in interviews.',
            what_it_achieves: 'You can traverse a graph without notes.',
          },
        ],
        skill_gaps: { python: 'weak' },
      },
    })
    renderPath()

    expect(await screen.findByText('Graphs')).toBeInTheDocument()
    expect(screen.getByText(/what it achieves:/i)).toBeInTheDocument()
    expect(screen.getByText(/you can traverse a graph without notes/i)).toBeInTheDocument()
    expect(screen.getByText(/graph questions are common/i)).toBeInTheDocument()
  })

  it('renders a practice problem practice_focus when the backend provides one', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [{
          title: 'Two Sum',
          platform: 'LeetCode',
          difficulty: 'Easy',
          url: 'https://leetcode.com/problems/two-sum/',
          practice_focus: 'Narrate constraints and two edge cases aloud for four minutes before coding.',
        }],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    renderPath()

    expect(await screen.findByText('Two Sum')).toBeInTheDocument()
    expect(screen.getByText(/Narrate constraints and two edge cases aloud/i)).toBeInTheDocument()
  })

  it('renders skill_gaps as a skill → level map, never as bookkeeping', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        // A row written before the columns existed could still carry these keys.
        skill_gaps: {
          python: 'weak',
          is_deleted: true,
          deleted_at: '2026-01-01T00:00:00',
          session_id: 'legacy-session',
        },
      },
    })
    renderPath()

    expect((await screen.findAllByText('python')).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/weak priority area/i).length).toBeGreaterThan(0)
    // Neither the journey fallback nor the Key Focus Areas panel may render the
    // legacy bookkeeping keys as if they were skills.
    expect(screen.queryByText('is_deleted')).not.toBeInTheDocument()
    expect(screen.queryByText('deleted_at')).not.toBeInTheDocument()
    expect(screen.queryByText('session_id')).not.toBeInTheDocument()
  })

  it('renders a not-found screen for a 404, with no Retry', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 404, data: { detail: 'Learning path not found.' } },
    })
    renderPath()

    // A deleted or unknown path is gone, not temporarily unreadable: there is
    // nothing a Retry could bring back.
    expect(await screen.findByText('Learning path not found')).toBeInTheDocument()
    expect(screen.queryByText('This learning path could not be loaded')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /back to learning paths/i })).toBeInTheDocument()
  })

  it('keeps the retryable failure card for a 5xx', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 503, data: { detail: 'Learning service is down' } },
    })
    renderPath()

    expect(await screen.findByText('This learning path could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('Learning service is down')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^retry$/i })).toBeInTheDocument()
    expect(screen.queryByText('Learning path not found')).not.toBeInTheDocument()
  })

  it('renders an honest empty state when the path has no items at all', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    renderPath()

    await screen.findByText('Your learning path is ready')
    expect(
      screen.getByText(/no course, project, or practice items were returned yet/i)
    ).toBeInTheDocument()
  })

  // Guard: `generation_source` is the backend's provenance signal. A template
  // fallback was paid for but is not an AI-generated, personalized roadmap, so
  // the UI must say so instead of silently presenting it as one.
  it.each(['template_fallback', 'template'])(
    'labels a template fallback (generation_source=%s) and drops the personalized-AI claim',
    async (generationSource) => {
      api.get.mockResolvedValueOnce({
        data: {
          status: 'ready',
          generation_source: generationSource,
          recommended_courses: [],
          recommended_projects: [],
          practice_problems: [],
          topics_outline: [
            {
              week: 'Week 1',
              skill_focus: 'Graphs',
              action: 'Practise BFS on five problems.',
            },
          ],
          skill_gaps: { graphs: 'weak' },
        },
      })
      renderPath()

      await screen.findByText('Learning Pathway')

      const notice = await screen.findByText(/template used/i)
      expect(notice).toHaveTextContent(/AI generation unavailable/i)
      // No "Personalized" claim anywhere while the path is a known fallback.
      expect(screen.queryByText(/personalized/i)).not.toBeInTheDocument()
      // The notice must not blank the paid-for stages.
      expect(screen.getByText('Graphs')).toBeInTheDocument()
    }
  )

  it('keeps the personalized claim for an AI-generated path', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        generation_source: 'ai_generated',
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    renderPath()

    // Control: the fallback guard must not make every path look like a template.
    expect(await screen.findByText('Your Personalized Learning Journey')).toBeInTheDocument()
    expect(screen.queryByText(/template used/i)).not.toBeInTheDocument()
  })

  it('does not show the fixed 2-4 week tip when real week-by-week stages exist', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [
          {
            week: 'Week 3',
            skill_focus: 'Dynamic Programming',
            action: 'Solve five DP problems.',
          },
        ],
        skill_gaps: { dp: 'weak' },
      },
    })
    renderPath()

    expect(await screen.findByText('Dynamic Programming')).toBeInTheDocument()
    expect(screen.getByText('Week 3')).toBeInTheDocument()
    // The generated schedule is the source of truth; a generic "2-4 weeks per
    // module" rule contradicts it and must not be shown alongside it.
    expect(screen.queryByText(/Spend 2-4 weeks on each module/i)).not.toBeInTheDocument()
  })

  it('does not tell the student to regenerate an idempotent path', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    renderPath()

    await screen.findByText('Your learning path is ready')
    // Generation is idempotent per session and was already paid for; asking the
    // user to "try generating again" is an instruction they cannot carry out.
    expect(screen.queryByText(/try generating again/i)).not.toBeInTheDocument()
  })

  it('says no videos are available when the path has no recommended courses', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'ready',
        recommended_courses: [],
        recommended_projects: [{ title: 'Capstone Project', description: 'Build it.' }],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    renderPath()

    expect(await screen.findByText('Capstone Project')).toBeInTheDocument()
    // Absence of videos must be stated, not papered over by project/practice
    // items or by the generic "no items were returned" card.
    expect(screen.getByText(/no videos available/i)).toBeInTheDocument()
  })
})
