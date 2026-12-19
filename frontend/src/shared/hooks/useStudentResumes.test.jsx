import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

vi.mock('../api/api', () => ({
  default: { get: vi.fn() },
}))

import api from '../api/api'
import { clearQueryCache } from './useCachedQuery'
import { fetchStudentResumes, useStudentResumes } from './useStudentResumes'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('fetchStudentResumes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('normalizes resumes and positive max_resumes from the API response', async () => {
    api.get.mockResolvedValue({
      data: {
        resumes: [{ id: 1, label: 'Main', is_primary: true }],
        max_resumes: 5,
      },
    })

    const result = await fetchStudentResumes()

    expect(api.get).toHaveBeenCalledWith('/api/student/resumes')
    expect(result).toEqual({
      resumes: [{ id: 1, label: 'Main', is_primary: true }],
      maxResumes: 5,
    })
  })

  it('defaults to empty resumes and null maxResumes when payload fields are missing or invalid', async () => {
    api.get.mockResolvedValue({
      data: { resumes: null, max_resumes: 0 },
    })

    const result = await fetchStudentResumes()

    expect(result).toEqual({ resumes: [], maxResumes: null })
  })
})

describe('useStudentResumes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
  })

  afterEach(() => {
    clearQueryCache()
  })

  it('does not fetch when disabled and keeps state empty', () => {
    const { result } = renderHook(() => useStudentResumes({ enabled: false }))

    expect(api.get).not.toHaveBeenCalled()
    expect(result.current.resumes).toEqual([])
    expect(result.current.selectedUploadId).toBe('')
  })

  it('selects the primary resume and converts its id to a string', async () => {
    const list = [
      { id: 10, label: 'Secondary', is_primary: false },
      { id: 42, label: 'Primary', is_primary: true },
    ]
    api.get.mockResolvedValue({ data: { resumes: list, max_resumes: 10 } })

    const { result } = renderHook(() => useStudentResumes({ enabled: true }))

    await waitFor(() => expect(result.current.resumes).toEqual(list))
    expect(result.current.selectedUploadId).toBe('42')
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('falls back to the first resume when none is marked primary', async () => {
    const list = [
      { id: 17, label: 'First', is_primary: false },
      { id: 19, label: 'Second', is_primary: false },
    ]
    api.get.mockResolvedValue({ data: { resumes: list } })

    const { result } = renderHook(() => useStudentResumes())

    await waitFor(() => expect(result.current.resumes).toEqual(list))
    expect(result.current.selectedUploadId).toBe('17')
  })

  it('handles an empty resume list with an empty selectedUploadId', async () => {
    api.get.mockResolvedValue({ data: { resumes: [] } })

    const { result } = renderHook(() => useStudentResumes({ enabled: true }))

    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1))
    expect(result.current.resumes).toEqual([])
    expect(result.current.selectedUploadId).toBe('')
  })

  it('preserves resumes and selectedUploadId while disabled across modal close/reopen', async () => {
    const list = [
      { id: 5, label: 'Primary', is_primary: true },
      { id: 6, label: 'Backup', is_primary: false },
    ]
    api.get.mockResolvedValue({ data: { resumes: list } })

    const { result, rerender } = renderHook(
      ({ enabled }) => useStudentResumes({ enabled }),
      { initialProps: { enabled: true } }
    )

    await waitFor(() => expect(result.current.selectedUploadId).toBe('5'))
    act(() => {
      result.current.setSelectedUploadId('6')
    })

    rerender({ enabled: false })

    expect(result.current.resumes).toEqual(list)
    expect(result.current.selectedUploadId).toBe('6')
    expect(api.get).toHaveBeenCalledTimes(1)

    // Calling refresh while disabled is a no-op and does not drop the cache.
    await act(async () => {
      await result.current.refresh()
    })
    expect(api.get).toHaveBeenCalledTimes(1)

    rerender({ enabled: true })
    expect(result.current.resumes).toEqual(list)
    expect(result.current.selectedUploadId).toBe('6')
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('allows updating selectedUploadId via setSelectedUploadId', async () => {
    const list = [
      { id: 1, label: 'Primary', is_primary: true },
      { id: 2, label: 'Backup', is_primary: false },
    ]
    api.get.mockResolvedValue({ data: { resumes: list } })

    const { result } = renderHook(() => useStudentResumes({ enabled: true }))

    await waitFor(() => expect(result.current.selectedUploadId).toBe('1'))

    act(() => {
      result.current.setSelectedUploadId('2')
    })

    expect(result.current.selectedUploadId).toBe('2')
  })

  it('preserves the loaded list and selection on a transient refresh failure', async () => {
    const list = [{ id: 9, label: 'Primary', is_primary: true }]
    api.get
      .mockResolvedValueOnce({ data: { resumes: list } })
      .mockRejectedValueOnce(new Error('network error'))

    const { result } = renderHook(() => useStudentResumes({ enabled: true }))

    await waitFor(() => expect(result.current.selectedUploadId).toBe('9'))

    // Explicit refresh invalidates the cache and triggers a second fetch that fails.
    await act(async () => {
      await result.current.refresh()
    })

    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    expect(result.current.resumes).toEqual(list)
    expect(result.current.selectedUploadId).toBe('9')
  })

  it('reuses cached resumes across remounts within TTL without refetching', async () => {
    const list = [
      { id: 10, label: 'Secondary', is_primary: false },
      { id: 42, label: 'Primary', is_primary: true },
    ]
    api.get.mockResolvedValue({ data: { resumes: list, max_resumes: 10 } })

    const first = renderHook(() => useStudentResumes({ enabled: true }))
    await waitFor(() => expect(first.result.current.selectedUploadId).toBe('42'))
    expect(api.get).toHaveBeenCalledTimes(1)
    first.unmount()

    const second = renderHook(() => useStudentResumes({ enabled: true }))
    await waitFor(() => expect(second.result.current.resumes).toEqual(list))
    expect(second.result.current.selectedUploadId).toBe('42')
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('invalidates the shared cache on refresh and loads updated resumes', async () => {
    const initial = [{ id: 1, label: 'Initial', is_primary: true }]
    const updated = [
      { id: 1, label: 'Initial', is_primary: false },
      { id: 2, label: 'New Primary', is_primary: true },
    ]
    api.get
      .mockResolvedValueOnce({ data: { resumes: initial } })
      .mockResolvedValueOnce({ data: { resumes: updated } })

    const { result } = renderHook(() => useStudentResumes({ enabled: true }))
    await waitFor(() => expect(result.current.selectedUploadId).toBe('1'))
    expect(api.get).toHaveBeenCalledTimes(1)

    await act(async () => {
      await result.current.refresh()
    })

    // The user's existing selection (still present) is preserved across refresh.
    await waitFor(() => expect(result.current.resumes).toEqual(updated))
    expect(result.current.selectedUploadId).toBe('1')
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('updates local state and invalidates the cache on addResume', async () => {
    const initial = [{ id: 1, label: 'Initial', is_primary: true }]
    const created = { id: 99, label: 'Generated', is_primary: true }
    const serverAfter = [created, { id: 1, label: 'Initial', is_primary: false }]
    api.get
      .mockResolvedValueOnce({ data: { resumes: initial } })
      .mockResolvedValueOnce({ data: { resumes: serverAfter } })

    const { result } = renderHook(() => useStudentResumes({ enabled: true }))
    await waitFor(() => expect(result.current.selectedUploadId).toBe('1'))
    expect(api.get).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.addResume(created)
    })

    expect(result.current.selectedUploadId).toBe('99')
    expect(result.current.resumes[0].id).toBe(99)
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
  })

  it('ignores resolution and rejection after unmount', async () => {
    const pendingResolve = deferred()
    api.get.mockReturnValueOnce(pendingResolve.promise)

    const { unmount } = renderHook(() => useStudentResumes({ enabled: true }))
    unmount()

    await act(async () => {
      pendingResolve.resolve({ data: { resumes: [{ id: 1, is_primary: true }] } })
      await pendingResolve.promise
    })

    clearQueryCache()

    const pendingReject = deferred()
    api.get.mockReturnValueOnce(pendingReject.promise)

    const second = renderHook(() => useStudentResumes({ enabled: true }))
    second.unmount()

    await act(async () => {
      pendingReject.reject(new Error('late failure'))
      await pendingReject.promise.catch(() => {})
    })

    expect(api.get).toHaveBeenCalledTimes(2)
  })
})
