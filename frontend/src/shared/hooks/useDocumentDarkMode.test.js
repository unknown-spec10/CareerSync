import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import defaultUseDocumentDarkMode, { useDocumentDarkMode } from './useDocumentDarkMode'

describe('useDocumentDarkMode', () => {
  beforeEach(() => {
    document.documentElement.classList.remove('dark')
  })

  afterEach(() => {
    cleanup()
    document.documentElement.classList.remove('dark')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('exports the same hook as both named and default export', () => {
    expect(defaultUseDocumentDarkMode).toBe(useDocumentDarkMode)
  })

  it('returns false initially when the document root lacks the dark class', () => {
    const { result } = renderHook(() => useDocumentDarkMode())
    expect(result.current).toBe(false)
  })

  it('returns true initially when the document root already has the dark class', () => {
    document.documentElement.classList.add('dark')
    const { result } = renderHook(() => useDocumentDarkMode())
    expect(result.current).toBe(true)
  })

  it('updates when the dark class is toggled on documentElement', async () => {
    const { result, unmount } = renderHook(() => useDocumentDarkMode())
    expect(result.current).toBe(false)

    await act(async () => {
      document.documentElement.classList.add('dark')
      await Promise.resolve()
    })

    expect(result.current).toBe(true)

    await act(async () => {
      document.documentElement.classList.remove('dark')
      await Promise.resolve()
    })

    expect(result.current).toBe(false)
    unmount()
  })

  it('disconnects the MutationObserver on unmount', () => {
    const observe = vi.fn()
    const disconnect = vi.fn()
    const MockMutationObserver = vi.fn(() => ({
      observe,
      disconnect,
    }))
    vi.stubGlobal('MutationObserver', MockMutationObserver)

    const { unmount } = renderHook(() => useDocumentDarkMode())

    expect(MockMutationObserver).toHaveBeenCalledTimes(1)
    expect(observe).toHaveBeenCalledWith(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    expect(disconnect).not.toHaveBeenCalled()

    unmount()

    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('falls back safely when MutationObserver is unavailable', () => {
    vi.stubGlobal('MutationObserver', undefined)
    document.documentElement.classList.add('dark')

    const { result, unmount } = renderHook(() => useDocumentDarkMode())

    expect(result.current).toBe(true)
    expect(() => unmount()).not.toThrow()
  })
})
