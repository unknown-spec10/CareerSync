import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useToast } from './useToast'

const setup = () => renderHook(() => useToast())

describe('useToast — one notice per incident, bounded queue', () => {
  it('does not stack the same message twice (the duplicate-report guard)', () => {
    const { result } = setup()

    act(() => {
      result.current.error('Unable to load jobs')
      result.current.error('Unable to load jobs')
    })

    expect(result.current.toasts).toHaveLength(1)
    expect(result.current.toasts[0].message).toBe('Unable to load jobs')
  })

  it('refreshes the duplicate with a new id so its timer restarts', () => {
    const { result } = setup()

    act(() => {
      result.current.error('Server error')
    })
    const firstId = result.current.toasts[0].id

    act(() => {
      result.current.error('Server error')
    })

    expect(result.current.toasts).toHaveLength(1)
    expect(result.current.toasts[0].id).not.toBe(firstId)
  })

  it('treats whitespace and casing differences as the same message', () => {
    const { result } = setup()

    act(() => {
      result.current.warning('Recording  limit reached')
      result.current.warning('recording limit reached')
    })

    expect(result.current.toasts).toHaveLength(1)
  })

  it('keeps different messages and different types separate', () => {
    const { result } = setup()

    act(() => {
      result.current.error('Unable to save')
      result.current.success('Unable to save')
      result.current.error('Unable to load')
    })

    expect(result.current.toasts).toHaveLength(3)
  })

  it('caps the visible queue so a burst cannot cover the page', () => {
    const { result } = setup()

    act(() => {
      for (let i = 0; i < 7; i += 1) result.current.info(`Notice ${i}`)
    })

    expect(result.current.toasts).toHaveLength(4)
    expect(result.current.toasts.map((toast) => toast.message)).toEqual([
      'Notice 3',
      'Notice 4',
      'Notice 5',
      'Notice 6',
    ])
  })

  it('ignores empty messages instead of rendering a blank toast', () => {
    const { result } = setup()

    act(() => {
      result.current.error('   ')
      result.current.error(null)
    })

    expect(result.current.toasts).toHaveLength(0)
  })
})
