import { describe, it, expect, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expectSequentialHeadings } from '../../../test/headingOrder'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn().mockResolvedValue({ data: {} }) },
}))

import Lobby from './Lobby'

function makeLobbyIv(overrides = {}) {
  const ranked = [
    {
      id: 'problem-1',
      mode: 'coding',
      title: 'Rate Limiter',
      difficulty: 'medium',
      duration_sec: 2700,
      why: 'Matches your target stack.',
      match_strength: 'role',
    },
  ]

  return {
    ranked,
    problems: ranked,
    history: [],
    role: { title: 'Backend Engineer', source: 'resume', skills: ['Python'] },
    roles: [{ name: 'Backend Engineer' }],
    recommendedMode: 'coding',
    needsProfile: false,
    executionEnabled: true,
    problemsError: '',
    historyError: '',
    refreshActive: vi.fn().mockResolvedValue({ status: 'none' }),
    loadProblems: vi.fn().mockResolvedValue({ ranked, recommended_mode: 'coding' }),
    refreshHistory: vi.fn().mockResolvedValue(undefined),
    join: vi.fn().mockResolvedValue({ session_id: 'new-session' }),
    testVoice: vi.fn(),
    ...overrides,
  }
}

describe('Lobby landmarks and heading hierarchy', () => {
  it('exposes the Interview setup landmark via h2#setup-heading and maintains sequential headings', async () => {
    let container
    await act(async () => {
      ;({ container } = render(
        <MemoryRouter>
          <Lobby iv={makeLobbyIv()} onStart={vi.fn()} />
        </MemoryRouter>
      ))
      await Promise.resolve()
    })

    const setupRegion = screen.getByRole('region', { name: 'Interview setup' })
    expect(setupRegion).toBeInTheDocument()

    const setupHeading = screen.getByRole('heading', { level: 2, name: 'Interview setup' })
    expect(setupHeading).toHaveAttribute('id', 'setup-heading')
    expect(setupHeading).toHaveClass('sr-only')
    expect(setupRegion).toContainElement(setupHeading)

    expect(screen.getByRole('region', { name: 'Recent interviews' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'What to expect' })).toBeInTheDocument()

    expectSequentialHeadings(container)
  })
})
