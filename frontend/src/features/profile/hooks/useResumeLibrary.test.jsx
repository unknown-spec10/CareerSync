import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useResumeLibrary } from './useResumeLibrary'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

import api from '../../../shared/api/api'

describe('useResumeLibrary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('surfaces the API error detail and clears it on a successful retry', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 503, data: { detail: 'Resume library temporarily unavailable.' } },
    })

    const { result } = renderHook(() => useResumeLibrary({ enabled: true }))
    await waitFor(() =>
      expect(result.current.error).toBe('Resume library temporarily unavailable.')
    )

    api.get.mockResolvedValueOnce({
      data: {
        resumes: [
          { id: 2, label: 'Backend', is_primary: false, created_at: '2026-01-01T00:00:00' },
          { id: 1, label: 'Primary', is_primary: true, created_at: '2026-01-02T00:00:00' },
        ],
        max_resumes: 5,
      },
    })

    let items
    await act(async () => {
      items = await result.current.refresh()
    })
    expect(items.map((item) => item.id)).toEqual([1, 2])
    expect(result.current.error).toBe('')
    expect(result.current.resumes.map((item) => item.label)).toEqual(['Primary', 'Backend'])
    expect(result.current.maxResumes).toBe(5)
    expect(api.get).toHaveBeenCalledTimes(2)
  })
})
