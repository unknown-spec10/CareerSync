import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import UpgradePage from './UpgradePage'
import { expectSequentialHeadings } from '../../../test/headingOrder'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'

function renderUpgrade(initialEntries = ['/dashboard/upgrade']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <UpgradePage />
    </MemoryRouter>
  )
}

const DEMO_FREE_BALANCE = {
  is_premium: false,
  current_credits: 60,
  weekly_limit: 60,
  checkout_enabled: false,
  portal_enabled: false,
  demo_switching_enabled: true,
  credit_packs: [],
}

describe('UpgradePage — honest plan surface', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    api.get.mockResolvedValue({ data: DEMO_FREE_BALANCE })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('states that switching plans is a demo action with no payment when demo_switching_enabled is true', async () => {
    renderUpgrade()

    await screen.findByText(/60 weekly practice credits/i)
    expect(
      screen.getByText(/switching plans is instant and takes no payment/i)
    ).toBeInTheDocument()
    expect(screen.getByText(/no card details are collected/i)).toBeInTheDocument()
  })

  it('shows a billing-unavailable state with no demo button when neither Stripe nor demo switching is enabled', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        is_premium: false,
        current_credits: 60,
        weekly_limit: 60,
        checkout_enabled: false,
        portal_enabled: false,
        demo_switching_enabled: false,
        credit_packs: [],
      },
    })
    renderUpgrade()

    await screen.findByText(/self-service billing and plan upgrades are not configured/i)
    expect(screen.queryByText(/switching plans is instant/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /activate pro \(demo\)/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /billing currently unavailable/i })).toBeDisabled()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('renders live Stripe Checkout buttons for Practice Pro and credit packs when checkout_enabled is true', async () => {
    const user = userEvent.setup()
    const assignMock = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignMock },
    })

    api.get.mockResolvedValueOnce({
      data: {
        is_premium: false,
        current_credits: 60,
        weekly_limit: 60,
        checkout_enabled: true,
        portal_enabled: false,
        demo_switching_enabled: false,
        credit_packs: [
          { id: 'pack_50', label: '50 Credit Pack', credits: 50, price_display: '$5' },
          { id: 'pack_150', label: '150 Credit Pack', credits: 150, price_display: '$12' },
        ],
      },
    })
    api.post
      .mockResolvedValueOnce({
        data: { url: 'https://checkout.stripe.com/c/pay/cs_pro', session_id: 'cs_pro' },
      })
      .mockResolvedValueOnce({
        data: { url: 'https://checkout.stripe.com/c/pay/cs_pack', session_id: 'cs_pack' },
      })

    renderUpgrade()

    const proBtn = await screen.findByRole('button', { name: /upgrade to practice pro/i })
    expect(screen.queryByText(/demo build/i)).not.toBeInTheDocument()
    expect(screen.getByText('50 Credit Pack')).toBeInTheDocument()
    expect(screen.getByText('$5')).toBeInTheDocument()

    await user.click(proBtn)
    expect(api.post).toHaveBeenCalledWith('/api/billing/checkout-session', {
      mode: 'subscription',
    })
    expect(assignMock).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/cs_pro')

    await user.click(screen.getByRole('button', { name: /buy 50 credits/i }))
    expect(api.post).toHaveBeenCalledWith('/api/billing/checkout-session', {
      mode: 'payment',
      pack_id: 'pack_50',
    })
    expect(assignMock).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/cs_pack')
  })

  it('renders a Manage billing portal button for Pro subscribers when portal_enabled is true', async () => {
    const user = userEvent.setup()
    const assignMock = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignMock },
    })

    api.get.mockResolvedValueOnce({
      data: {
        is_premium: true,
        current_credits: 300,
        weekly_limit: 300,
        checkout_enabled: true,
        portal_enabled: true,
        demo_switching_enabled: false,
        credit_packs: [],
      },
    })
    api.post.mockResolvedValueOnce({
      data: { url: 'https://billing.stripe.com/p/session/bps_1', session_id: 'bps_1' },
    })

    renderUpgrade()

    const portalBtn = await screen.findByRole('button', { name: /^manage billing$/i })
    await user.click(portalBtn)

    expect(api.post).toHaveBeenCalledWith('/api/billing/portal-session')
    expect(assignMock).toHaveBeenCalledWith('https://billing.stripe.com/p/session/bps_1')
  })

  it('does not advertise an enterprise tier or a sales path that does not exist', async () => {
    renderUpgrade()

    await screen.findByText(/60 weekly practice credits/i)
    expect(screen.queryByRole('button', { name: /contact sales/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/enterprise/i)).not.toBeInTheDocument()
  })

  it('does not list features the backend does not implement', async () => {
    renderUpgrade()

    await screen.findByText(/60 weekly practice credits/i)
    expect(screen.queryByText(/coding question/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/micro-session/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/priority llm/i)).not.toBeInTheDocument()
  })

  it('wires demo Pro activation to the live endpoint and reports the returned allowance', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { is_premium: true, current_credits: 250, weekly_limit: 250 },
    })
    renderUpgrade()

    await user.click(await screen.findByRole('button', { name: /activate pro \(demo\)/i }))

    expect(api.post).toHaveBeenCalledWith('/api/credits/upgrade')
    expect(
      await screen.findByText(/pro plan activated \(demo\)\. weekly credits refilled to 250/i)
    ).toBeInTheDocument()
    expect(screen.queryByText(/weekly credits refilled to 300/i)).not.toBeInTheDocument()
  })

  it('invalidates the shared credits cache so the layout wallet picks up the new plan', async () => {
    const user = userEvent.setup()
    api.get
      .mockResolvedValueOnce({ data: DEMO_FREE_BALANCE })
      .mockResolvedValue({
        data: { ...DEMO_FREE_BALANCE, is_premium: true, current_credits: 300, weekly_limit: 300 },
      })
    api.post.mockResolvedValueOnce({
      data: { is_premium: true, current_credits: 300, weekly_limit: 300 },
    })
    renderUpgrade()

    await user.click(await screen.findByRole('button', { name: /activate pro \(demo\)/i }))

    const balanceReads = () =>
      api.get.mock.calls.filter(([url]) => url === '/api/credits/balance').length
    await waitFor(() => expect(balanceReads()).toBe(2))
    expect(await screen.findByRole('button', { name: /pro plan activated/i })).toBeInTheDocument()
  })

  it('shows a rejected upgrade exactly once and clears the processing state', async () => {
    const user = userEvent.setup()
    let rejectPost
    api.post.mockReturnValueOnce(new Promise((_, reject) => { rejectPost = reject }))
    renderUpgrade()

    const activate = await screen.findByRole('button', { name: /activate pro \(demo\)/i })
    await user.click(activate)
    expect(activate).toBeDisabled()
    expect(activate).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      rejectPost({
        response: { status: 402, data: { detail: 'Upgrade unavailable in this demo' } },
      })
      await Promise.resolve()
    })

    const notice = await screen.findByText('Upgrade unavailable in this demo')
    expect(screen.getAllByText('Upgrade unavailable in this demo')).toHaveLength(1)
    expect(notice.closest('.toast-item')).not.toBeNull()
    expect(activate).toBeEnabled()
    expect(activate).toHaveAttribute('aria-busy', 'false')
  })

  it('discloses the 20-credit daily usage cap for both plans', async () => {
    renderUpgrade()

    const caps = await screen.findAllByText(/20-credit daily usage cap/i)
    expect(caps).toHaveLength(2)
  })

  it('requires explicit ConfirmDialog confirmation showing exact forfeited credits before downgrading in demo mode', async () => {
    const user = userEvent.setup()
    api.get
      .mockResolvedValueOnce({
        data: { ...DEMO_FREE_BALANCE, is_premium: true, current_credits: 240, weekly_limit: 300 },
      })
      .mockResolvedValue({ data: DEMO_FREE_BALANCE })
    api.post.mockResolvedValueOnce({
      data: { is_premium: false, current_credits: 60, weekly_limit: 60 },
    })
    renderUpgrade()

    const switchBtn = await screen.findByRole('button', { name: /switch to free tier/i })
    await user.click(switchBtn)

    expect(api.post).not.toHaveBeenCalled()

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Switch to Free Student?')
    expect(dialog).toHaveTextContent(/caps your balance at 60 credits/i)
    expect(dialog).toHaveTextContent(/you will immediately lose 180 credits \(from 240 to 60\)/i)

    await user.click(screen.getByRole('button', { name: /keep practice pro/i }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()

    await user.click(switchBtn)
    await screen.findByRole('dialog')
    await user.click(screen.getByRole('button', { name: /confirm downgrade/i }))

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/credits/downgrade'))
    expect(await screen.findByText(/switched back to the free tier \(demo\)/i)).toBeInTheDocument()
  })

  it('renders a 2-column loading skeleton inside max-w-4xl while loading', () => {
    api.get.mockReturnValueOnce(new Promise(() => {}))
    renderUpgrade()

    const skeleton = screen.getByTestId('upgrade-loading-skeleton')
    expect(skeleton).toHaveClass('lg:grid-cols-2', 'max-w-4xl')
    expect(skeleton.children).toHaveLength(2)
  })

  it('de-emphasizes the Free Tier card with an opaque sunken surface instead of opacity for Pro users', async () => {
    api.get.mockResolvedValueOnce({
      data: { ...DEMO_FREE_BALANCE, is_premium: true, current_credits: 300, weekly_limit: 300 },
    })
    renderUpgrade()

    const freeHeading = await screen.findByRole('heading', { name: /free student/i })
    const freeCard = freeHeading.closest('.surface-card')
    expect(freeCard).not.toBeNull()
    expect(freeCard).toHaveClass('bg-surface-sunken', 'shadow-none')
    expect(freeCard.className).not.toMatch(/\b(?:dark:)?opacity-\d+\b/)
  })

  it('keeps the Free Tier card raised and opaque when Free Tier is the active plan', async () => {
    renderUpgrade()

    const freeHeading = await screen.findByRole('heading', { name: /free student/i })
    const freeCard = freeHeading.closest('.surface-card')
    expect(freeCard).not.toBeNull()
    expect(freeCard).not.toHaveClass('bg-surface-sunken', 'shadow-none')
    expect(freeCard.className).not.toMatch(/\b(?:dark:)?opacity-\d+\b/)
  })

  it('maintains sequential heading levels from h1 hero to h2 plan cards', async () => {
    const { container } = renderUpgrade()
    await screen.findByRole('heading', { level: 2, name: /free student/i })
    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text === 'Practice Pro')).toBe(true)
  })
})
