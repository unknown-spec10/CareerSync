import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import LearningPathPage from './LearningPathPage'
import { expectSequentialHeadings } from '../../../test/headingOrder'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'

function renderPath(pathId = 'lp-1') {
  return render(
    <MemoryRouter initialEntries={[`/dashboard/learning-path/${pathId}`]}>
      <Routes>
        <Route path="/dashboard/learning-path/:pathId" element={<LearningPathPage />} />
        <Route path="/dashboard/learning-paths" element={<div>LEARNING_PATHS_LIST</div>} />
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

  it('renders an Open Course external link when a course has url but no video_id', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        id: 1,
        title: 'System Design & SQL Prep',
        status: 'active',
        progress_percentage: 0,
        completed_items: [],
        recommended_courses: [
          {
            title: 'Designing Data-Intensive Systems Guide',
            url: 'https://example.com/ddia-guide',
            focus_skills: ['System Design'],
          },
          {
            title: 'Unlinked Reading',
            focus_skills: ['SQL'],
          },
        ],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    renderPath()

    const link = await screen.findByRole('link', { name: /open course/i })
    expect(link).toHaveAttribute('href', 'https://example.com/ddia-guide')
    expect(link).toHaveAttribute('target', '_blank')
    expect(screen.getByText('Unlinked Reading')).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: /open course/i })).toHaveLength(1)
  })

  it('toggles item completion optimistically, persists via PATCH, and rolls back on error', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        id: 1,
        title: 'System Design & SQL Prep',
        status: 'active',
        progress_percentage: 0,
        completed_items: [],
        recommended_courses: [
          { title: 'SQL Indexing', url: 'https://example.com/sql' },
        ],
        recommended_projects: [
          { title: 'Build Rate Limiter', description: 'Token bucket.' },
        ],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    api.patch.mockResolvedValueOnce({
      data: {
        id: 1,
        title: 'System Design & SQL Prep',
        status: 'in_progress',
        progress_percentage: 50,
        completed_items: ['course:0'],
        recommended_courses: [
          { title: 'SQL Indexing', url: 'https://example.com/sql' },
        ],
        recommended_projects: [
          { title: 'Build Rate Limiter', description: 'Token bucket.' },
        ],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })

    renderPath('1')
    expect(await screen.findByText('0 of 2 items completed')).toBeInTheDocument()

    const firstCheckbox = screen.getByRole('checkbox', { name: /mark step 01 sql indexing as completed/i })
    await user.click(firstCheckbox)

    expect(api.patch).toHaveBeenCalledWith('/api/learning-paths/1/progress', {
      item_key: 'course:0',
      completed: true,
    })
    expect(await screen.findByText('1 of 2 items completed')).toBeInTheDocument()
    expect(screen.getByText('50%')).toBeInTheDocument()
    expect(screen.getByText('In Progress')).toBeInTheDocument()

    // Now simulate an API failure on the second checkbox -> should roll back and show toast.
    api.patch.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Progress save failed' } },
    })
    const secondCheckbox = screen.getByRole('checkbox', {
      name: /mark step 02 build rate limiter as completed/i,
    })
    await user.click(secondCheckbox)

    expect(await screen.findByText('Progress save failed')).toBeInTheDocument()
    await waitFor(() => {
      expect(secondCheckbox).not.toBeChecked()
    })
    expect(screen.getByText('1 of 2 items completed')).toBeInTheDocument()
  })

  it('supports inline title editing via PATCH /api/learning-paths/{path_id}', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        id: 1,
        title: 'SQL Learning Path',
        status: 'active',
        progress_percentage: 0,
        completed_items: [],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    api.patch.mockResolvedValueOnce({
      data: {
        id: 1,
        title: 'System Design & SQL Interview Prep',
        status: 'active',
        progress_percentage: 0,
        completed_items: [],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })

    renderPath('1')
    expect(await screen.findByRole('heading', { name: 'SQL Learning Path' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /edit learning path title/i }))
    const input = screen.getByRole('textbox', { name: /learning path title/i })
    await user.clear(input)
    await user.type(input, 'System Design & SQL Interview Prep')
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    expect(api.patch).toHaveBeenCalledWith('/api/learning-paths/1', {
      title: 'System Design & SQL Interview Prep',
    })
    expect(
      await screen.findByRole('heading', { name: 'System Design & SQL Interview Prep' })
    ).toBeInTheDocument()
  })

  it('maintains sequential heading levels from h1 to h2 sections and h3 step titles', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        id: 1,
        title: 'SQL Mastery Roadmap',
        status: 'active',
        progress_percentage: 25,
        completed_items: [],
        recommended_courses: [{ title: 'Advanced SQL Indexing', description: 'B-trees and query plans' }],
        recommended_projects: [{ title: 'Build a Mini Query Planner', description: 'Hands-on project' }],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: { sql: 'high' },
      },
    })

    const { container } = renderPath('1')
    await screen.findByRole('heading', { level: 3, name: 'Advanced SQL Indexing' })
    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text.includes('Learning Journey'))).toBe(true)
    expect(outline.some((h) => h.level === 3 && h.text === 'Build a Mini Query Planner')).toBe(true)

  })

  it('routes both top and footer Back to Learning Paths buttons directly to /dashboard/learning-paths', async () => {
    const user = userEvent.setup()
    const pathPayload = {
      data: {
        id: 45,
        title: 'Frontend Systems Mastery',
        status: 'in_progress',
        progress_percentage: 50,
        completed_items: [],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    }

    // Top back button on a fresh tab with no prior browser history
    api.get.mockResolvedValueOnce(pathPayload)
    const first = renderPath('45')
    await screen.findByRole('heading', { name: 'Frontend Systems Mastery' })

    const backButtons = screen.getAllByRole('button', { name: 'Back to Learning Paths' })
    expect(backButtons).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /^go back$/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^back to dashboard$/i })).not.toBeInTheDocument()

    await user.click(backButtons[0])
    expect(await screen.findByText('LEARNING_PATHS_LIST')).toBeInTheDocument()
    first.unmount()

    // Footer back button also navigates directly to /dashboard/learning-paths
    api.get.mockResolvedValueOnce(pathPayload)
    renderPath('45')
    await screen.findByRole('heading', { name: 'Frontend Systems Mastery' })

    const footerBackButtons = screen.getAllByRole('button', { name: 'Back to Learning Paths' })
    await user.click(footerBackButtons[1])
    expect(await screen.findByText('LEARNING_PATHS_LIST')).toBeInTheDocument()
  })

  it('updates target date, weekly study hours, and study days via PATCH /schedule and renders due dates', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA & System Design Learning Path',
        status: 'in_progress',
        progress_percentage: 50,
        completed_items: ['milestone:0'],
        topics_outline: [
          { week: 'Week 1', skill_focus: 'Rate Limiter', action: 'Study sliding windows.' },
          { week: 'Week 2', skill_focus: 'LRU Cache', action: 'Implement O(1) cache.' },
        ],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {},
        target_completion_date: null,
        weekly_study_hours: null,
        preferred_study_days: null,
        pacing_status: null,
        milestone_due_dates: {},
        matched_interviews: [],
      },
    })
    api.patch.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA & System Design Learning Path',
        status: 'in_progress',
        progress_percentage: 50,
        completed_items: ['milestone:0'],
        topics_outline: [
          { week: 'Week 1', skill_focus: 'Rate Limiter', action: 'Study sliding windows.' },
          { week: 'Week 2', skill_focus: 'LRU Cache', action: 'Implement O(1) cache.' },
        ],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {},
        target_completion_date: '2027-01-18',
        weekly_study_hours: 4,
        preferred_study_days: ['tue', 'thu', 'sat'],
        pacing_status: 'on_track',
        milestone_due_dates: {
          'milestone:0': '2027-01-04',
          'milestone:1': '2027-01-18',
        },
        matched_interviews: [],
      },
    })

    renderPath('12')
    await screen.findByRole('heading', { name: 'DSA & System Design Learning Path' })

    const dateInput = screen.getByLabelText(/target date/i)
    await user.clear(dateInput)
    await user.type(dateInput, '2027-01-18')

    const hoursInput = screen.getByLabelText(/weekly study/i)
    await user.clear(hoursInput)
    await user.type(hoursInput, '4')

    await user.click(screen.getByRole('button', { name: 'Tue' }))
    await user.click(screen.getByRole('button', { name: 'Thu' }))
    await user.click(screen.getByRole('button', { name: 'Sat' }))
    await user.click(screen.getByRole('button', { name: /save pace/i }))

    expect(api.patch).toHaveBeenCalledWith('/api/learning-paths/12/schedule', {
      target_completion_date: '2027-01-18',
      weekly_study_hours: 4,
      preferred_study_days: ['tue', 'thu', 'sat'],
    })

    expect(await screen.findByText(/On Track · Target Jan 18, 2027/i)).toBeInTheDocument()
    expect(screen.getByText('Due Jan 4')).toBeInTheDocument()
    expect(screen.getByText('Due Jan 18')).toBeInTheDocument()
  })

  it('downloads an .ics file when Export Calendar (.ics) is clicked', async () => {
    const user = userEvent.setup()
    const createObjectURL = vi.fn(() => 'blob:mock-ics')
    const revokeObjectURL = vi.fn()
    const origCreate = window.URL.createObjectURL
    const origRevoke = window.URL.revokeObjectURL
    window.URL.createObjectURL = createObjectURL
    window.URL.revokeObjectURL = revokeObjectURL

    api.get
      .mockResolvedValueOnce({
        data: {
          id: 12,
          title: 'System Design Track',
          status: 'active',
          progress_percentage: 0,
          completed_items: [],
          topics_outline: [
            { week: 'Week 1', skill_focus: 'Caching', action: 'Study LRU.' },
          ],
          recommended_courses: [],
          recommended_projects: [],
          practice_problems: [],
          skill_gaps: {},
        },
      })
      .mockResolvedValueOnce({
        data: new Blob(['BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'], { type: 'text/calendar' }),
      })

    try {
      renderPath('12')
      await screen.findByRole('heading', { name: 'System Design Track' })

      await user.click(screen.getByRole('button', { name: /export calendar \(\.ics\)/i }))
      expect(api.get).toHaveBeenCalledWith('/api/learning-paths/12/calendar.ics', {
        responseType: 'blob',
      })
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-ics'))
      expect(await screen.findByText('Calendar Exported')).toBeInTheDocument()
    } finally {
      window.URL.createObjectURL = origCreate
      window.URL.revokeObjectURL = origRevoke
    }
  })

  it('renders live interview deep links, Verified Practice badge, and omits link for unmatched skills', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA & System Design Learning Path',
        status: 'in_progress',
        progress_percentage: 33,
        completed_items: [],
        topics_outline: [{ week: 'Week 1', skill_focus: 'Caching', action: 'Review.' }],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {
          caching: 'weak',
          'rate limiting': 'weak',
          'quantum telepathy': 'weak',
        },
        matched_interviews: [
          {
            skill: 'caching',
            level: 'weak',
            problem_slug: 'lru-cache',
            problem_title: 'Design an LRU Cache',
            mode: 'coding',
            difficulty: 'medium',
            duration_sec: 2700,
            matched_skills: ['caching'],
            verified: false,
          },
          {
            skill: 'rate limiting',
            level: 'weak',
            problem_slug: 'rate-limiter',
            problem_title: 'Design a Sliding-Window Rate Limiter',
            mode: 'coding',
            difficulty: 'medium',
            duration_sec: 2700,
            matched_skills: ['rate-limiting'],
            verified: true,
          },
        ],
      },
    })

    renderPath('12')
    await screen.findByText('Design an LRU Cache')
    expect(screen.getByText('Design a Sliding-Window Rate Limiter')).toBeInTheDocument()
    expect(screen.getByText('Verified Practice')).toBeInTheDocument()

    const links = screen.getAllByRole('link', { name: /practice mock interview/i })
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveAttribute('href', '/dashboard/interview?problem=lru-cache&mode=coding')
    expect(links[1]).toHaveAttribute('href', '/dashboard/interview?problem=rate-limiter&mode=coding')

    // Unmatched skill still renders as a focus area card, but has no interview link
    expect(screen.getByText('quantum telepathy')).toBeInTheDocument()
  })

  it('rejects a past target completion date before calling PATCH /schedule', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA Path',
        status: 'in_progress',
        progress_percentage: 0,
        completed_items: [],
        topics_outline: [{ week: 'Week 1', skill_focus: 'Cache', action: 'Read' }],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {},
        target_completion_date: null,
        weekly_study_hours: null,
        preferred_study_days: null,
        pacing_status: null,
        milestone_due_dates: {},
        matched_interviews: [],
      },
    })
    renderPath('12')
    await screen.findByRole('heading', { name: 'DSA Path' })

    const dateInput = screen.getByLabelText(/target date/i)
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    await user.type(dateInput, yesterday)
    await user.click(screen.getByRole('button', { name: /save pace/i }))

    expect(api.patch).not.toHaveBeenCalled()
    expect(dateInput).toHaveAttribute('aria-invalid', 'true')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/target completion date cannot be in the past/i)
    expect(dateInput).toHaveAttribute('aria-describedby', alert.id)
    expect(dateInput).toHaveFocus()

    // Editing the field clears its inline error
    await user.clear(dateInput)
    await user.type(dateInput, '2027-01-18')
    expect(dateInput).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('announces loading state with role="status", sr-only text, and aria-hidden spinner', () => {
    api.get.mockReturnValueOnce(new Promise(() => {}))
    renderPath('12')

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Loading learning path...')
    const spinner = status.querySelector('.animate-spin')
    expect(spinner).toHaveAttribute('aria-hidden', 'true')
  })

  it('groups Study Days toggles inside a labelled role="group" and exposes Weekly Study unit hint', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA Path',
        status: 'in_progress',
        progress_percentage: 0,
        completed_items: [],
        topics_outline: [{ week: 'Week 1', skill_focus: 'Cache', action: 'Read' }],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {},
      },
    })
    renderPath('12')
    await screen.findByRole('heading', { name: 'DSA Path' })

    const group = screen.getByRole('group', { name: /study days/i })
    expect(group.querySelectorAll('button[aria-pressed]')).toHaveLength(7)

    const hoursInput = screen.getByLabelText(/weekly study/i)
    const hintId = hoursInput.getAttribute('aria-describedby')
    expect(hintId).toBeTruthy()
    expect(document.getElementById(hintId)).toHaveTextContent('hrs/wk')
  })

  it('reports inline aria-invalid error and focuses Weekly Study on out-of-range hours', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA Path',
        status: 'in_progress',
        progress_percentage: 0,
        completed_items: [],
        topics_outline: [{ week: 'Week 1', skill_focus: 'Cache', action: 'Read' }],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {},
      },
    })
    renderPath('12')
    await screen.findByRole('heading', { name: 'DSA Path' })

    const hoursInput = screen.getByLabelText(/weekly study/i)
    await user.type(hoursInput, '99')
    await user.click(screen.getByRole('button', { name: /save pace/i }))

    expect(api.patch).not.toHaveBeenCalled()
    expect(hoursInput).toHaveAttribute('aria-invalid', 'true')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/weekly study hours must be a whole number between 1 and 60/i)
    expect(hoursInput.getAttribute('aria-describedby')).toContain(alert.id)
    expect(hoursInput).toHaveFocus()

    await user.clear(hoursInput)
    await user.type(hoursInput, '5')
    expect(hoursInput).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows inline error for empty title and restores focus to edit button on cancel and save', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'Original Path',
        status: 'active',
        progress_percentage: 0,
        completed_items: [],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })
    api.patch.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'Updated Path',
        status: 'active',
        progress_percentage: 0,
        completed_items: [],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        topics_outline: [],
        skill_gaps: {},
      },
    })

    renderPath('12')
    await screen.findByRole('heading', { name: 'Original Path' })

    // Open editor, submit empty title -> inline error + focus stays on input
    await user.click(screen.getByRole('button', { name: /edit learning path title/i }))
    const titleInput = screen.getByRole('textbox', { name: /learning path title/i })
    await user.clear(titleInput)
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    expect(api.patch).not.toHaveBeenCalled()
    expect(titleInput).toHaveAttribute('aria-invalid', 'true')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/title cannot be empty/i)
    expect(titleInput).toHaveAttribute('aria-describedby', alert.id)
    expect(titleInput).toHaveFocus()

    // Cancel via Escape restores focus to Edit learning path title button
    await user.keyboard('{Escape}')
    const editBtnAfterCancel = screen.getByRole('button', { name: /edit learning path title/i })
    expect(editBtnAfterCancel).toHaveFocus()

    // Re-open, type valid title, save -> restores focus to Edit learning path title button
    await user.click(editBtnAfterCancel)
    const reopenedInput = screen.getByRole('textbox', { name: /learning path title/i })
    await user.clear(reopenedInput)
    await user.type(reopenedInput, 'Updated Path')
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    await screen.findByRole('heading', { name: 'Updated Path' })
    expect(screen.getByRole('button', { name: /edit learning path title/i })).toHaveFocus()
  })

  it('announces .ics calendar export in a persistent LiveRegion and re-announces on repeat export', async () => {
    const user = userEvent.setup()
    const createObjectURL = vi.fn(() => 'blob:mock-ics')
    const revokeObjectURL = vi.fn()
    const origCreate = window.URL.createObjectURL
    const origRevoke = window.URL.revokeObjectURL
    window.URL.createObjectURL = createObjectURL
    window.URL.revokeObjectURL = revokeObjectURL

    api.get
      .mockResolvedValueOnce({
        data: {
          id: 12,
          title: 'System Design Track',
          status: 'active',
          progress_percentage: 0,
          completed_items: [],
          topics_outline: [{ week: 'Week 1', skill_focus: 'Caching', action: 'Study LRU.' }],
          recommended_courses: [],
          recommended_projects: [],
          practice_problems: [],
          skill_gaps: {},
        },
      })
      .mockResolvedValueOnce({
        data: new Blob(['BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'], { type: 'text/calendar' }),
      })
      .mockResolvedValueOnce({
        data: new Blob(['BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'], { type: 'text/calendar' }),
      })

    try {
      renderPath('12')
      await screen.findByRole('heading', { name: 'System Design Track' })

      const liveRegion = screen.getAllByRole('status').find((el) => el.getAttribute('aria-live') === 'polite')
      expect(liveRegion).toBeInTheDocument()
      expect(liveRegion).toHaveTextContent('')

      const exportBtn = screen.getByRole('button', { name: /export calendar \(\.ics\)/i })
      await user.click(exportBtn)
      await waitFor(() => {
        expect(liveRegion).toHaveTextContent('Calendar exported as .ics file.')
      })

      // Second export clears and re-announces cleanly
      await user.click(screen.getByRole('button', { name: /calendar exported|export calendar/i }))
      await waitFor(() => {
        expect(createObjectURL).toHaveBeenCalledTimes(2)
        expect(liveRegion).toHaveTextContent('Calendar exported as .ics file.')
      })
    } finally {
      window.URL.createObjectURL = origCreate
      window.URL.revokeObjectURL = origRevoke
    }
  })

  it('scrolls to and focuses the next unchecked step checkbox after Return to Next Step closes the modal', async () => {
    const user = userEvent.setup()
    const scrollIntoView = vi.fn()
    const origScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoView

    api.get.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA Path',
        status: 'in_progress',
        progress_percentage: 50,
        completed_items: ['milestone:0'],
        topics_outline: [
          { week: 'Week 1', skill_focus: 'Rate Limiter', action: 'Done.' },
          { week: 'Week 2', skill_focus: 'LRU Cache', action: 'Pending.' },
        ],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {},
      },
    })

    try {
      renderPath('12')
      await screen.findByRole('heading', { name: 'DSA Path' })

      await user.click(screen.getByRole('button', { name: /mark finished/i }))
      expect(await screen.findByText(/finish learning path early\?/i)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: /return to next step/i }))

      await waitFor(() => {
        expect(screen.queryByText(/finish learning path early\?/i)).not.toBeInTheDocument()
      })

      const nextCheckbox = screen.getByRole('checkbox', { name: /mark step 02 lru cache as completed/i })
      expect(nextCheckbox).toHaveFocus()
      expect(scrollIntoView).toHaveBeenCalledWith({
        behavior: 'smooth',
        block: 'center',
      })
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView
    }
  })

  it('opens a confirmation modal when Mark Finished is clicked with unchecked items remaining', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA Path',
        status: 'in_progress',
        progress_percentage: 50,
        completed_items: ['milestone:0'],
        topics_outline: [
          { week: 'Week 1', skill_focus: 'Rate Limiter', action: 'Done.' },
          { week: 'Week 2', skill_focus: 'LRU Cache', action: 'Pending.' },
        ],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {},
      },
    })
    api.post.mockResolvedValueOnce({
      data: {
        id: 12,
        title: 'DSA Path',
        status: 'completed',
        progress_percentage: 100,
        completed_items: ['milestone:0', 'milestone:1'],
        topics_outline: [
          { week: 'Week 1', skill_focus: 'Rate Limiter', action: 'Done.' },
          { week: 'Week 2', skill_focus: 'LRU Cache', action: 'Pending.' },
        ],
        recommended_courses: [],
        recommended_projects: [],
        practice_problems: [],
        skill_gaps: {},
      },
    })

    renderPath('12')
    await screen.findByRole('heading', { name: 'DSA Path' })

    // Clicking Mark Finished opens confirmation modal instead of calling POST /complete
    await user.click(screen.getByRole('button', { name: /mark finished/i }))
    expect(api.post).not.toHaveBeenCalled()
    expect(await screen.findByText(/finish learning path early\?/i)).toBeInTheDocument()
    expect(screen.getByText(/1 unchecked item/i)).toBeInTheDocument()

    // Confirming calls POST /api/learning-paths/12/complete
    await user.click(screen.getByRole('button', { name: /finish now/i }))
    expect(api.post).toHaveBeenCalledWith('/api/learning-paths/12/complete')
    expect(await screen.findByText('Completed')).toBeInTheDocument()
  })
})
