import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import Hero from './Hero'
import secureStorage from '../utils/secureStorage'
import { expectSequentialHeadings } from '../../test/headingOrder'

const renderHero = () =>
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<Hero />} />
        <Route path="/jobs" element={<div>JOBS_PAGE</div>} />
        <Route path="/login" element={<div>LOGIN_PAGE</div>} />
        <Route path="/register" element={<div>REGISTER_PAGE</div>} />
        <Route path="/dashboard" element={<div>DASHBOARD_PAGE</div>} />
        <Route path="/dashboard/upgrade" element={<div>UPGRADE_PAGE</div>} />
      </Routes>
    </MemoryRouter>
  )

describe('Hero', () => {
  beforeEach(() => {
    sessionStorage.clear()
  })

  afterEach(() => {
    sessionStorage.clear()
  })

  it('renders the landing copy and both hero actions', () => {
    render(
      <MemoryRouter>
        <Hero />
      </MemoryRouter>
    )

    expect(
      screen.getByRole('heading', { level: 1, name: /your professional journey/i })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /get started free/i })).toBeInTheDocument()
    const browseJobs = screen.getByRole('link', { name: /browse jobs/i })
    expect(browseJobs).toBeInTheDocument()
    expect(browseJobs).toHaveAttribute('href', '/jobs')
    expect(screen.queryByRole('button', { name: /view demo/i })).not.toBeInTheDocument()
  })

  it('uses the CSS reveal class instead of a JS animation runtime', () => {
    // F8b: the entrance fade/slide is `.app-reveal` in src/app/index.css. The
    // class has to be on the wrappers or the "revealed" content is the only
    // thing that survives a removal of framer-motion unnoticed.
    const { container } = render(
      <MemoryRouter>
        <Hero />
      </MemoryRouter>
    )

    expect(container.querySelectorAll('.app-reveal').length).toBeGreaterThan(1)
    expect(container.querySelector('[style*="transform"]')).toBeNull()
  })

  it('navigates Browse Jobs directly to /jobs without registration', async () => {
    const user = userEvent.setup()
    renderHero()

    await user.click(screen.getByRole('link', { name: /browse jobs/i }))

    expect(screen.getByText('JOBS_PAGE')).toBeInTheDocument()
  })

  it('takes Get Started Free to registration for a signed-out visitor and dashboard when signed in', async () => {
    const user = userEvent.setup()
    const { unmount } = renderHero()

    await user.click(screen.getByRole('button', { name: 'Get Started Free' }))
    expect(screen.getByText('REGISTER_PAGE')).toBeInTheDocument()
    unmount()

    secureStorage.setItem('token', 'tok-123')
    secureStorage.setItem('user', { id: 1, role: 'student' })
    renderHero()

    await user.click(screen.getByRole('button', { name: 'Get Started Free' }))
    expect(screen.getByText('DASHBOARD_PAGE')).toBeInTheDocument()
  })

  it('renders working action buttons in pricing cards and the bottom banner', async () => {
    const user = userEvent.setup()

    for (const buttonName of ['Create Free Account', 'Try Pro Demo', 'Create Account']) {
      const { unmount } = renderHero()
      await user.click(screen.getByRole('button', { name: buttonName }))
      expect(screen.getByText('REGISTER_PAGE')).toBeInTheDocument()
      unmount()
    }

    secureStorage.setItem('token', 'tok-123')
    secureStorage.setItem('user', { id: 1, role: 'student' })
    for (const buttonName of ['Create Free Account', 'Try Pro Demo', 'Create Account']) {
      const { unmount } = renderHero()
      await user.click(screen.getByRole('button', { name: buttonName }))
      expect(screen.getByText('DASHBOARD_PAGE')).toBeInTheDocument()
      unmount()
    }

    sessionStorage.clear()
    renderHero()
    const loginLink = screen.getByRole('link', { name: /^log in$/i })
    expect(loginLink).toHaveAttribute('href', '/login')
    await user.click(loginLink)
    expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument()
  })

  it('describes the implemented ATS Resume Scorecard instead of unbuilt portfolio optimization', () => {
    render(
      <MemoryRouter>
        <Hero />
      </MemoryRouter>
    )

    expect(
      screen.getByRole('heading', { level: 3, name: /ats resume scorecard/i })
    ).toBeInTheDocument()
    expect(screen.getByText(/0–100 score/i)).toBeInTheDocument()
    expect(screen.queryByText(/portfolio optimization/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/recruiters/i)).not.toBeInTheDocument()
  })

  it('quotes the flat live-interview price, not the retired written-flow range', () => {
    render(
      <MemoryRouter>
        <Hero />
      </MemoryRouter>
    )

    // The live engine charges CREDIT_CONFIG["LIVE_INTERVIEW_COST"] = 10 once
    // at session create; the retired per-question pricing is gone.
    expect(
      screen.getByText('10 credits — a live mock interview')
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/5–15 credits by question count/)
    ).not.toBeInTheDocument()
  })

  it('maintains sequential heading levels across hero preview cards and landing sections', () => {
    const { container } = render(
      <MemoryRouter>
        <Hero />
      </MemoryRouter>
    )

    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text === 'Senior Product Designer')).toBe(true)
    expect(outline.some((h) => h.level === 2 && h.text === 'AI Research Engineer')).toBe(true)
  })
})
