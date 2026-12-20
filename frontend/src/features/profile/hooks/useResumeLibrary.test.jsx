import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { requestResumePreview, useResumeLibrary } from './useResumeLibrary'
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

  it('exposes a stable previewResume reference delegating to requestResumePreview', async () => {
    const { result, rerender } = renderHook(() => useResumeLibrary({ enabled: false }))
    const firstRef = result.current.previewResume
    expect(firstRef).toBe(requestResumePreview)

    rerender()
    expect(result.current.previewResume).toBe(firstRef)

    const pdfBlob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    api.post.mockResolvedValueOnce({
      data: pdfBlob,
      headers: { 'x-resume-page-count': '2' },
    })

    const preview = await result.current.previewResume({ template: 'classic' })
    expect(preview).toEqual({ ok: true, blob: pdfBlob, pageCount: 2 })
  })
})

describe('requestResumePreview', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns the PDF blob and parsed x-resume-page-count header', async () => {
    const payload = { template: 'technical', label: 'Technical Resume' }
    const pdfBlob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    api.post.mockResolvedValueOnce({
      data: pdfBlob,
      headers: { 'x-resume-page-count': '3' },
    })

    const result = await requestResumePreview(payload)

    expect(api.post).toHaveBeenCalledWith('/api/student/resumes/preview', payload, {
      responseType: 'blob',
      invalidateCache: false,
    })
    expect(result.ok).toBe(true)
    expect(result.blob).toBe(pdfBlob)
    expect(result.pageCount).toBe(3)
  })

  it('wraps non-Blob response data as an application/pdf Blob and handles invalid/missing page count headers', async () => {
    api.post.mockResolvedValueOnce({
      data: '%PDF-1.4',
      headers: { 'X-Resume-Page-Count': '0' },
    })

    const result = await requestResumePreview({ template: 'classic' })

    expect(result.ok).toBe(true)
    expect(result.blob).toBeInstanceOf(Blob)
    expect(result.blob.type).toBe('application/pdf')
    expect(result.pageCount).toBeNull()
  })

  it('decodes JSON detail messages from Blob error responses', async () => {
    const errorBlob = new Blob(
      [JSON.stringify({ detail: 'Resume summary exceeds maximum length.' })],
      { type: 'application/json' }
    )
    api.post.mockRejectedValueOnce({
      response: { status: 422, data: errorBlob },
    })

    const result = await requestResumePreview({ template: 'classic' })

    expect(result).toEqual({
      ok: false,
      error: 'Resume summary exceeds maximum length.',
    })
  })

  it('falls back to getApiError when Blob error body is non-JSON or empty', async () => {
    const plainBlob = new Blob(['Internal Server Error'], { type: 'text/plain' })
    api.post.mockRejectedValueOnce({
      response: { status: 500, data: plainBlob },
    })

    const result = await requestResumePreview({ template: 'classic' })

    expect(result).toEqual({
      ok: false,
      error: 'Could not render PDF preview.',
    })
  })
})
