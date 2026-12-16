import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { useScorecard } from './useScorecard'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const jobFrom = (url) => {
  const match = url.match(/job_id=(\d+)/)
  return match ? match[1] : 'general'
}

describe('useScorecard', () => {
  let calls

  beforeEach(() => {
    vi.clearAllMocks()
    calls = []
    api.get.mockImplementation((url, config) => {
      const pending = deferred()
      calls.push({ job: jobFrom(url), signal: config?.signal, ...pending })
      return pending.promise
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('ignores a slow response for the previous job after a rapid switch', async () => {
    const { result, rerender } = renderHook(
      ({ jobId }) =>
        useScorecard({ enabled: true, jobId, resumeToken: 'resume-v1' }),
      { initialProps: { jobId: '101' } },
    )

    expect(result.current.loading).toBe(true)
    rerender({ jobId: '202' })

    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls.map((call) => call.job)).toEqual(['101', '202'])
    // The superseded request was actually aborted, not just ignored in state.
    expect(calls[0].signal.aborted).toBe(true)
    expect(calls[1].signal.aborted).toBe(false)

    // The new job answers first.
    await act(async () => {
      calls[1].resolve({ data: { total: 90, target_job_title: 'New Job' } })
    })
    expect(result.current.data.target_job_title).toBe('New Job')
    expect(result.current.loading).toBe(false)

    // The old job's late success must not repaint the card or re-enable loading.
    await act(async () => {
      calls[0].resolve({ data: { total: 10, target_job_title: 'Old Job' } })
    })
    expect(result.current.data.target_job_title).toBe('New Job')
    expect(result.current.data.total).toBe(90)
    expect(result.current.error).toBe('')
    expect(result.current.loading).toBe(false)
  })

  it('ignores a late failure from a retired job instead of showing its error', async () => {
    const { result, rerender } = renderHook(
      ({ jobId }) =>
        useScorecard({ enabled: true, jobId, resumeToken: 'resume-v1' }),
      { initialProps: { jobId: '11' } },
    )
    rerender({ jobId: '22' })
    await waitFor(() => expect(calls).toHaveLength(2))

    await act(async () => {
      calls[1].resolve({ data: { total: 55, target_job_title: 'Current' } })
    })
    await act(async () => {
      calls[0].reject({
        response: { status: 500, data: { detail: 'Old grader offline' } },
      })
    })

    expect(result.current.data.target_job_title).toBe('Current')
    expect(result.current.error).toBe('')
  })

  it('lets an explicit refresh supersede the in-flight request too', async () => {
    const { result } = renderHook(() =>
      useScorecard({ enabled: true, jobId: '', resumeToken: 'resume-v1' }),
    )
    await waitFor(() => expect(calls).toHaveLength(1))

    await act(async () => {
      result.current.refresh()
    })
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[0].signal.aborted).toBe(true)

    await act(async () => {
      calls[1].resolve({ data: { total: 42 } })
    })
    await act(async () => {
      calls[0].resolve({ data: { total: 1 } })
    })
    expect(result.current.data.total).toBe(42)
  })

  it('retires an in-flight grade when grading is disabled', async () => {
    const { result, rerender } = renderHook(
      ({ enabled }) =>
        useScorecard({ enabled, jobId: '7', resumeToken: 'resume-v1' }),
      { initialProps: { enabled: true } },
    )
    await waitFor(() => expect(calls).toHaveLength(1))

    rerender({ enabled: false })
    expect(calls[0].signal.aborted).toBe(true)
    expect(result.current.loading).toBe(false)

    await act(async () => {
      calls[0].resolve({ data: { total: 99 } })
    })
    expect(result.current.data).toBeNull()
  })

  it('does not refetch while resumeToken stays stable and refetches once when it increments', async () => {
    const { rerender } = renderHook(
      ({ resumeToken }) =>
        useScorecard({ enabled: true, jobId: '', resumeToken }),
      { initialProps: { resumeToken: 0 } },
    )
    await waitFor(() => expect(calls).toHaveLength(1))

    rerender({ resumeToken: 0 })
    expect(calls).toHaveLength(1)

    rerender({ resumeToken: 1 })
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[0].signal.aborted).toBe(true)
  })
})
