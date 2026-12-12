import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import Hero from './Hero'

const renderHero = () =>
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<Hero />} />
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
    expect(screen.getByRole('button', { name: /view demo/i })).toBeInTheDocument()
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

  it('exposes no entry controls besides the hero CTAs', () => {
    renderHero()
    expect(screen.queryByRole('button', { name: /create free account/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /try pro/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /create account/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: /email/i })).not.toBeInTheDocument()
  })

  it('takes Get Started Free to registration for a signed-out visitor', async () => {
    const user = userEvent.setup()
    renderHero()

    await user.click(screen.getByRole('button', { name: 'Get Started Free' }))

    expect(screen.getByText('REGISTER_PAGE')).toBeInTheDocument()
  })

  it('quotes the interview credit range, not a flat 10-credit price', () => {
    render(
      <MemoryRouter>
        <Hero />
      </MemoryRouter>
    )

    // CREDIT_CONFIG["FULL_MOCK_INTERVIEW_COST"] = 10 is only the default for a
    // 10-question round; the charge is the requested question count (5/10/15).
    expect(
      screen.getByText('5–15 credits by question count (default 10)')
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/10 credits — a full mock interview/)
    ).not.toBeInTheDocument()
  })
})
