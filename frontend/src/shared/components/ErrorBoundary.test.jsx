import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import ErrorBoundary from './ErrorBoundary'
import { SUPPORT_EMAIL, MAX_MAILTO_BODY_LENGTH } from '../utils/support'

const enc = (value) => btoa(JSON.stringify(value))

function seedUser(user) {
  sessionStorage.setItem('_secure_user', enc(user))
}

function Thrower({ error }) {
  throw error
}

describe('ErrorBoundary — role-aware recovery, support escalation, and inline mode', () => {
  const originalLocation = window.location

  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...originalLocation,
        href: 'http://localhost:3000/student/dashboard',
        pathname: '/student/dashboard',
        search: '',
      },
    })
  })

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    })
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('navigates signed-in students to /student/dashboard with Back to Dashboard', () => {
    seedUser({ id: 5, role: 'student', name: 'Sam Scholar' })

    render(
      <ErrorBoundary>
        <Thrower error={new Error('Student page boom')} />
      </ErrorBoundary>
    )

    const backBtn = screen.getByRole('button', { name: /back to dashboard/i })
    act(() => backBtn.click())
    expect(window.location.href).toBe('/student/dashboard')
  })

  it('navigates signed-in admins to /admin/dashboard with Back to Dashboard', () => {
    seedUser({ id: 9, role: 'admin', name: 'Admin User' })

    render(
      <ErrorBoundary>
        <Thrower error={new Error('Admin page boom')} />
      </ErrorBoundary>
    )

    const backBtn = screen.getByRole('button', { name: /back to dashboard/i })
    act(() => backBtn.click())
    expect(window.location.href).toBe('/admin/dashboard')
  })

  it('falls back to / with Go Home when signed out or storage throws', () => {
    const first = render(
      <ErrorBoundary>
        <Thrower error={new Error('Public boom')} />
      </ErrorBoundary>
    )

    const homeBtn = screen.getByRole('button', { name: /go home/i })
    act(() => homeBtn.click())
    expect(window.location.href).toBe('/')
    first.unmount()

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage corrupt')
    })

    render(
      <ErrorBoundary>
        <Thrower error={new Error('Storage boom')} />
      </ErrorBoundary>
    )

    const fallbackBtn = screen.getByRole('button', { name: /go home/i })
    act(() => fallbackBtn.click())
    expect(window.location.href).toBe('/')
  })

  it('copies JSON diagnostics on Report Bug and provides truncated mailto: links to support', async () => {
    seedUser({ id: 5, role: 'student', name: 'Sam Scholar' })
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const longError = new Error('Huge error')
    longError.stack = `Error: Huge error\n${'at frame (file.js:1:1)\n'.repeat(200)}`

    render(
      <ErrorBoundary>
        <Thrower error={longError} />
      </ErrorBoundary>
    )

    const reportBtn = screen.getByRole('button', { name: /report bug/i })
    await act(async () => reportBtn.click())

    expect(writeText).toHaveBeenCalledTimes(1)
    const copiedPayload = JSON.parse(writeText.mock.calls[0][0])
    expect(copiedPayload.error).toContain('Huge error')
    expect(screen.getByRole('status')).toHaveTextContent(
      `Diagnostics copied to clipboard. Paste them into your email to ${SUPPORT_EMAIL}.`
    )

    const emailSupportLink = screen.getByRole('link', { name: /email support/i })
    const href = emailSupportLink.getAttribute('href')
    expect(href).toMatch(/^mailto:support@careersync\.com\?/)
    const params = new URLSearchParams(href.split('?')[1])
    expect(params.get('body').length).toBeLessThanOrEqual(MAX_MAILTO_BODY_LENGTH)
    // Mailto diagnostics omit stack traces (copied JSON still carries them).
    expect(params.get('body')).toContain('Error: Huge error')
    expect(params.get('body')).not.toContain('at frame')

    const contactSupportLink = screen.getByRole('link', {
      name: new RegExp(`contact support at ${SUPPORT_EMAIL}`, 'i'),
    })
    expect(contactSupportLink.getAttribute('href')).toMatch(/^mailto:support@careersync\.com\?/)
  })

  it('omits min-h-screen when rendered with inline prop', () => {
    const { container } = render(
      <ErrorBoundary inline>
        <Thrower error={new Error('Inline crash')} />
      </ErrorBoundary>
    )

    const wrapper = container.firstChild
    expect(wrapper.className).not.toContain('min-h-screen')
    expect(wrapper.className).toContain('min-h-full')
    expect(screen.getByText(/we kept your navigation intact/i)).toBeInTheDocument()
  })

  it('shows Show Technical Details when import.meta.env.DEV is true and error has a stack', () => {
    vi.stubEnv('DEV', true)
    const err = new Error('Dev stack boom')
    err.stack = 'Error: Dev stack boom\n    at Thrower (ErrorBoundary.test.jsx:13:9)'

    render(
      <ErrorBoundary>
        <Thrower error={err} />
      </ErrorBoundary>
    )

    expect(screen.getByText('Show Technical Details')).toBeInTheDocument()
    expect(screen.getByText(/at Thrower \(ErrorBoundary\.test\.jsx:13:9\)/)).toBeInTheDocument()
  })

  it('hides Show Technical Details when import.meta.env.DEV is false', () => {
    vi.stubEnv('DEV', false)
    const err = new Error('Prod stack boom')
    err.stack = 'Error: Prod stack boom\n    at Thrower (ErrorBoundary.test.jsx:13:9)'

    render(
      <ErrorBoundary>
        <Thrower error={err} />
      </ErrorBoundary>
    )

    expect(screen.queryByText('Show Technical Details')).not.toBeInTheDocument()
  })

  it('hides Show Technical Details when error.stack is missing even in DEV mode', () => {
    vi.stubEnv('DEV', true)
    const err = new Error('No stack boom')
    err.stack = ''

    render(
      <ErrorBoundary>
        <Thrower error={err} />
      </ErrorBoundary>
    )

    expect(screen.queryByText('Show Technical Details')).not.toBeInTheDocument()
  })
})
