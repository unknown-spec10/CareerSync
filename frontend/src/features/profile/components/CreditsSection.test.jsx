import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import CreditsSection from './CreditsSection'

const baseProps = {
  creditInfo: null,
  creditsError: null,
  loadingCredits: false,
  onRetryCredits: vi.fn(),
  onViewHistory: vi.fn(),
}

describe('CreditsSection — a settled null is onboarding, not an error', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the no-credits guidance with no failure banner and no Retry', () => {
    // The shared loader maps a 404 (no applicant row yet) to null. That is a
    // settled read, not a failed one, so nothing here should claim an incident
    // or offer a Retry that can only repeat the same 404.
    render(<CreditsSection {...baseProps} />)

    expect(
      screen.getByText('No credits yet — upload a resume to get started')
    ).toBeInTheDocument()
    expect(
      screen.queryByText('Could not load your credit balance')
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/loading credit information/i)).not.toBeInTheDocument()
  })

  it('still shows the failure banner, reason and Retry for a real error', () => {
    render(
      <CreditsSection
        {...baseProps}
        creditsError={{ response: { status: 500, data: { detail: 'Wallet offline' } } }}
      />
    )

    expect(screen.getByText('Could not load your credit balance')).toBeInTheDocument()
    expect(screen.getByText('Wallet offline')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^retry$/i })).toBeInTheDocument()
    expect(
      screen.queryByText('No credits yet — upload a resume to get started')
    ).not.toBeInTheDocument()
  })

  it('wires the error Retry button to onRetryCredits once', () => {
    const onRetryCredits = vi.fn()
    render(
      <CreditsSection
        {...baseProps}
        creditsError={{ response: { status: 500, data: { detail: 'Wallet offline' } } }}
        onRetryCredits={onRetryCredits}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /^retry$/i }))
    expect(onRetryCredits).toHaveBeenCalledTimes(1)
  })

  it('keeps the loading line while the read is in flight', () => {
    render(<CreditsSection {...baseProps} loadingCredits />)

    expect(screen.getByText(/loading credit information/i)).toBeInTheDocument()
    expect(
      screen.queryByText('Could not load your credit balance')
    ).not.toBeInTheDocument()
  })
})
