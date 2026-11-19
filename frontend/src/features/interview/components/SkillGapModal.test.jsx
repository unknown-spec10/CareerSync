import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SkillGapModal from './SkillGapModal'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
  apiUrl: (path) => `http://backend.test${path}`,
}))

import api from '../../../shared/api/api'
import { __resetAuthTokenForTests } from '../../../shared/utils/authToken'

const GAP_JSON = {
  skills: [
    {
      skill: 'React',
      why_it_matters: 'Core UI framework for the role.',
      key_gaps: ['Hooks internals', 'Server components'],
      quick_win: 'Re-read the hooks docs.',
    },
  ],
  overall_verdict: 'Solid fundamentals with two focus areas.',
  priority_order: ['React'],
}

const sseResponse = (chunks) => ({
  ok: true,
  statusText: 'OK',
  body: {
    getReader: () => {
      let i = 0
      return {
        read: async () =>
          i < chunks.length
            ? { done: false, value: new TextEncoder().encode(chunks[i++]) }
            : { done: true, value: undefined },
        cancel: vi.fn(),
      }
    },
  },
})

const tokenChunk = (rawSlice) => `data: ${JSON.stringify({ token: rawSlice })}\n`

const renderModal = (props = {}) =>
  render(
    <SkillGapModal
      isOpen
      onClose={() => {}}
      sessionId="sess-42"
      initialSkills={[{ skill: 'React', score: 0.4, label: 'Needs Work' }]}
      {...props}
    />
  )

describe('SkillGapModal — gap analysis streaming + learning path contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAuthTokenForTests()
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify('tok-sg')))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('streams the SSE gap analysis and renders parsed per-skill insight', async () => {
    global.fetch = vi.fn().mockResolvedValue(
      sseResponse([
        tokenChunk(JSON.stringify(GAP_JSON).slice(0, 60)),
        tokenChunk(JSON.stringify(GAP_JSON).slice(60)),
        'data: [DONE]\n',
      ])
    )

    const onGapAnalysisCompleted = vi.fn()
    renderModal({ onGapAnalysisCompleted })

    expect(await screen.findByText('Core UI framework for the role.')).toBeInTheDocument()
    expect(screen.getByText('Hooks internals')).toBeInTheDocument()
    expect(await screen.findByText('Solid fundamentals with two focus areas.')).toBeInTheDocument()
    expect(onGapAnalysisCompleted).toHaveBeenCalled()

    // Streaming request hit the correct endpoint through apiUrl with Bearer auth
    expect(global.fetch).toHaveBeenCalledWith(
      'http://backend.test/api/interview/skill-gap-analysis/sess-42',
      expect.objectContaining({ headers: { Authorization: 'Bearer tok-sg' } })
    )
  })

  it('keeps roadmap generation disabled while the analysis stream is in flight', async () => {
    global.fetch = vi.fn().mockReturnValue(new Promise(() => {}))
    renderModal()

    await screen.findByText(/Analysing your answers/i)
    expect(screen.getByRole('button', { name: /build learning pathway/i })).toBeDisabled()
  })

  it('surfaces a retryable error and never fabricates insight when the stream fails', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('connection reset'))
    renderModal()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/skill summary unavailable/i)
    expect(screen.getByRole('button', { name: /retry analysis/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /build learning pathway/i })).toBeDisabled()
    // The old contract silently rendered "Verified Proficient" for missing data.
    expect(screen.queryByText(/Verified Proficient/i)).not.toBeInTheDocument()

    // Retry re-issues the request instead of leaving the user stuck.
    const callsBefore = global.fetch.mock.calls.length
    await userEvent.click(screen.getByRole('button', { name: /retry analysis/i }))
    await waitFor(() => {
      expect(global.fetch.mock.calls.length).toBe(callsBefore + 1)
    })
  })

  it('never claims proficiency when the streamed summary cannot be parsed', async () => {
    global.fetch = vi.fn().mockResolvedValue(sseResponse([tokenChunk('not json at all'), 'data: [DONE]\n']))
    renderModal()

    expect(await screen.findByRole('alert')).toHaveTextContent(/unreadable format/i)
    expect(await screen.findByText(/No written analysis for this skill/i)).toBeInTheDocument()
    expect(screen.queryByText(/Verified Proficient/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/No significant conceptual gaps/i)).not.toBeInTheDocument()
  })

  it('generates a learning path via POST then fetches its detail and renders the roadmap', async () => {
    global.fetch = vi.fn().mockResolvedValue(sseResponse([tokenChunk(JSON.stringify(GAP_JSON)), 'data: [DONE]\n']))
    api.post.mockResolvedValueOnce({ data: { path_id: 'lp-7', already_exists: false } })
    api.get.mockResolvedValueOnce({
      data: {
        id: 7,
        topics_outline: [
          {
            week: 'Week 1',
            skill_focus: 'React Hooks Deep Dive',
            action: 'Study and rebuild a small app.',
            why_recommended: 'Closes the biggest gap.',
            what_it_achieves: 'Confident hook usage.',
            video: { video_id: 'vid1', title: 'Hooks Course', thumbnail_url: 't.jpg', channel_title: 'Academy', duration_minutes: 18 },
          },
        ],
        recommended_projects: [{ title: 'Mini CRM', description: 'Build it.', skills_practiced: ['React'] }],
        practice_problems: [{ title: 'Two Sum', difficulty: 'Easy', platform: 'LeetCode', url: 'https://leetcode.com/two-sum' }],
      },
    })

    const onPathGenerated = vi.fn()
    renderModal({ onPathGenerated })

    await screen.findByText('Solid fundamentals with two focus areas.')
    await userEvent.click(screen.getByRole('button', { name: /build learning pathway/i }))

    expect(api.post).toHaveBeenCalledWith('/api/interview/generate-learning-path/sess-42')
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/lp-7')
    expect(onPathGenerated).toHaveBeenCalledWith('lp-7')

    // Success feedback must actually be visible (regression: toasts used to
    // be swallowed by an isolated toast instance and never rendered)
    expect(await screen.findByText(/path generated and the learning-path credit cost was charged/i)).toBeInTheDocument()

    // Roadmap content rendered from the real API payload
    expect(await screen.findByText('React Hooks Deep Dive')).toBeInTheDocument()
    expect(screen.getByText('Week 1')).toBeInTheDocument()
    expect(screen.getByText('Two Sum')).toBeInTheDocument()
    expect(screen.getByText('Mini CRM')).toBeInTheDocument()
  })

  it('aborts an in-flight stream on close and ignores its late chunks after reopen', async () => {
    let releaseStaleRead
    const staleReadGate = new Promise((resolve) => { releaseStaleRead = resolve })

    global.fetch = vi.fn()
      // First attempt: hangs until the test releases it, long after the modal
      // has been closed and reopened.
      .mockImplementationOnce(() => Promise.resolve({
        ok: true,
        statusText: 'OK',
        body: {
          getReader: () => ({
            read: vi.fn()
              .mockImplementationOnce(async () => {
                await staleReadGate
                return {
                  done: false,
                  value: new TextEncoder().encode(
                    tokenChunk(JSON.stringify({ overall_verdict: 'STALE VERDICT', skills: [] })) +
                    'data: [DONE]\n'
                  ),
                }
              })
              .mockResolvedValue({ done: true, value: undefined }),
            cancel: vi.fn(),
          }),
        },
      }))
      // Reopened attempt: a normal, complete stream.
      .mockImplementationOnce(() => Promise.resolve(
        sseResponse([tokenChunk(JSON.stringify(GAP_JSON)), 'data: [DONE]\n'])
      ))

    const props = {
      isOpen: true,
      onClose: () => {},
      sessionId: 'sess-42',
      initialSkills: [{ skill: 'React', score: 0.4, label: 'Needs Work' }],
    }
    const { rerender } = render(<SkillGapModal {...props} />)

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1))
    const firstSignal = global.fetch.mock.calls[0][1].signal
    expect(firstSignal.aborted).toBe(false)

    // Closing aborts the stream instead of letting it finish into the next open.
    rerender(<SkillGapModal {...props} isOpen={false} />)
    expect(firstSignal.aborted).toBe(true)

    rerender(<SkillGapModal {...props} isOpen />)
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2))
    expect(global.fetch.mock.calls[1][1].signal.aborted).toBe(false)
    expect(await screen.findByText('Solid fundamentals with two focus areas.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /build learning pathway/i })).toBeEnabled()

    // Late chunk from the aborted run: it must not flip gapStreamDone or write
    // gapData, so the paid pathway button stays bound to the fresh run only.
    releaseStaleRead()
    await act(async () => { await Promise.resolve() })

    expect(screen.queryByText('STALE VERDICT')).not.toBeInTheDocument()
    expect(screen.getByText('Solid fundamentals with two focus areas.')).toBeInTheDocument()
    expect(screen.getByText('Core UI framework for the role.')).toBeInTheDocument()
  })

  it('returns to the gap phase when generation fails (e.g. insufficient credits)', async () => {
    global.fetch = vi.fn().mockResolvedValue(sseResponse([tokenChunk(JSON.stringify(GAP_JSON)), 'data: [DONE]\n']))
    api.post.mockRejectedValueOnce({
      response: { status: 402, data: { detail: 'Not enough credits for a learning path.' } },
    })
    renderModal()

    await screen.findByText('Solid fundamentals with two focus areas.')
    await userEvent.click(screen.getByRole('button', { name: /build learning pathway/i }))

    // Back to the gap phase UI; roadmap never rendered
    await waitFor(() => {
      expect(screen.getByText('Solid fundamentals with two focus areas.')).toBeInTheDocument()
    })
    expect(screen.queryByText('React Hooks Deep Dive')).not.toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalled()

    // Failure feedback must be visible with the backend detail (regression:
    // toasts used to be swallowed by an isolated toast instance)
    expect(await screen.findByText(/Not enough credits for a learning path/i)).toBeInTheDocument()
  })
})
