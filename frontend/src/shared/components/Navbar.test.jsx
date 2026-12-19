import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import Navbar from './Navbar'

const renderNavbar = (path = '/jobs') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Navbar />
    </MemoryRouter>
  )

describe('Navbar entry points', () => {
  it('shows Log In and Sign Up on the landing page in both desktop and mobile menus', async () => {
    renderNavbar('/')
    const logIn = screen.getAllByRole('link', { name: /^log in$/i })
    const signUp = screen.getAllByRole('link', { name: /^sign up$/i })
    expect(logIn).toHaveLength(2)
    expect(signUp).toHaveLength(2)
    expect(logIn.every((link) => link.getAttribute('href') === '/login')).toBe(true)
    expect(signUp.every((link) => link.getAttribute('href') === '/register')).toBe(true)
    expect(screen.getAllByRole('button', { name: /toggle theme/i }).length).toBeGreaterThan(0)

    const panel = document.getElementById('mobile-navigation')
    await userEvent.click(screen.getByRole('button', { name: /open menu/i }))
    expect(panel).not.toHaveAttribute('inert')
    expect(panel.querySelector('a[href="/login"]')).toHaveTextContent(/^log in$/i)
    expect(panel.querySelector('a[href="/register"]')).toHaveTextContent(/^sign up$/i)
  })

  it('keeps both links on other public pages', () => {
    renderNavbar()
    const logIn = screen.getAllByRole('link', { name: /^log in$/i })
    const signUp = screen.getAllByRole('link', { name: /^sign up$/i })
    expect(logIn.length).toBeGreaterThan(0)
    expect(signUp.length).toBeGreaterThan(0)
    expect(logIn.every((link) => link.getAttribute('href') === '/login')).toBe(true)
    expect(signUp.every((link) => link.getAttribute('href') === '/register')).toBe(true)
  })
})

describe('Navbar mobile menu', () => {
  it('collapses with CSS and keeps the closed panel out of the tab order', async () => {
    // F8b: the panel used to be mounted by AnimatePresence. It now stays in the
    // DOM and animates its grid row in CSS, so the closed state must be inert —
    // a height-0 panel would otherwise keep six links focusable.
    renderNavbar()

    const panel = document.getElementById('mobile-navigation')
    expect(panel).not.toBeNull()
    expect(panel).toHaveAttribute('inert')
    expect(panel.className).not.toContain('is-open')

    await userEvent.click(screen.getByRole('button', { name: /open menu/i }))
    expect(panel).not.toHaveAttribute('inert')
    expect(panel.className).toContain('is-open')

    await userEvent.click(screen.getByRole('button', { name: /close menu/i }))
    expect(panel).toHaveAttribute('inert')
    expect(panel.className).not.toContain('is-open')
  })
})

describe('Navbar role-based links', () => {
  it('shows working Jobs and Account links and Employer badge for signed-in employers', () => {
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify({ id: 2, role: 'employer', email: 'e@example.com' })))
    try {
      renderNavbar('/jobs')
      const jobsLinks = screen.getAllByRole('link', { name: /^jobs$/i })
      const accountLinks = screen.getAllByRole('link', { name: /^account$/i })
      expect(jobsLinks.length).toBeGreaterThan(0)
      expect(accountLinks.length).toBeGreaterThan(0)
      expect(jobsLinks.every((l) => l.getAttribute('href') === '/jobs')).toBe(true)
      expect(accountLinks.every((l) => l.getAttribute('href') === '/no-portal')).toBe(true)
      expect(screen.getByText('Employer')).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: /logout/i }).length).toBeGreaterThan(0)
    } finally {
      sessionStorage.clear()
    }
  })

  it('shows Admin Dashboard and Jobs links for signed-in admins', () => {
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify({ id: 9, role: 'admin', email: 'a@example.com' })))
    try {
      renderNavbar('/')
      const adminLinks = screen.getAllByRole('link', { name: /^admin dashboard$/i })
      const jobsLinks = screen.getAllByRole('link', { name: /^jobs$/i })
      expect(adminLinks.length).toBeGreaterThan(0)
      expect(jobsLinks.length).toBeGreaterThan(0)
      expect(adminLinks.every((l) => l.getAttribute('href') === '/admin/dashboard')).toBe(true)
      expect(jobsLinks.every((l) => l.getAttribute('href') === '/jobs')).toBe(true)
    } finally {
      sessionStorage.clear()
    }
  })
})
