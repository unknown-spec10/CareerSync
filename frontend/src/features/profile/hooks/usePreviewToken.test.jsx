import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { usePreviewToken } from './usePreviewToken'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
  apiUrl: (path) => path,
}))

import api from '../../../shared/api/api'

describe('usePreviewToken', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('does not mint a preview token on mount and mints on demand with invalidateCache: false', async () => {
    api.post.mockResolvedValue({ data: { preview_token: 'tok-1' } })

    const { result } = renderHook(() =>
      usePreviewToken({ enabled: true, resumeToken: 0, filename: 'ada.pdf' })
    )

    expect(api.post).not.toHaveBeenCalled()
    expect(result.current.data.previewUrl).toBe('')
    expect(result.current.data.downloadUrl).toBe('/api/student/resume/preview?download=1')
    expect(result.current.data.showPreview).toBe(false)

    await act(async () => {
      await result.current.toggle()
    })

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/api/student/resume/preview-token', null, {
      invalidateCache: false,
    })
    expect(result.current.data.showPreview).toBe(true)
    expect(result.current.data.previewUrl).toContain('token=tok-1')
  })

  it('reuses a cached token within 4 minutes and re-mints after expiry', async () => {
    api.post
      .mockResolvedValueOnce({ data: { preview_token: 'tok-fresh' } })
      .mockResolvedValueOnce({ data: { preview_token: 'tok-refreshed' } })

    const { result } = renderHook(() =>
      usePreviewToken({ enabled: true, resumeToken: 0, filename: 'ada.pdf' })
    )

    await act(async () => {
      await result.current.toggle()
    })
    expect(api.post).toHaveBeenCalledTimes(1)

    // Hide and reopen within 4 minutes -> reuses cached token.
    await act(async () => {
      await result.current.toggle()
    })
    expect(result.current.data.showPreview).toBe(false)

    vi.advanceTimersByTime(3 * 60 * 1000)
    await act(async () => {
      await result.current.toggle()
    })
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(result.current.data.previewUrl).toContain('token=tok-fresh')

    // Hide and reopen after 4 minutes -> mints a new token.
    await act(async () => {
      await result.current.toggle()
    })
    vi.advanceTimersByTime(2 * 60 * 1000)
    await act(async () => {
      await result.current.toggle()
    })
    expect(api.post).toHaveBeenCalledTimes(2)
    expect(result.current.data.previewUrl).toContain('token=tok-refreshed')
  })

  it('resets the cached token and closes preview when enabled becomes false or resumeToken changes', async () => {
    api.post
      .mockResolvedValueOnce({ data: { preview_token: 'tok-v1' } })
      .mockResolvedValueOnce({ data: { preview_token: 'tok-v2' } })
      .mockResolvedValueOnce({ data: { preview_token: 'tok-v3' } })

    const { result, rerender } = renderHook(
      ({ enabled, resumeToken }) =>
        usePreviewToken({ enabled, resumeToken, filename: 'ada.pdf' }),
      { initialProps: { enabled: true, resumeToken: 0 } }
    )

    await act(async () => {
      await result.current.toggle()
    })
    expect(result.current.data.showPreview).toBe(true)
    expect(result.current.data.previewUrl).toContain('token=tok-v1')

    // Advancing resumeToken (new resume or profile save) clears token and closes preview.
    rerender({ enabled: true, resumeToken: 1 })
    expect(result.current.data.showPreview).toBe(false)
    expect(result.current.data.previewUrl).toBe('')
    expect(api.post).toHaveBeenCalledTimes(1)

    // Reopening mints a new token instead of reusing tok-v1.
    await act(async () => {
      await result.current.toggle()
    })
    expect(api.post).toHaveBeenCalledTimes(2)
    expect(result.current.data.previewUrl).toContain('token=tok-v2')

    // Disabling preview clears token and closes preview.
    rerender({ enabled: false, resumeToken: 1 })
    expect(result.current.data.showPreview).toBe(false)
    expect(result.current.data.previewUrl).toBe('')

    rerender({ enabled: true, resumeToken: 1 })
    expect(api.post).toHaveBeenCalledTimes(2)
    await act(async () => {
      await result.current.toggle()
    })
    expect(api.post).toHaveBeenCalledTimes(3)
    expect(result.current.data.previewUrl).toContain('token=tok-v3')
  })

  it('performs zero network requests and keeps showPreview false when disabled', async () => {
    const { result } = renderHook(() =>
      usePreviewToken({ enabled: false, resumeToken: null, filename: null })
    )

    expect(result.current.data.showPreview).toBe(false)
    expect(result.current.data.previewUrl).toBe('')
    expect(api.post).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.toggle()
    })

    expect(api.post).not.toHaveBeenCalled()
    expect(result.current.data.showPreview).toBe(false)
    expect(result.current.data.previewUrl).toBe('')
    expect(result.current.error).toBe('')
  })

  it('downloads the resume blob, cleans up the anchor, and defers URL revocation', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock-resume')
    const revokeObjectURL = vi.fn()
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    let clickedAnchor = null
    let attachedDuringClick = false
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      clickedAnchor = this
      attachedDuringClick = document.body.contains(this)
    })

    api.get.mockResolvedValueOnce({ data: 'pdf-bytes' })

    try {
      const { result } = renderHook(() =>
        usePreviewToken({ enabled: true, resumeToken: 0, filename: 'ada.pdf' })
      )

      const preventDefault = vi.fn()
      await act(async () => {
        await result.current.download({ preventDefault }, { uploadId: 42, filename: 'custom.pdf' })
      })

      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(api.get).toHaveBeenCalledWith('/api/student/resume/preview?download=1&upload_id=42', {
        responseType: 'blob',
      })
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(attachedDuringClick).toBe(true)
      expect(clickedAnchor.getAttribute('href')).toBe('blob:mock-resume')
      expect(clickedAnchor.download).toBe('custom.pdf')
      expect(document.body.querySelectorAll('a')).toHaveLength(0)

      expect(revokeObjectURL).not.toHaveBeenCalled()
      vi.advanceTimersByTime(0)
      expect(revokeObjectURL).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-resume')
      expect(result.current.error).toBe('')
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })
})
