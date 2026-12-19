import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useCopyStatus } from './useCopyStatus'

vi.mock('../utils/clipboard', () => ({
  copyTextToClipboard: vi.fn(),
}))

import { copyTextToClipboard } from '../utils/clipboard'

describe('useCopyStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('announces copied state and resets after timeoutMs', async () => {
    copyTextToClipboard.mockResolvedValueOnce(true)
    const { result } = renderHook(() =>
      useCopyStatus({
        timeoutMs: 1500,
        copiedMessage: 'Snippet copied.',
      })
    )

    expect(result.current.status).toBe('idle')
    expect(result.current.copied).toBe(false)
    expect(result.current.failed).toBe(false)
    expect(result.current.liveMessage).toBe('')

    let ok
    await act(async () => {
      ok = await result.current.copy('const x = 1')
    })

    expect(ok).toBe(true)
    expect(copyTextToClipboard).toHaveBeenCalledWith('const x = 1')
    expect(result.current.status).toBe('copied')
    expect(result.current.copied).toBe(true)
    expect(result.current.failed).toBe(false)
    expect(result.current.liveMessage).toBe('Snippet copied.')

    act(() => {
      vi.advanceTimersByTime(1499)
    })
    expect(result.current.copied).toBe(true)
    expect(result.current.liveMessage).toBe('Snippet copied.')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current.status).toBe('idle')
    expect(result.current.copied).toBe(false)
    expect(result.current.liveMessage).toBe('')
  })

  it('announces failed state and resets after timeoutMs', async () => {
    copyTextToClipboard.mockResolvedValueOnce(false)
    const { result } = renderHook(() =>
      useCopyStatus({
        timeoutMs: 1500,
        failedMessage: 'Clipboard blocked.',
      })
    )

    let ok
    await act(async () => {
      ok = await result.current.copy('secret')
    })

    expect(ok).toBe(false)
    expect(result.current.status).toBe('failed')
    expect(result.current.copied).toBe(false)
    expect(result.current.failed).toBe(true)
    expect(result.current.liveMessage).toBe('Clipboard blocked.')

    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(result.current.status).toBe('idle')
    expect(result.current.failed).toBe(false)
    expect(result.current.liveMessage).toBe('')
  })

  it('clears liveMessage before repeated clicks so screen readers re-announce', async () => {
    let resolveSecond
    copyTextToClipboard
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve
          })
      )

    const { result } = renderHook(() =>
      useCopyStatus({ timeoutMs: 1500, copiedMessage: 'Copied text.' })
    )

    await act(async () => {
      await result.current.copy('hello')
    })
    expect(result.current.liveMessage).toBe('Copied text.')

    let secondPromise
    act(() => {
      secondPromise = result.current.copy('hello')
    })
    // Cleared synchronously before the second write finishes.
    expect(result.current.liveMessage).toBe('')

    await act(async () => {
      resolveSecond(true)
      await secondPromise
    })
    expect(result.current.liveMessage).toBe('Copied text.')
  })

  it('cleans up pending reset timers on unmount without errors', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    copyTextToClipboard.mockResolvedValueOnce(true)

    const { result, unmount } = renderHook(() => useCopyStatus({ timeoutMs: 1500 }))

    await act(async () => {
      await result.current.copy('cleanup me')
    })
    expect(result.current.copied).toBe(true)

    unmount()
    expect(clearTimeoutSpy).toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(5000)
    })
  })

  it('returns false without touching clipboard when text is empty', async () => {
    const { result } = renderHook(() => useCopyStatus())

    let ok
    await act(async () => {
      ok = await result.current.copy('')
    })

    expect(ok).toBe(false)
    expect(copyTextToClipboard).not.toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
    expect(result.current.liveMessage).toBe('')
  })
})
