import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Footer from './Footer'

const renderFooter = (path) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Footer />
    </MemoryRouter>,
  )

describe('Footer entry points', () => {
  it('shows the Account column with Log In and Create Account links on the landing page', () => {
    renderFooter('/')
    expect(screen.getByText('Account')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /log in/i })).toHaveAttribute(
      'href',
      '/login',
    )
    expect(
      screen.getByRole('link', { name: /create account/i }),
    ).toHaveAttribute('href', '/register')
  })

  it('keeps Log In and Create Account on other public pages', () => {
    renderFooter('/jobs')
    expect(screen.getByRole('link', { name: /log in/i })).toHaveAttribute(
      'href',
      '/login',
    )
    expect(
      screen.getByRole('link', { name: /create account/i }),
    ).toHaveAttribute('href', '/register')
  })
})
