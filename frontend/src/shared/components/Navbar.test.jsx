import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import Navbar from './Navbar'

const renderNavbar = (path = '/jobs') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Navbar />
    </MemoryRouter>
  )

const setScrollY = (y) => {
  Object.defineProperty(window, 'scrollY', { value: y, writable: true, configurable: true })
  fireEvent.scroll(window)
}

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

describe('Navbar scroll and focus accessibility', () => {
  it('hides on downward scroll past 100px, includes focus-within reveal, and reveals on focus', () => {
    setScrollY(0)
    renderNavbar('/jobs')

    const nav = screen.getByRole('navigation', { name: /main navigation/i })
    expect(nav.className).toContain('has-[:focus-visible]:translate-y-0')
    expect(nav.className).toContain('translate-y-0')
    expect(nav.className).not.toContain('-translate-y-full')

    setScrollY(150)
    expect(nav.className).toContain('-translate-y-full')

    const logoLink = screen.getByRole('link', { name: /careersync/i })
    fireEvent.focus(logoLink)
    expect(nav.className).toContain('translate-y-0')
    expect(nav.className).not.toContain('-translate-y-full')
  })

  it('does not hide on downward scroll while focus is inside the navbar', () => {
    setScrollY(0)
    renderNavbar('/jobs')

    const nav = screen.getByRole('navigation', { name: /main navigation/i })
    const logoLink = screen.getByRole('link', { name: /careersync/i })
    logoLink.focus()
    expect(nav.contains(document.activeElement)).toBe(true)

    setScrollY(180)
    expect(nav.className).toContain('translate-y-0')
    expect(nav.className).not.toContain('-translate-y-full')
  })

  it('does not hide on downward scroll while the mobile menu is open', async () => {
    setScrollY(0)
    renderNavbar('/jobs')

    const nav = screen.getByRole('navigation', { name: /main navigation/i })
    const openButton = screen.getByRole('button', { name: /open menu/i })
    await userEvent.click(openButton)
    openButton.blur()
    expect(nav.contains(document.activeElement)).toBe(false)

    setScrollY(200)
    expect(nav.className).toContain('translate-y-0')
    expect(nav.className).not.toContain('-translate-y-full')
  })
})

describe('Navbar aria-current and decorative icons', () => {
  it('sets aria-current="page" on active authenticated links for /jobs and /job/123 in desktop and mobile menus', () => {
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify({ id: 1, role: 'student', email: 's@example.com' })))
    try {
      const { unmount } = renderNavbar('/jobs')
      const jobsLinks = screen.getAllByRole('link', { name: /^jobs$/i })
      const dashboardLinks = screen.getAllByRole('link', { name: /^dashboard$/i })
      expect(jobsLinks).toHaveLength(2)
      expect(jobsLinks.every((link) => link.getAttribute('aria-current') === 'page')).toBe(true)
      expect(dashboardLinks.every((link) => !link.hasAttribute('aria-current'))).toBe(true)
      unmount()

      renderNavbar('/job/123')
      const detailJobsLinks = screen.getAllByRole('link', { name: /^jobs$/i })
      const detailProfileLinks = screen.getAllByRole('link', { name: /^profile$/i })
      expect(detailJobsLinks).toHaveLength(2)
      expect(detailJobsLinks.every((link) => link.getAttribute('aria-current') === 'page')).toBe(true)
      expect(detailProfileLinks.every((link) => !link.hasAttribute('aria-current'))).toBe(true)
    } finally {
      sessionStorage.clear()
    }
  })

  it('does not set aria-current on public in-page anchor links', () => {
    renderNavbar('/')
    const anchorLabels = [/^features$/i, /^how it works$/i, /^pricing$/i]
    for (const label of anchorLabels) {
      const links = screen.getAllByRole('link', { name: label })
      expect(links.length).toBeGreaterThan(0)
      expect(links.every((link) => !link.hasAttribute('aria-current'))).toBe(true)
    }
  })

  it('marks all decorative Lucide SVG icons as aria-hidden="true"', async () => {
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify({ id: 1, role: 'student', email: 's@example.com' })))
    try {
      const { container } = renderNavbar('/jobs')
      const svgsClosed = Array.from(container.querySelectorAll('svg'))
      expect(svgsClosed.length).toBeGreaterThan(0)
      expect(svgsClosed.every((svg) => svg.getAttribute('aria-hidden') === 'true')).toBe(true)

      await userEvent.click(screen.getByRole('button', { name: /open menu/i }))
      const svgsOpen = Array.from(container.querySelectorAll('svg'))
      expect(svgsOpen.length).toBeGreaterThan(0)
      expect(svgsOpen.every((svg) => svg.getAttribute('aria-hidden') === 'true')).toBe(true)
    } finally {
      sessionStorage.clear()
    }
  })
})

describe('Navbar pointer focus does not pin the bar open', () => {
  it('still hides on downward scroll after pointer-initiated focus', () => {
    setScrollY(0)
    renderNavbar('/jobs')
    const nav = screen.getByRole('navigation', { name: /main navigation/i })
    const logoLink = screen.getByRole('link', { name: /careersync/i })

    fireEvent.pointerDown(logoLink)
    fireEvent.focus(logoLink)
    setScrollY(180)
    expect(nav.className).toContain('-translate-y-full')

    fireEvent.focus(logoLink)
    expect(nav.className).not.toContain('-translate-y-full')
    fireEvent.blur(logoLink, { relatedTarget: document.body })
    expect(nav.className).toContain('-translate-y-full')
  })
})
