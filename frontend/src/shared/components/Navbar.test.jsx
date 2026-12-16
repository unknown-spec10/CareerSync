import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import Navbar from './Navbar'

const renderNavbar = (path = '/jobs') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Navbar />
    </MemoryRouter>,
  )

describe('Navbar entry points', () => {
  it('shows Log In and Sign Up on the landing page in both desktop and mobile menus', async () => {
    renderNavbar('/')
    const logIn = screen.getAllByRole('link', { name: /^log in$/i })
    const signUp = screen.getAllByRole('link', { name: /^sign up$/i })
    expect(logIn).toHaveLength(2)
    expect(signUp).toHaveLength(2)
    expect(logIn.every((link) => link.getAttribute('href') === '/login')).toBe(
      true,
    )
    expect(
      signUp.every((link) => link.getAttribute('href') === '/register'),
    ).toBe(true)
    expect(
      screen.getAllByRole('button', { name: /toggle theme/i }).length,
    ).toBeGreaterThan(0)

    const panel = document.getElementById('mobile-navigation')
    await userEvent.click(screen.getByRole('button', { name: /open menu/i }))
    expect(panel).not.toHaveAttribute('inert')
    expect(panel.querySelector('a[href="/login"]')).toHaveTextContent(
      /^log in$/i,
    )
    expect(panel.querySelector('a[href="/register"]')).toHaveTextContent(
      /^sign up$/i,
    )
  })

  it('keeps both links on other public pages', () => {
    renderNavbar()
    const logIn = screen.getAllByRole('link', { name: /^log in$/i })
    const signUp = screen.getAllByRole('link', { name: /^sign up$/i })
    expect(logIn.length).toBeGreaterThan(0)
    expect(signUp.length).toBeGreaterThan(0)
    expect(logIn.every((link) => link.getAttribute('href') === '/login')).toBe(
      true,
    )
    expect(
      signUp.every((link) => link.getAttribute('href') === '/register'),
    ).toBe(true)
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
