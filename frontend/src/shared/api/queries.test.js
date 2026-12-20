import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

vi.mock('./api', () => ({
  default: { get: vi.fn() },
}))

import api from './api'
import {
  loadApplications,
  loadCredits,
  loadCreditTransactions,
  loadDashboardRecommendations,
  loadLiveInterviewHistory,
  loadResumeScorecard,
  loadStudentApplicant,
  loadStudentProfile,
} from './queries'
import {
  useCachedQuery,
  invalidate,
  clearQueryCache,
  CACHE_KEYS,
} from '../hooks/useCachedQuery'

const APPLICATIONS_URL = '/api/student/applications/jobs'

const ONE_APPLICATION = [{ id: 1, job_id: 11, status: 'applied' }]
const TWO_APPLICATIONS = [...ONE_APPLICATION, { id: 2, job_id: 12, status: 'applied' }]

describe('loadApplications — the one applications read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('normalises a bare array, { applications }, { jobs } and an unknown body to an array', async () => {
    const cases = [
      [ONE_APPLICATION, ONE_APPLICATION],
      [{ applications: ONE_APPLICATION }, ONE_APPLICATION],
      [{ jobs: ONE_APPLICATION }, ONE_APPLICATION],
      [{ total: 0 }, []],
      [null, []],
    ]

    for (const [body, expected] of cases) {
      api.get.mockResolvedValueOnce({ data: body })
      await expect(loadApplications()).resolves.toEqual(expected)
    }

    // The loader names the endpoint exactly once per read, with no
    // cache-busting suffix of its own.
    expect(api.get.mock.calls).toEqual(cases.map(() => [APPLICATIONS_URL]))
  })

  it('reports a failure through the shared policy and never resolves undefined', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'applications unavailable' } },
    })

    const failure = await loadApplications().catch((err) => err)

    expect(failure).toBeInstanceOf(Error)
    expect(failure.message).toBe('applications unavailable')
    expect(failure.status).toBe(500)
    expect(failure.response.status).toBe(500)
    // One log per failed read, here rather than in each surface.
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it('logs a handled 4xx at warn level, not as an incident error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    api.get.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Bad applications filter' } },
    })

    const failure = await loadApplications().catch((err) => err)
    expect(failure.message).toBe('Bad applications filter')
    expect(failure.status).toBe(400)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('logs an aborted read at warn level without changing the error contract', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    api.get.mockRejectedValueOnce({ code: 'ERR_CANCELED', name: 'CanceledError' })

    const failure = await loadApplications().catch((err) => err)
    expect(failure).toBeInstanceOf(Error)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('serves two consumers from one api.get and propagates an invalidation to both', async () => {
    api.get.mockResolvedValue({ data: { applications: ONE_APPLICATION } })

    const board = renderHook(() => useCachedQuery(CACHE_KEYS.applications, loadApplications))
    const shell = renderHook(() => useCachedQuery(CACHE_KEYS.applications, loadApplications))

    await waitFor(() => expect(board.result.current.data).toEqual(ONE_APPLICATION))
    await waitFor(() => expect(shell.result.current.data).toEqual(ONE_APPLICATION))
    // One request for the whole screen: the second consumer joins the entry.
    expect(api.get).toHaveBeenCalledTimes(1)

    // A status write landed elsewhere; the server now reports two rows.
    api.get.mockResolvedValue({ data: { applications: TWO_APPLICATIONS } })
    act(() => invalidate(CACHE_KEYS.applications))

    await waitFor(() => expect(board.result.current.data).toEqual(TWO_APPLICATIONS))
    await waitFor(() => expect(shell.result.current.data).toEqual(TWO_APPLICATIONS))
    // The mutation triggered one shared re-read, not one per consumer.
    expect(api.get).toHaveBeenCalledTimes(2)
  })
})

describe('loadCredits — onboarding 404 is not a failed read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('resolves null when the student has no applicant row yet', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 404, data: { detail: 'Applicant profile not found' } },
    })
    await expect(loadCredits()).resolves.toBeNull()
    expect(console.error).not.toHaveBeenCalled()
  })

  it('still reports a genuine failure', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'credits unavailable' } },
    })
    const failure = await loadCredits().catch((err) => err)
    expect(failure.message).toBe('credits unavailable')
    expect(failure.status).toBe(500)
  })
})

describe('loadCreditTransactions — onboarding 404 is not a failed read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes array and non-array payloads from GET /api/credits/transactions', async () => {
    const rows = [{ id: 1, transaction_type: 'spend', amount: -10 }]
    api.get.mockResolvedValueOnce({ data: rows })
    await expect(loadCreditTransactions()).resolves.toEqual(rows)
    expect(api.get).toHaveBeenLastCalledWith('/api/credits/transactions')

    api.get.mockResolvedValueOnce({ data: null })
    await expect(loadCreditTransactions()).resolves.toEqual([])
  })

  it('resolves null on HTTP 404 when the student has no applicant profile yet', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 404, data: { detail: 'Applicant profile not found' } },
    })
    await expect(loadCreditTransactions()).resolves.toBeNull()
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('reports non-404 failures through the shared readFailure policy', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Credit ledger unavailable' } },
    })
    const failure = await loadCreditTransactions().catch((err) => err)
    expect(failure).toBeInstanceOf(Error)
    expect(failure.message).toBe('Credit ledger unavailable')
    expect(failure.status).toBe(500)
    expect(console.error).toHaveBeenCalledTimes(1)
  })
})

describe('dashboard shared loaders', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('loadStudentApplicant resolves null on 404 without logging an error and throws readFailure on 500', async () => {
    api.get.mockResolvedValueOnce({ data: { id: 7, applicant_id: 'app_7' } })
    await expect(loadStudentApplicant()).resolves.toEqual({ id: 7, applicant_id: 'app_7' })
    expect(api.get).toHaveBeenLastCalledWith('/api/student/applicant')

    api.get.mockRejectedValueOnce({ response: { status: 404, data: { detail: 'Not found' } } })
    await expect(loadStudentApplicant()).resolves.toBeNull()
    expect(console.error).not.toHaveBeenCalled()

    api.get.mockRejectedValueOnce({ response: { status: 500, data: { detail: 'db error' } } })
    const failure = await loadStudentApplicant().catch((err) => err)
    expect(failure).toBeInstanceOf(Error)
    expect(failure.message).toBe('db error')
    expect(failure.status).toBe(500)
  })

  it('loadResumeScorecard resolves null on 404 without logging an error and throws readFailure on 500', async () => {
    api.get.mockResolvedValueOnce({ data: { total: 82, breakdown: {} } })
    await expect(loadResumeScorecard()).resolves.toEqual({ total: 82, breakdown: {} })
    expect(api.get).toHaveBeenLastCalledWith('/api/student/resume/scorecard')

    api.get.mockRejectedValueOnce({ response: { status: 404 } })
    await expect(loadResumeScorecard()).resolves.toBeNull()
    expect(console.error).not.toHaveBeenCalled()

    api.get.mockRejectedValueOnce({ response: { status: 503, data: { detail: 'scorer down' } } })
    const failure = await loadResumeScorecard().catch((err) => err)
    expect(failure).toBeInstanceOf(Error)
    expect(failure.message).toBe('scorer down')
    expect(failure.status).toBe(503)
  })

  it('loadStudentProfile returns data or null and normalizes errors', async () => {
    api.get.mockResolvedValueOnce({ data: { personal_info: { name: 'Ada' } } })
    await expect(loadStudentProfile()).resolves.toEqual({ personal_info: { name: 'Ada' } })
    expect(api.get).toHaveBeenLastCalledWith('/api/student/profile')

    api.get.mockRejectedValueOnce({ response: { status: 500, data: { detail: 'profile down' } } })
    const failure = await loadStudentProfile().catch((err) => err)
    expect(failure.message).toBe('profile down')
    expect(failure.status).toBe(500)
  })

  it('loadDashboardRecommendations requests more_limit=0 without ?t= and normalizes slices', async () => {
    api.get.mockResolvedValueOnce({
      data: { recommended: [{ id: 1 }], more_matches: [{ id: 2 }, { id: 3 }] },
    })
    await expect(loadDashboardRecommendations('7')).resolves.toEqual({
      recommended: [{ id: 1 }],
      moreTotal: 2,
    })
    expect(api.get).toHaveBeenLastCalledWith('/api/recommendations/7?more_limit=0')

    api.get.mockResolvedValueOnce({ data: { recommended: [{ id: 1 }], more_total: 9 } })
    await expect(loadDashboardRecommendations(7)).resolves.toEqual({
      recommended: [{ id: 1 }],
      moreTotal: 9,
    })
  })

  it('loadLiveInterviewHistory normalizes non-array payloads to [] and reports failures', async () => {
    api.get.mockResolvedValueOnce({ data: [{ session_id: 's1' }] })
    await expect(loadLiveInterviewHistory()).resolves.toEqual([{ session_id: 's1' }])
    expect(api.get).toHaveBeenLastCalledWith('/api/live-interview/history')

    api.get.mockResolvedValueOnce({ data: null })
    await expect(loadLiveInterviewHistory()).resolves.toEqual([])

    api.get.mockRejectedValueOnce({ response: { status: 404 } })
    await expect(loadLiveInterviewHistory()).resolves.toEqual([])

    api.get.mockRejectedValueOnce({ response: { status: 500, data: { detail: 'history error' } } })
    const failure = await loadLiveInterviewHistory().catch((err) => err)
    expect(failure.message).toBe('history error')
    expect(failure.status).toBe(500)
  })
})
