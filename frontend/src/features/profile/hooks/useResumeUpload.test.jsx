import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useResumeUpload } from './useResumeUpload'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'

const resumeFile = () => new File(['resume'], 'resume.pdf', { type: 'application/pdf' })

function renderUploadHook({ refreshResume } = {}) {
  const refreshResumeMock = refreshResume ?? vi.fn().mockResolvedValue({})
  const refreshRecommendations = vi.fn().mockResolvedValue(undefined)
  const onParsed = vi.fn()
  const { result } = renderHook(() =>
    useResumeUpload({
      refreshResume: refreshResumeMock,
      refreshRecommendations,
    })
  )
  return { result, refreshResumeMock, refreshRecommendations, onParsed }
}

describe('useResumeUpload — parse outcomes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reports a duplicate upload honestly, without parsing or claiming success', async () => {
    api.post.mockResolvedValueOnce({
      data: {
        status: 'duplicate',
        applicant_id: 'app_x',
        message: 'This resume has already been uploaded',
      },
    })
    const { result, refreshRecommendations, onParsed } = renderUploadHook()

    await act(async () => {
      await result.current.upload(resumeFile(), { onParsed })
    })

    expect(result.current.data.statusType).not.toBe('success')
    expect(result.current.data.statusMessage).toMatch(/already on file/i)
    expect(result.current.data.statusMessage).not.toMatch(/parsed successfully/i)
    // The duplicate policy answers without queueing a parse.
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).not.toHaveBeenCalledWith('/parse/app_x', null, expect.anything())
    expect(refreshRecommendations).not.toHaveBeenCalled()
    expect(onParsed).not.toHaveBeenCalled()
  })

  it.each([
    ['ok:false', { ok: false, reason: 'applicant_not_found', status: 'failed' }],
    ['status failed', { status: 'failed', reason: 'extract_failed' }],
    ['parse_status failed', { status: 'accepted', parse_status: 'failed' }],
  ])('renders a failed parse (%s) as an error and does not settle the upload', async (_label, parseBody) => {
    api.post
      .mockResolvedValueOnce({ data: { status: 'ok', applicant_id: 'app_x' } })
      .mockResolvedValueOnce({ data: parseBody })
    const { result, onParsed } = renderUploadHook()

    await act(async () => {
      await result.current.upload(resumeFile(), { onParsed })
    })

    expect(result.current.data.statusType).toBe('error')
    expect(result.current.data.statusMessage).toBeTruthy()
    expect(result.current.parsing).toBe(false)
    expect(onParsed).not.toHaveBeenCalled()
  })

  it('does not claim success when the fresh profile still has no parsed data', async () => {
    api.post
      .mockResolvedValueOnce({ data: { status: 'ok', applicant_id: 'app_x' } })
      .mockResolvedValueOnce({ data: { status: 'accepted', applicant_id: 'app_x' } })
    const { result, onParsed } = renderUploadHook()

    await act(async () => {
      await result.current.upload(resumeFile(), { onParsed })
    })

    // `applicant_id` alone is not proof the parser produced anything.
    expect(result.current.data.statusType).not.toBe('success')
    expect(result.current.data.statusMessage).not.toMatch(/parsed successfully/i)
    expect(result.current.parsing).toBe(false)
    expect(onParsed).not.toHaveBeenCalled()
  })

  it('claims success only when the fresh profile carries parsed data', async () => {
    const parsed = { applicant_id: 'app_x', summary: 'Backend engineer.' }
    api.post
      .mockResolvedValueOnce({ data: { status: 'ok', applicant_id: 'app_x' } })
      .mockResolvedValueOnce({ data: { status: 'accepted', applicant_id: 'app_x' } })
    const { result, refreshRecommendations, onParsed } = renderUploadHook({
      refreshResume: vi.fn().mockResolvedValue(parsed),
    })

    await act(async () => {
      await result.current.upload(resumeFile(), { onParsed })
    })

    expect(result.current.data.statusType).toBe('success')
    expect(result.current.data.statusMessage).toMatch(/parsed successfully/i)
    expect(refreshRecommendations).toHaveBeenCalledWith('app_x')
    expect(onParsed).toHaveBeenCalledWith(parsed)
  })

  it('resets the file input so the same file can be retried after a failure', async () => {
    api.post.mockRejectedValue({
      response: { status: 413, data: { detail: 'File is too large' } },
    })
    const { result } = renderUploadHook()
    const input = {
      target: {
        files: [resumeFile()],
        value: 'C:\\fakepath\\resume.pdf',
      },
    }

    await act(async () => {
      await result.current.upload(input)
    })

    expect(result.current.data.statusType).toBe('error')
    // A file input only fires `change` when its value changes; leaving the
    // previous path behind is what made re-selecting the same file a no-op.
    expect(input.target.value).toBe('')

    act(() => {
      result.current.reset()
    })
    expect(result.current.data.statusMessage).toBe('')

    api.post.mockClear()
    await act(async () => {
      await result.current.upload(input)
    })
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('clears a latched rate-limit error on a new profile action or upload', async () => {
    api.post.mockRejectedValue({
      response: { status: 429, data: { detail: 'Upload rate limit reached. Try again later.' } },
    })
    const { result } = renderUploadHook()

    await act(async () => {
      await result.current.upload(resumeFile())
    })
    expect(result.current.data.statusType).toBe('error')
    expect(result.current.data.statusMessage).toMatch(/rate limit/i)

    // The page calls clearStatus() for avatar upload, preview and edit/save.
    act(() => result.current.clearStatus())
    expect(result.current.data.statusMessage).toBe('')
    expect(result.current.data.statusType).toBe('info')

    // A new upload supersedes the stale message while it is in flight.
    let resolveUpload
    api.post.mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve }))
    await act(async () => {
      result.current.upload(resumeFile())
      await Promise.resolve()
    })
    expect(result.current.data.statusMessage).toBe('Uploading resume...')
    expect(result.current.data.statusType).toBe('info')
    await act(async () => {
      resolveUpload({ data: { status: 'duplicate' } })
      await Promise.resolve()
    })
  })

  it('uploads and parses only once when upload is called twice synchronously', async () => {
    let resolveUpload
    api.post
      .mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve }))
      .mockResolvedValueOnce({ data: { status: 'accepted', applicant_id: 'app_x' } })
    const { result } = renderUploadHook()
    const file = resumeFile()

    // Two calls inside one act: the rendered disabled state has not landed yet,
    // so only the synchronous in-flight ref can stop the duplicate job.
    act(() => {
      result.current.upload(file)
      result.current.upload(file)
    })

    expect(api.post.mock.calls.filter(([url]) => url === '/api/upload/resume')).toHaveLength(1)

    await act(async () => {
      resolveUpload({ data: { status: 'ok', applicant_id: 'app_x' } })
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(api.post.mock.calls.filter(([url]) => url === '/parse/app_x')).toHaveLength(1)
    })
    expect(api.post).toHaveBeenCalledTimes(2)
  })
})
