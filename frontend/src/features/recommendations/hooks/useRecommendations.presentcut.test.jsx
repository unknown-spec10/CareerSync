import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { useRecommendations } from './useRecommendations'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

vi.mock('../../../shared/utils/secureStorage', () => ({
  default: { getItem: vi.fn(), setItem: vi.fn() },
}))

import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { clearQueryCache, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() }

const rec = (id) => ({
  job: { id, title: `Job ${id}` },
  match_score: 0.9 - id * 0.01,
  match_factors: [],
  experience_met: false,
  academic_met: false,
  matched_skills: [],
  partial_skills: [],
})

function mockApi({ recommended, moreMatches, moreTotal }) {
  api.get.mockImplementation((url) => {
    if (url.startsWith('/api/recommendations/')) {
      if (url.includes('more_offset=2')) {
        return Promise.resolve({
          data: { more_matches: [rec(13)], more_total: moreTotal, more_offset: 2 },
        })
      }
      return Promise.resolve({
        data: {
          recommended,
          more_matches: moreMatches,
          total: recommended.length + moreMatches.length,
          recommended_count: recommended.length,
          more_total: moreTotal,
          more_offset: 0,
        },
      })
    }
    if (url === '/api/student/profile') {
      return Promise.resolve({ data: { skills: [], personal_info: {} } })
    }
    if (url === '/api/student/applicant') {
      return Promise.resolve({ data: { id: 7 } })
    }
    if (url === '/api/credits/balance') {
      return Promise.resolve({ data: { current_credits: 50 } })
    }
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })
}

describe('useRecommendations — presentation cut', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    // The shared `credits` entry outlives a test: a warm balance would skip the
    // reads the bypass flow is supposed to make.
    clearQueryCache()
    secureStorage.getItem.mockImplementation((k) => (k === 'db_applicant_id' ? 7 : null))
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('splits the API response into recommended cards + paged more matches', async () => {
    mockApi({ recommended: [rec(1), rec(2)], moreMatches: [rec(11), rec(12)], moreTotal: 2 })
    const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

    await waitFor(() => {
      expect(result.current.rawRecommendations).toHaveLength(2)
    })
    expect(result.current.rawRecommendations.map((r) => r.job.id)).toEqual([1, 2])
    expect(result.current.moreMatches.map((r) => r.job.id)).toEqual([11, 12])
    // Details map covers both slices so JobCards resolve scores.
    expect(Object.keys(result.current.recommendationDetailsByJobId).sort()).toEqual(['1', '11', '12', '2'])
  })

  it('ignores a slow first-pass profile response landing after a fresher pass', async () => {
    // The profile enrichment read is an unawaited .then writer: without a
    // generation guard, pass 1 resolving after pass 2 overwrites the fresh
    // skills/city badges with stale ones.
    const profileResolvers = []
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: { recommended: [rec(1)], more_matches: [], total: 1, more_total: 0, more_offset: 0 },
        })
      }
      if (url === '/api/student/profile') {
        return new Promise((resolve) => profileResolvers.push(resolve))
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7 } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

    await waitFor(() => expect(profileResolvers).toHaveLength(1))
    // Re-running fetchRecommendations reuses the shared in-flight profile read.
    await act(async () => {
      result.current.fetchRecommendations()
    })
    expect(profileResolvers).toHaveLength(1)

    // Invalidating the shared profile starts a fresher read whose result wins
    // even if the stale first read resolves later.
    act(() => {
      invalidate(CACHE_KEYS.studentProfile)
    })
    await waitFor(() => expect(profileResolvers).toHaveLength(2))

    // The fresher (second) pass resolves first and lands.
    await act(async () => {
      profileResolvers[1]({ data: { skills: ['FreshSkill'], personal_info: { location: 'Pune, IN' } } })
    })
    await waitFor(() => expect(result.current.candidateSkills).toEqual(['freshskill']))
    expect(result.current.candidateCity).toBe('pune')

    // The stale first pass resolves late: it must not overwrite either badge.
    await act(async () => {
      profileResolvers[0]({ data: { skills: ['StaleSkill'], personal_info: { location: 'Delhi, IN' } } })
    })
    expect(result.current.candidateSkills).toEqual(['freshskill'])
    expect(result.current.candidateCity).toBe('pune')
  })

  it('ignores a legacy-only payload instead of consuming job_recommendations', async () => {
    // The server no longer repeats the list under the retired key. A payload that
    // still carried only that key must render nothing rather than be treated as
    // the recommended top slice.
    let resolveRecs
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/recommendations/')) {
        return new Promise((resolve) => {
          resolveRecs = resolve
        })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { skills: [], personal_info: {} } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7 } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

    // Resolve the payload explicitly: the profile enrichment read no longer
    // brackets the recommendation read, so it cannot mark the pass as finished.
    await waitFor(() => expect(resolveRecs).toBeTypeOf('function'))
    await act(async () => {
      resolveRecs({ data: { job_recommendations: [rec(1)] } })
    })

    expect(result.current.rawRecommendations).toEqual([])
    expect(result.current.moreMatches).toEqual([])
    expect(result.current.fetchError).toBeNull()
  })

  it('loads further more_matches pages with more_offset and appends them', async () => {
    mockApi({ recommended: [rec(1), rec(2)], moreMatches: [rec(11), rec(12)], moreTotal: 3 })
    const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

    await waitFor(() => {
      expect(result.current.moreMatches).toHaveLength(2)
    })
    expect(result.current.canLoadMoreMatches).toBe(true)

    await act(async () => {
      await result.current.loadMoreMatches()
    })

    expect(result.current.moreMatches.map((r) => r.job.id)).toEqual([11, 12, 13])
    const pageCall = api.get.mock.calls.find(([url]) => url.includes('more_offset=2'))
    expect(pageCall[0]).toContain('purpose=browse')
    expect(pageCall[0]).toContain('include_recommended=false')
    expect(result.current.canLoadMoreMatches).toBe(false)
  })

  it('requests the applicant once when no db_applicant_id is stored and reuses it', async () => {
    secureStorage.getItem.mockImplementation(() => null)
    let resolveApplicant
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        return new Promise((resolve) => {
          resolveApplicant = resolve
        })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [rec(1)], more_matches: [], total: 1 } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { skills: [], personal_info: {} } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

    await waitFor(() => expect(resolveApplicant).toBeTypeOf('function'))
    // With no id stored, this read is the only way to address the cards: it is
    // the one dependency they keep, so nothing is issued before it resolves.
    expect(
      api.get.mock.calls.some(([url]) => url.startsWith('/api/recommendations/'))
    ).toBe(false)

    await act(async () => {
      resolveApplicant({ data: { id: 7, location_city: 'Kolkata' } })
    })

    await waitFor(() => {
      expect(result.current.rawRecommendations).toHaveLength(1)
      expect(result.current.candidateCity).toBe('kolkata')
    })
    const applicantCalls = api.get.mock.calls.filter(([url]) => url === '/api/student/applicant')
    expect(applicantCalls).toHaveLength(1)
    const recCall = api.get.mock.calls.find(([url]) => url.startsWith('/api/recommendations/'))
    expect(recCall[0]).toMatch(/^\/api\/recommendations\/7\?purpose=browse&t=\d+$/)
    expect(secureStorage.setItem).toHaveBeenCalledWith('db_applicant_id', '7')
  })

  it('treats a second recompute while one is in flight as a no-op', async () => {
    mockApi({ recommended: [rec(1)], moreMatches: [], moreTotal: 0 })
    let resolvePost
    api.post.mockImplementation(() => new Promise((resolve) => { resolvePost = resolve }))

    const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))
    await waitFor(() => {
      expect(result.current.rawRecommendations).toHaveLength(1)
    })

    let firstRun
    act(() => {
      firstRun = result.current.handleRecomputeRecommendations(false)
      result.current.handleRecomputeRecommendations(false)
    })

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/api/applicant/7/generate-recommendations')
    expect(result.current.recalcLoading).toBe(true)

    await act(async () => {
      resolvePost({ data: {} })
      await firstRun
    })

    expect(result.current.recalcLoading).toBe(false)
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('re-reads the shared credits key after a bypass so the post-spend balance is shown', async () => {
    let balance = 50
    const balanceReads = []
    api.get.mockImplementation((url) => {
      if (url === '/api/credits/balance') {
        balanceReads.push(balance)
        return Promise.resolve({ data: { current_credits: balance } })
      }
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7 } })
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { skills: [], personal_info: {} } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [rec(1)], more_matches: [], total: 1 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockImplementation(() => {
      balance = 45 // the bypass spent five credits server-side
      return Promise.resolve({ data: { credits_left: 45 } })
    })

    const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))
    await waitFor(() => expect(result.current.creditsBalance).toBe(50))

    await act(async () => {
      await result.current.handleRecomputeRecommendations(true)
    })

    // invalidate('credits') revalidated the shared entry: the hook now renders the
    // post-spend balance instead of the pre-spend copy it opened with.
    await waitFor(() => expect(result.current.creditsBalance).toBe(45))
    expect(balanceReads).toEqual([50, 45])
  })

  describe('request chain', () => {
    // The profile read only feeds the card badges (skills/city) and the applicant
    // read is enrichment once an id is stored, so with a stored id all three
    // reads are in flight together: the cards pay one round trip, not three.
    it('issues the applicant and profile reads before the recommendations read resolves', async () => {
      let resolveApplicant
      let resolveProfile
      let resolveRecs
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applicant') {
          return new Promise((resolve) => {
            resolveApplicant = resolve
          })
        }
        if (url === '/api/student/profile') {
          return new Promise((resolve) => {
            resolveProfile = resolve
          })
        }
        if (url.startsWith('/api/recommendations/')) {
          return new Promise((resolve) => {
            resolveRecs = resolve
          })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

      // Nothing has resolved yet, and all three reads are already issued: the
      // profile does not follow the cards, and the stored id means the applicant
      // read does not precede them either (the serial chain this replaces).
      await waitFor(() => {
        expect(resolveRecs).toBeTypeOf('function')
        expect(resolveApplicant).toBeTypeOf('function')
        expect(resolveProfile).toBeTypeOf('function')
      })
      expect(api.get).toHaveBeenCalledWith('/api/student/applicant')
      expect(api.get).toHaveBeenCalledWith('/api/student/profile')

      // Enrichment resolved while the cards were pending, so the badges are
      // already populated when the cards land.
      await act(async () => {
        resolveApplicant({ data: { id: 7 } })
        resolveProfile({
          data: { skills: [{ name: 'React' }], personal_info: { location: 'Kolkata, India' } },
        })
      })
      await waitFor(() => {
        expect(result.current.candidateSkills).toEqual(['react'])
        expect(result.current.candidateCity).toBe('kolkata')
      })

      await act(async () => {
        resolveRecs({ data: { recommended: [rec(1)], more_matches: [], total: 1 } })
      })
      expect(result.current.rawRecommendations.map((r) => r.job.id)).toEqual([1])
    })

    it('retries previously failed enrichment cache reads on the next fetch pass', async () => {
      let profileFails = true
      let applicantFails = true
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applicant') {
          return applicantFails
            ? Promise.reject({ response: { status: 500, data: { detail: 'applicant down' } } })
            : Promise.resolve({ data: { id: 7, location_city: 'Mumbai' } })
        }
        if (url === '/api/student/profile') {
          return profileFails
            ? Promise.reject({ response: { status: 500, data: { detail: 'profile down' } } })
            : Promise.resolve({
                data: { skills: [{ name: 'Python' }], personal_info: { location: 'Pune, IN' } },
              })
        }
        if (url.startsWith('/api/recommendations/')) {
          return Promise.resolve({ data: { recommended: [rec(1)], more_matches: [], total: 1 } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))
      await waitFor(() => expect(result.current.rawRecommendations).toHaveLength(1))
      await waitFor(() =>
        expect(api.get.mock.calls.filter(([url]) => url === '/api/student/profile')).toHaveLength(1)
      )
      expect(result.current.candidateSkills).toEqual([])
      expect(result.current.candidateCity).toBe('')

      profileFails = false
      applicantFails = false
      await act(async () => {
        await result.current.fetchRecommendations()
      })

      await waitFor(() => expect(result.current.candidateSkills).toEqual(['python']))
      expect(result.current.candidateCity).toBe('mumbai')
      expect(
        api.get.mock.calls.filter(([url]) => url === '/api/student/profile')
      ).toHaveLength(2)
      expect(
        api.get.mock.calls.filter(([url]) => url === '/api/student/applicant')
      ).toHaveLength(2)
    })

    it('keeps the recommendations when only the profile enrichment read fails', async () => {
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applicant') {
          return Promise.resolve({ data: { id: 7 } })
        }
        if (url === '/api/student/profile') {
          return Promise.reject({ response: { status: 500, data: { detail: 'profile down' } } })
        }
        if (url.startsWith('/api/recommendations/')) {
          return Promise.resolve({ data: { recommended: [rec(1)], more_matches: [], total: 1 } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

      await waitFor(() => {
        expect(result.current.rawRecommendations.map((r) => r.job.id)).toEqual([1])
      })
      // Enrichment only: logged, never the page banner, and the cards stay.
      expect(result.current.fetchError).toBeNull()
      expect(result.current.candidateSkills).toEqual([])
      expect(console.error).toHaveBeenCalledWith(
        'Shared API read failed:',
        expect.anything()
      )
    })

    it('treats an applicant read failure with no stored id as the page-level error', async () => {
      secureStorage.getItem.mockImplementation(() => null)
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applicant') {
          return Promise.reject({
            response: { status: 500, data: { detail: 'Applicant read failed' } },
          })
        }
        if (url === '/api/student/profile') {
          return Promise.resolve({ data: { skills: [], personal_info: {} } })
        }
        if (url.startsWith('/api/recommendations/')) {
          return Promise.resolve({ data: { recommended: [rec(1)], more_matches: [], total: 1 } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

      await waitFor(() => {
        expect(result.current.fetchError).toBe('Applicant read failed')
      })
      expect(result.current.needsResume).toBe(false)
      // Without an id the cards cannot be addressed at all: no read is issued.
      expect(
        api.get.mock.calls.map(([url]) => url).some((url) => url.startsWith('/api/recommendations/'))
      ).toBe(false)
    })

    it('treats an applicant 404 with no stored id as a non-error needsResume state', async () => {
      secureStorage.getItem.mockImplementation(() => null)
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applicant') {
          return Promise.reject({
            response: { status: 404, data: { detail: 'Applicant profile not found. Please upload your resume.' } },
          })
        }
        if (url === '/api/student/profile') {
          return Promise.resolve({ data: { skills: [], personal_info: {} } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      const { result } = renderHook(() => useRecommendations({ enabled: true, toast }))

      await waitFor(() => {
        expect(result.current.needsResume).toBe(true)
      })
      expect(result.current.fetchError).toBeNull()
      expect(result.current.rawRecommendations).toEqual([])
      expect(
        api.get.mock.calls.map(([url]) => url).some((url) => url.startsWith('/api/recommendations/'))
      ).toBe(false)
    })
  })
})
