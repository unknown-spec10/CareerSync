import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { NotFoundPage } from './App'

const enc = (value) => btoa(JSON.stringify(value))

function seedUser(user) {
  sessionStorage.setItem('_secure_user', enc(user))
}

function renderNotFound() {
  return render(
    <MemoryRouter initialEntries={['/missing-page']}>
      <NotFoundPage />
    </MemoryRouter>
  )
}

describe('NotFoundPage — role-aware recovery and support link', () => {
  beforeEach(() => {
    sessionStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('links signed-in students to /student/dashboard and renders Contact Support', () => {
    seedUser({ id: 5, role: 'student', name: 'Sam Scholar' })
    renderNotFound()

    const dashboardLink = screen.getByRole('link', { name: /^back to dashboard$/i })
    expect(dashboardLink).toHaveAttribute('href', '/student/dashboard')
    expect(screen.getByRole('link', { name: /^browse jobs$/i })).toHaveAttribute('href', '/jobs')

    const supportLink = screen.getByRole('link', { name: /^contact support$/i })
    expect(supportLink.getAttribute('href')).toMatch(/^mailto:support@careersync\.com\?/)
  })

  it('links signed-in admins to /admin/dashboard and renders Contact Support', () => {
    seedUser({ id: 9, role: 'admin', name: 'Admin User' })
    renderNotFound()

    const dashboardLink = screen.getByRole('link', { name: /^back to dashboard$/i })
    expect(dashboardLink).toHaveAttribute('href', '/admin/dashboard')

    const supportLink = screen.getByRole('link', { name: /^contact support$/i })
    expect(supportLink.getAttribute('href')).toMatch(/^mailto:support@careersync\.com\?/)
  })

  it('links signed-out visitors to / with Back to Home and renders Contact Support', () => {
    renderNotFound()

    const homeLink = screen.getByRole('link', { name: /^back to home$/i })
    expect(homeLink).toHaveAttribute('href', '/')

    const supportLink = screen.getByRole('link', { name: /^contact support$/i })
    expect(supportLink.getAttribute('href')).toMatch(/^mailto:support@careersync\.com\?/)
  })
})
