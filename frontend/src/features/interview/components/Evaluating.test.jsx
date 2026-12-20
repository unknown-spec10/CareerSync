import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'
import { expectSequentialHeadings } from '../../../test/headingOrder'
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

  it('includes Back to Interview Prep link during active PENDING polling', async () => {
    const pending = deferred()
    api.get.mockImplementationOnce(() => pending.promise)

    render(
      <MemoryRouter>
        <Evaluating sid="sess-pending" onReady={vi.fn()} />
      </MemoryRouter>
    )

    const backLink = screen.getByRole('link', { name: /Back to Interview Prep/i })
    expect(backLink).toHaveAttribute('href', '/dashboard/interview')
  })

  it('stops polling immediately on NOT_ENDED and shows Resume interview and Back to Interview Prep without Retry Evaluation', async () => {
    api.get.mockResolvedValueOnce({
      data: { status: 'NOT_ENDED', session_status: 'active', session_id: 'sess-active' },
    })
    const onReady = vi.fn()

    render(
      <MemoryRouter>
        <Evaluating sid="sess-active" onReady={onReady} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByText(/Interview still in progress/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Resume interview/i })).toHaveAttribute(
      'href',
      '/dashboard/interview/sess-active'
    )
    expect(screen.getByRole('link', { name: /Back to Interview Prep/i })).toHaveAttribute(
      'href',
      '/dashboard/interview'
    )
    expect(screen.queryByRole('button', { name: /Retry Evaluation/i })).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(onReady).not.toHaveBeenCalled()
  })

  it('stops polling immediately on ABANDONED, omits Retry Evaluation, and shows Back to Interview Prep', async () => {
    api.get.mockResolvedValueOnce({
      data: { status: 'ABANDONED', session_id: 'sess-abandoned' },
    })

    render(
      <MemoryRouter>
        <Evaluating sid="sess-abandoned" onReady={vi.fn()} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByText(/Interview abandoned/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry Evaluation/i })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Back to Interview Prep/i })).toHaveAttribute(
      'href',
      '/dashboard/interview'
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('shows Retry Evaluation and Back to Interview Prep on ERROR', async () => {
    api.get.mockResolvedValueOnce({
      data: { status: 'ERROR', session_id: 'sess-err', message: 'Grading provider failed.' },
    })

    render(
      <MemoryRouter>
        <Evaluating sid="sess-err" onReady={vi.fn()} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByRole('heading', { level: 1, name: /Evaluation failed/i })).toBeInTheDocument()
    expect(
      screen.getByText(
        'Grading provider failed. You can retry - your interview session data is preserved.'
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Retry Evaluation/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Back to Interview Prep/i })).toHaveAttribute(
      'href',
      '/dashboard/interview'
    )
  })

  it('surfaces a failed poll inline while continuing to retry', async () => {
    api.get
      .mockRejectedValueOnce({ response: { status: 500, data: { detail: 'Debrief poll failed' } } })
      .mockResolvedValueOnce({ data: { status: 'READY', session_id: 'sess-err' } })
    const onReady = vi.fn()

    render(
      <MemoryRouter>
        <Evaluating sid="sess-err" onReady={onReady} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Debrief poll failed')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ status: 'READY' }))
  })

  it('stops polling after 180 seconds of PENDING responses and allows Check again recovery', async () => {
    api.get.mockResolvedValue({ data: { status: 'PENDING', session_id: 'sess-slow' } })
    const onReady = vi.fn()

    render(
      <MemoryRouter>
        <Evaluating sid="sess-slow" onReady={onReady} />
      </MemoryRouter>
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000)
    })

    expect(screen.getByText(/Evaluation is taking longer than expected/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Back to Interview Prep/i })).toHaveAttribute(
      'href',
      '/dashboard/interview'
    )
    const callsAtTimeout = api.get.mock.calls.length

    // Polling stays stopped after timeout.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(api.get).toHaveBeenCalledTimes(callsAtTimeout)

    // Clicking Check again resumes polling and resolves READY.
    api.get.mockResolvedValueOnce({ data: { status: 'READY', session_id: 'sess-slow' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Check again/i }))
      await Promise.resolve()
    })
    expect(api.get).toHaveBeenCalledTimes(callsAtTimeout + 1)
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ status: 'READY' }))
  })

  it('stops polling immediately on HTTP 404 and renders recovery view without Retry Evaluation', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 404, data: { detail: 'Interview session not found.' } },
    })
    const onReady = vi.fn()

    render(
      <MemoryRouter>
        <Evaluating sid="sess-missing" onReady={onReady} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/Interview session not found/i)
    expect(screen.getByRole('link', { name: /Back to Interview Prep/i })).toHaveAttribute(
      'href',
      '/dashboard/interview'
    )
    expect(screen.queryByRole('button', { name: /Retry Evaluation/i })).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(onReady).not.toHaveBeenCalled()
  })

  it('stops polling immediately on HTTP 403 and explains that the session belongs to another account', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 403, data: { detail: 'Not your session.' } },
    })
    const onReady = vi.fn()

    render(
      <MemoryRouter>
        <Evaluating sid="sess-other" onReady={onReady} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/don’t have access to this debrief/i)
    expect(alert).toHaveTextContent(/another account/i)
    expect(screen.getByRole('link', { name: /Back to Interview Prep/i })).toHaveAttribute(
      'href',
      '/dashboard/interview'
    )
    expect(screen.queryByRole('button', { name: /Retry Evaluation/i })).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(onReady).not.toHaveBeenCalled()
  })

  it.each([400, 422])(
    'stops polling immediately on terminal HTTP %i without Retry Evaluation',
    async (status) => {
      api.get.mockRejectedValueOnce({
        response: { status, data: { detail: `Client error ${status}` } },
      })

      render(
        <MemoryRouter>
          <Evaluating sid={`sess-${status}`} onReady={vi.fn()} />
        </MemoryRouter>
      )

      await act(async () => {
        await Promise.resolve()
      })

      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /Back to Interview Prep/i })).toHaveAttribute(
        'href',
        '/dashboard/interview'
      )
      expect(screen.queryByRole('button', { name: /Retry Evaluation/i })).not.toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      expect(api.get).toHaveBeenCalledTimes(1)
    }
  )

  it('leaves a 401 to the global API interceptor, shows an expiry notice, and stops polling', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 401, data: { detail: 'Token expired' } },
    })

    render(
      <MemoryRouter>
        <Evaluating sid="sess-expired" onReady={vi.fn()} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByRole('alert')).toHaveTextContent(/session has expired/i)
    expect(screen.queryByText(/Unable to load this debrief/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry Evaluation/i })).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('keeps retrying every 2500ms on transient 503 and network errors', async () => {
    api.get
      .mockRejectedValueOnce({ response: { status: 503, data: { detail: 'Service unavailable' } } })
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValueOnce({ data: { status: 'READY', session_id: 'sess-transient' } })
    const onReady = vi.fn()

    render(
      <MemoryRouter>
        <Evaluating sid="sess-transient" onReady={onReady} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Service unavailable')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('alert')).toHaveTextContent(/Connection problem/i)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(api.get).toHaveBeenCalledTimes(3)
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ status: 'READY' }))
  })

  it('announces phase transitions via persistent LiveRegion, sets semantic roles, keeps Retry Evaluation focusable, and focuses phase heading on view swaps', async () => {
    api.get.mockResolvedValueOnce({
      data: { status: 'NOT_ENDED', session_status: 'active', session_id: 'sess-focus' },
    })

    const { unmount } = render(
      <MemoryRouter>
        <Evaluating sid="sess-focus" onReady={vi.fn()} />
      </MemoryRouter>
    )

    // Initial mount does not hijack focus.
    const initialHeading = screen.getByRole('heading', { level: 1 })
    expect(initialHeading).not.toHaveFocus()

    await act(async () => {
      await Promise.resolve()
    })

    const notEndedHeading = screen.getByRole('heading', { level: 1, name: /Interview still in progress/i })
    expect(notEndedHeading).toHaveAttribute('tabindex', '-1')
    expect(notEndedHeading).toHaveFocus()
    // Single persistent live region (no duplicate role=status wrapper around the view).
    expect(notEndedHeading.closest('[role="status"]')).toBeNull()
    const liveRegions = screen.getAllByRole('status')
    expect(liveRegions).toHaveLength(1)
    expect(
      liveRegions.some((el) => el.getAttribute('aria-live') === 'polite' && el.textContent.includes('session is still active'))
    ).toBe(true)
    unmount()

    // Error -> Retry Evaluation stays focusable with aria-disabled/aria-busy -> pending focuses heading
    const retryDeferred = deferred()
    api.get
      .mockResolvedValueOnce({
        data: { status: 'ERROR', session_id: 'sess-retry', message: 'Temporary error.' },
      })
      .mockImplementationOnce(() => deferred().promise)
    api.post.mockImplementationOnce(() => retryDeferred.promise)

    render(
      <MemoryRouter>
        <Evaluating sid="sess-retry" onReady={vi.fn()} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    const errorHeading = screen.getByRole('heading', { level: 1, name: /Evaluation failed/i })
    expect(errorHeading).toHaveFocus()

    const retryBtn = screen.getByRole('button', { name: /Retry Evaluation/i })
    retryBtn.focus()
    fireEvent.click(retryBtn)

    expect(retryBtn).not.toBeDisabled()
    expect(retryBtn).toHaveAttribute('aria-disabled', 'true')
    expect(retryBtn).toHaveAttribute('aria-busy', 'true')
    expect(retryBtn).toHaveFocus()

    // Duplicate click while retrying is ignored.
    fireEvent.click(retryBtn)
    expect(api.post).toHaveBeenCalledTimes(1)

    await act(async () => {
      retryDeferred.resolve({ data: { ok: true } })
      await Promise.resolve()
    })

    const pendingHeading = screen.getByRole('heading', { level: 1, name: /Evaluating interview/i })
    expect(pendingHeading).toHaveFocus()
  })
})

describe('Evaluating heading hierarchy (WCAG 2.2 SC 1.3.1)', () => {
  it('renders an sr-only h1 in the pending state', () => {
    const pending = deferred()
    api.get.mockImplementationOnce(() => pending.promise)

    const { container } = render(
      <MemoryRouter>
        <Evaluating sid="sess-pending-h1" onReady={vi.fn()} />
      </MemoryRouter>
    )

    const outline = expectSequentialHeadings(container)
    expect(outline).toHaveLength(1)
    expect(outline[0].tag).toBe('h1')
    expect(outline[0].element).toHaveClass('sr-only')
  })

  it.each([
    [
      'not_ended (active)',
      () =>
        api.get.mockResolvedValueOnce({
          data: { status: 'NOT_ENDED', session_status: 'active', session_id: 'sess-1' },
        }),
      'Interview still in progress',
    ],
    [
      'not_ended (created)',
      () =>
        api.get.mockResolvedValueOnce({
          data: { status: 'NOT_ENDED', session_status: 'created', session_id: 'sess-1' },
        }),
      'Interview not started yet',
    ],
    [
      'abandoned',
      () =>
        api.get.mockResolvedValueOnce({
          data: { status: 'ABANDONED', session_id: 'sess-1' },
        }),
      'Interview abandoned',
    ],
    [
      'unavailable (404)',
      () =>
        api.get.mockRejectedValueOnce({
          response: { status: 404, data: { detail: 'Not found' } },
        }),
      'Interview session not found',
    ],
    [
      'error',
      () =>
        api.get.mockResolvedValueOnce({
          data: { status: 'ERROR', session_id: 'sess-1', message: 'Provider error.' },
        }),
      'Evaluation failed',
    ],
  ])('renders a single h1 with card variant styling in %s state', async (_label, setupMock, expectedTitle) => {
    setupMock()
    const { container } = render(
      <MemoryRouter>
        <Evaluating sid="sess-1" onReady={vi.fn()} />
      </MemoryRouter>
    )

    await act(async () => {
      await Promise.resolve()
    })

    const outline = expectSequentialHeadings(container)
    expect(outline).toHaveLength(1)
    expect(outline[0].tag).toBe('h1')
    expect(outline[0].text).toBe(expectedTitle)
    expect(outline[0].element).toHaveClass('font-display', 'text-title', 'text-ink')
  })

  it('renders a single h1 with card variant styling in timeout state', async () => {
    api.get.mockResolvedValue({ data: { status: 'PENDING', session_id: 'sess-timeout-h1' } })

    const { container } = render(
      <MemoryRouter>
        <Evaluating sid="sess-timeout-h1" onReady={vi.fn()} />
      </MemoryRouter>
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000)
    })

    const outline = expectSequentialHeadings(container)
    expect(outline).toHaveLength(1)
    expect(outline[0].tag).toBe('h1')
    expect(outline[0].text).toBe('Evaluation is taking longer than expected')
    expect(outline[0].element).toHaveClass('font-display', 'text-title', 'text-ink')
  })
})

describe('Evaluating mode-aware copy', () => {
  it.each([
    [
      'discussion',
      'Evaluating your system design discussion, architecture notes, and whiteboard...',
    ],
    [
      'behavioral',
      'Evaluating your behavioral interview responses and STAR story notes...',
    ],
    [
      'coding',
      'Evaluating session, code diffs, and AI collaboration...',
    ],
    [
      undefined,
      'Evaluating your interview session...',
    ],
    [
      'unrecognized',
      'Evaluating your interview session...',
    ],
  ])('renders mode-specific pending copy for mode=%s', (mode, expectedCopy) => {
    const pending = deferred()
    api.get.mockImplementationOnce(() => pending.promise)

    render(
      <MemoryRouter>
        <Evaluating sid="sess-mode" mode={mode} onReady={vi.fn()} />
      </MemoryRouter>
    )

    expect(screen.getByText(expectedCopy)).toBeInTheDocument()
  })

  it('starts with neutral pending copy on direct reload and switches to mode copy when GET /debrief returns mode', async () => {
    const first = deferred()
    api.get.mockImplementationOnce(() => first.promise)

    render(
      <MemoryRouter>
        <Evaluating sid="sess-reload" onReady={vi.fn()} />
      </MemoryRouter>
    )

    expect(screen.getByText('Evaluating your interview session...')).toBeInTheDocument()

    await act(async () => {
      first.resolve({ data: { status: 'PENDING', mode: 'discussion' } })
      await Promise.resolve()
    })

    expect(
      screen.getByText(
        'Evaluating your system design discussion, architecture notes, and whiteboard...'
      )
    ).toBeInTheDocument()
  })

  it.each([
    [
      'discussion',
      'We paused automatic checking after 3 minutes. Your transcript, notes, and whiteboard are safe - check again now or come back from Interview Prep in a moment.',
    ],
    [
      'behavioral',
      'We paused automatic checking after 3 minutes. Your transcript and story notes are safe - check again now or come back from Interview Prep in a moment.',
    ],
    [
      'coding',
      'We paused automatic checking after 3 minutes. Your transcript and code are safe - check again now or come back from Interview Prep in a moment.',
    ],
    [
      undefined,
      'We paused automatic checking after 3 minutes. Your interview session data is safe - check again now or come back from Interview Prep in a moment.',
    ],
  ])('renders mode-specific timeout copy for mode=%s', async (mode, expectedTimeoutText) => {
    api.get.mockResolvedValue({
      data: { status: 'PENDING', session_id: 'sess-timeout', ...(mode ? { mode } : {}) },
    })

    render(
      <MemoryRouter>
        <Evaluating sid="sess-timeout" mode={mode} onReady={vi.fn()} />
      </MemoryRouter>
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000)
    })

    expect(screen.getByText(expectedTimeoutText)).toBeInTheDocument()
  })

  it.each([
    [
      'discussion',
      'Provider failed. You can retry - your transcript, notes, and whiteboard are preserved.',
    ],
    [
      'behavioral',
      'Provider failed. You can retry - your transcript and story notes are preserved.',
    ],
    [
      'coding',
      'Provider failed. You can retry - your transcript and code are preserved.',
    ],
    [
      undefined,
      'Provider failed. You can retry - your interview session data is preserved.',
    ],
  ])(
    'renders mode-specific error copy and live-region announcement for mode=%s',
    async (mode, expectedErrorText) => {
      api.get.mockResolvedValueOnce({
        data: {
          status: 'ERROR',
          session_id: 'sess-err-mode',
          message: 'Provider failed.',
          ...(mode ? { mode } : {}),
        },
      })

      render(
        <MemoryRouter>
          <Evaluating sid="sess-err-mode" onReady={vi.fn()} />
        </MemoryRouter>
      )

      await act(async () => {
        await Promise.resolve()
      })

      expect(screen.getByText(expectedErrorText)).toBeInTheDocument()
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent(`Evaluation failed. ${expectedErrorText}`)
    }
  )
})

