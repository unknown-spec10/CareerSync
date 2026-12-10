import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act } from '@testing-library/react'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'
import Evaluating from './Evaluating'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Evaluating sequential polling', () => {
  it('never stacks polls: next tick is scheduled only after the prior response settles', async () => {
    const first = deferred()
    api.get.mockImplementationOnce(() => first.promise)
    const onReady = vi.fn()

    render(<Evaluating sid="sess-1" onReady={onReady} />)
    expect(api.get).toHaveBeenCalledTimes(1)
    // The grading poll carries the 130s timeout override + cache bypass.
    expect(api.get.mock.calls[0][1].timeout).toBe(130_000)
    expect(api.get.mock.calls[0][1].cacheFor).toBe(0)

    // Time passes while the first poll is still in flight: no blind interval.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(onReady).not.toHaveBeenCalled()

    api.get.mockResolvedValueOnce({ data: { status: 'READY', session_id: 'sess-1' } })
    await act(async () => {
      first.resolve({ data: { status: 'PENDING' } })
    })
    // After settling, the next sequential tick fires at ~1.5s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1499)
    })
    expect(api.get).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ status: 'READY' }))
  })
})
