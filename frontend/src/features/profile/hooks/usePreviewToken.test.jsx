import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { usePreviewToken } from './usePreviewToken'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
  apiUrl: (path) => path,
}))

import api from '../../../shared/api/api'

describe('usePreviewToken', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('performs zero network requests and keeps showPreview false when toggle() is called while disabled', async () => {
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

  it('mints a preview token and opens preview when enabled, then resets when disabled', async () => {
    api.post.mockResolvedValue({ data: { preview_token: 'tok-123' } })

    const { result, rerender } = renderHook(
      ({ enabled, resumeToken, filename }) =>
        usePreviewToken({ enabled, resumeToken, filename }),
      {
        initialProps: {
          enabled: true,
          resumeToken: { id: 1 },
          filename: 'resume.pdf',
        },
      }
    )

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/student/resume/preview-token')
      expect(result.current.data.previewUrl).toContain('token=tok-123')
    })

    await act(async () => {
      await result.current.toggle()
    })
    expect(result.current.data.showPreview).toBe(true)

    rerender({ enabled: false, resumeToken: { id: 1 }, filename: null })
    await waitFor(() => {
      expect(result.current.data.showPreview).toBe(false)
      expect(result.current.data.previewUrl).toBe('')
    })
  })
})
