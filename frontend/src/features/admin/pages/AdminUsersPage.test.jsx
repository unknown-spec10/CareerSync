import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import AdminUsersPage from './AdminUsersPage'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'
import { __resetAuthTokenForTests } from '../../../shared/utils/authToken'

const adminUser = {
  id: 3,
  email: 'admin@example.com',
  name: 'Admin User',
  role: 'admin',
  is_active: true,
  is_verified: true,
  created_at: '2026-01-02T10:00:00Z',
}

const alice = {
  id: 5,
  email: 'alice@example.com',
  name: 'Alice Doe',
  role: 'student',
  is_active: true,
  is_verified: true,
  applicant_id: 7,
  created_at: '2026-02-10T10:00:00Z',
}

const bob = {
  id: 6,
  email: 'bob@example.com',
  name: 'Bob Roe',
  role: 'student',
  is_active: false,
  is_verified: true,
  created_at: '2026-03-11T10:00:00Z',
}

const creditTransaction = {
  id: 41,
  transaction_type: 'bonus',
  amount: 10,
  balance_after: 60,
  activity_type: 'admin_adjustment',
  description: 'Welcome bonus',
  account_id: 9,
  applicant_id: 7,
  user_email: 'alice@example.com',
  created_at: '2026-10-01T10:00:00Z',
}

function seedAdminSession(user = adminUser) {
  sessionStorage.setItem('_secure_user', btoa(JSON.stringify(user)))
  sessionStorage.setItem('_secure_login_time', btoa(JSON.stringify(Date.now())))
}

function mockHappyPath() {
  api.get.mockImplementation((url, config) => {
    if (url === '/api/admin/users') {
      const search = config?.params?.search
      if (search) {
        const match = [alice, bob, adminUser].filter(
          (user) =>
            user.email.toLowerCase().includes(search.toLowerCase()) ||
            user.name.toLowerCase().includes(search.toLowerCase())
        )
        return Promise.resolve({ data: { users: match, total: match.length } })
      }
      return Promise.resolve({ data: { users: [alice, bob, adminUser], total: 3 } })
    }
    if (url === '/api/admin/credits/transactions') {
      const matchesAlice = config?.params?.applicant_id === 7
      return Promise.resolve({
        data: {
          transactions: matchesAlice ? [creditTransaction] : [],
          total: matchesAlice ? 1 : 0,
          current_credits: matchesAlice ? 60 : null,
        },
      })
    }
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <AdminUsersPage />
    </MemoryRouter>
  )

describe('AdminUsersPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    seedAdminSession()
    mockHappyPath()
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('renders the paginated user table from GET /api/admin/users', async () => {
    renderPage()

    expect(await screen.findByText('Alice Doe')).toBeInTheDocument()
    expect(screen.getByText('Bob Roe')).toBeInTheDocument()
    expect(screen.getByText('alice@example.com')).toBeInTheDocument()
    expect(screen.getAllByText('Active').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('Inactive')).toBeInTheDocument()
    expect(screen.getByText('Showing 1–3 of 3')).toBeInTheDocument()

    expect(api.get).toHaveBeenCalledWith('/api/admin/users', {
      params: { skip: 0, limit: 20 },
    })
  })

  it('debounces email/name search, resets to the first page, and sends the search param', async () => {
    renderPage()
    await screen.findByText('Alice Doe')

    const search = screen.getByRole('searchbox', { name: /search users by email or name/i })
    await userEvent.type(search, 'alice')

    await waitFor(
      () => {
        expect(api.get).toHaveBeenCalledWith('/api/admin/users', {
          params: { skip: 0, limit: 20, search: 'alice' },
        })
      },
      { timeout: 3000 }
    )

    await waitFor(() => {
      expect(screen.queryByText('Bob Roe')).not.toBeInTheDocument()
    })
  })

  it('deactivates a user through ConfirmDialog and patches is_active', async () => {
    api.patch.mockResolvedValueOnce({ data: { ...alice, is_active: false } })
    renderPage()
    await screen.findByText('Alice Doe')

    await userEvent.click(
      screen.getByRole('button', { name: /deactivate alice@example.com/i })
    )

    const dialog = await screen.findByRole('dialog', { name: /deactivate user/i })
    expect(within(dialog).getByText(/alice@example.com/i)).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: /^deactivate$/i }))

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith('/api/admin/users/5', { is_active: false })
    })
    expect(await screen.findByText(/alice@example.com deactivated/i)).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  it('reports a load failure once — inline banner, no duplicate toast', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/users') {
        return Promise.reject({
          response: { status: 500, data: { detail: 'User directory is unavailable' } },
        })
      }
      return Promise.resolve({ data: { transactions: [], total: 0 } })
    })
    renderPage()

    const detail = await screen.findByText('User directory is unavailable')
    // The same incident must not render twice (banner + toast).
    expect(screen.getAllByText('User directory is unavailable')).toHaveLength(1)
    expect(detail.closest('[role="alert"]')).not.toBeNull()
  })

  it('disables the Deactivate button for the signed-in admin and does not open ConfirmDialog', async () => {
    renderPage()
    await screen.findByText('Admin User')

    const selfDeactivateBtn = screen.getByRole('button', {
      name: /deactivate admin@example.com/i,
    })
    expect(selfDeactivateBtn).toBeDisabled()
    expect(selfDeactivateBtn).toHaveAttribute('title', 'Cannot deactivate your own account')

    await userEvent.click(selfDeactivateBtn)
    expect(screen.queryByRole('dialog', { name: /deactivate user/i })).not.toBeInTheDocument()
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('opens the per-user drawer with credit balance, transactions, and an adjustment form', async () => {
    api.post.mockResolvedValueOnce({
      data: {
        applicant_id: 7,
        current_credits: 85,
        transaction: {
          id: 42,
          transaction_type: 'bonus',
          amount: 25,
          balance_after: 85,
          activity_type: 'admin_adjustment',
          description: 'Goodwill credit for user',
          created_at: '2026-10-21T10:00:00Z',
        },
      },
    })

    renderPage()
    await screen.findByText('Alice Doe')

    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    expect(api.get).toHaveBeenCalledWith('/api/admin/credits/transactions', {
      params: { skip: 0, limit: 100, applicant_id: 7 },
    })

    await waitFor(() => {
      expect(within(drawer).getByTestId('balance-before')).toHaveTextContent('60')
    })
    expect(within(drawer).getByTestId('balance-after')).toHaveTextContent('60')
    expect(within(drawer).getByText('Welcome bonus')).toBeInTheDocument()

    await userEvent.type(within(drawer).getByLabelText(/^amount$/i), '25')
    await userEvent.type(
      within(drawer).getByLabelText(/reason/i),
      'Goodwill credit for user'
    )
    await userEvent.click(within(drawer).getByRole('button', { name: /apply adjustment/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/admin/credits/adjust', {
        applicant_id: 7,
        amount: 25,
        reason: 'Goodwill credit for user',
      })
    })

    await waitFor(() => {
      expect(within(drawer).getByTestId('balance-before')).toHaveTextContent('60')
      expect(within(drawer).getByTestId('balance-after')).toHaveTextContent('85')
    })
    expect(within(drawer).getAllByText('+25').length).toBeGreaterThan(0)
  })

  it('disables the adjustment form when no applicant profile can be resolved', async () => {
    const aliceWithoutApplicant = { ...alice, applicant_id: null }
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/users') {
        return Promise.resolve({ data: { users: [aliceWithoutApplicant], total: 1 } })
      }
      if (url === '/api/admin/credits/transactions') {
        return Promise.resolve({ data: { transactions: [], total: 0, current_credits: null } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderPage()
    await screen.findByText('Alice Doe')
    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    expect(api.get).toHaveBeenCalledWith('/api/admin/credits/transactions', {
      params: { skip: 0, limit: 100, user_id: 5 },
    })
    expect(
      await within(drawer).findByText(/no applicant profile was found/i)
    ).toBeInTheDocument()
    expect(within(drawer).getByRole('button', { name: /apply adjustment/i })).toBeDisabled()
    expect(within(drawer).getByLabelText('Applicant id')).toHaveValue('Not resolved')
  })

  it('preserves user.applicant_id even if mocked transaction rows carry a different applicant_id', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/users') {
        return Promise.resolve({ data: { users: [alice], total: 1 } })
      }
      if (url === '/api/admin/credits/transactions') {
        return Promise.resolve({
          data: {
            transactions: [{ ...creditTransaction, applicant_id: 999 }],
            total: 1,
            current_credits: 60,
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValueOnce({
      data: {
        applicant_id: 7,
        current_credits: 70,
        transaction: { ...creditTransaction, id: 42 },
      },
    })

    renderPage()
    await screen.findByText('Alice Doe')
    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    await waitFor(() => {
      expect(within(drawer).getByLabelText('Applicant id')).toHaveValue('#7')
    })

    await userEvent.type(within(drawer).getByLabelText(/^amount$/i), '10')
    await userEvent.type(within(drawer).getByLabelText(/reason/i), 'Exact applicant target check')
    await userEvent.click(within(drawer).getByRole('button', { name: /apply adjustment/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/admin/credits/adjust', {
        applicant_id: 7,
        amount: 10,
        reason: 'Exact applicant target check',
      })
    })
  })

  it('shows live current_credits balance for zero-transaction accounts', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/users') {
        return Promise.resolve({ data: { users: [alice], total: 1 } })
      }
      if (url === '/api/admin/credits/transactions') {
        return Promise.resolve({ data: { transactions: [], total: 0, current_credits: 60 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderPage()
    await screen.findByText('Alice Doe')
    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    await waitFor(() => {
      expect(within(drawer).getByTestId('balance-before')).toHaveTextContent('60')
    })
    expect(within(drawer).getByTestId('balance-after')).toHaveTextContent('60')
    expect(
      within(drawer).getByText(/no credit transactions recorded for this user yet/i)
    ).toBeInTheDocument()
  })

  it('formats activity_type via creditActivityLabel, defaults empty to Adjustment, and renders Refund badge', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/users') {
        return Promise.resolve({ data: { users: [alice], total: 1 } })
      }
      if (url === '/api/admin/credits/transactions') {
        return Promise.resolve({
          data: {
            current_credits: 60,
            total: 3,
            transactions: [
              {
                id: 51,
                transaction_type: 'refund',
                amount: 15,
                balance_after: 60,
                activity_type: 'refund',
                description: 'Session cancelled before start',
                applicant_id: 7,
                user_email: 'alice@example.com',
                created_at: '2026-10-22T10:00:00Z',
              },
              {
                id: 52,
                transaction_type: 'spend',
                amount: -15,
                balance_after: 45,
                activity_type: 'learning_path_generation',
                description: 'Generated roadmap',
                applicant_id: 7,
                user_email: 'alice@example.com',
                created_at: '2026-10-21T10:00:00Z',
              },
              {
                id: 53,
                transaction_type: 'bonus',
                amount: 10,
                balance_after: 60,
                activity_type: null,
                description: 'Legacy manual grant',
                applicant_id: 7,
                user_email: 'alice@example.com',
                created_at: '2026-10-20T10:00:00Z',
              },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderPage()
    await screen.findByText('Alice Doe')
    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    const refundBadge = await within(drawer).findByText('Refund')
    expect(refundBadge).toHaveClass('bg-primary-500/10')
    expect(within(drawer).getByText('Credit Refund')).toBeInTheDocument()
    expect(within(drawer).getByText('Learning Path')).toBeInTheDocument()
    expect(within(drawer).getByText('Adjustment')).toBeInTheDocument()
    expect(within(drawer).queryByText('learning_path_generation')).not.toBeInTheDocument()
  })

  it('grants a first balance using the applicant id resolved from the user id', async () => {
    // L8: no prior transaction exists, so the only source of the applicant id
    // is the `applicant_id` the admin users list resolved server-side.
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/users') {
        return Promise.resolve({
          data: { users: [{ ...alice, applicant_id: 7 }], total: 1 },
        })
      }
      if (url === '/api/admin/credits/transactions') {
        return Promise.resolve({ data: { transactions: [], total: 0 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValueOnce({
      data: { applicant_id: 7, current_credits: 85, transaction: creditTransaction },
    })

    renderPage()
    await screen.findByText('Alice Doe')
    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    await waitFor(() => {
      expect(within(drawer).getByRole('button', { name: /apply adjustment/i })).toBeEnabled()
    })
    expect(within(drawer).getByLabelText('Applicant id')).toHaveValue('#7')
    expect(within(drawer).queryByText(/no applicant profile was found/i)).toBeNull()

    await userEvent.type(within(drawer).getByLabelText(/^amount$/i), '25')
    await userEvent.type(within(drawer).getByLabelText(/reason/i), 'First balance grant')
    await userEvent.click(within(drawer).getByRole('button', { name: /apply adjustment/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/admin/credits/adjust', {
        applicant_id: 7,
        amount: 25,
        reason: 'First balance grant',
      })
    })
  })

  it('reports an invalid credit adjustment inline and keeps the drawer open', async () => {
    renderPage()
    await screen.findByText('Alice Doe')
    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    await waitFor(() => {
      expect(within(drawer).getByRole('button', { name: /apply adjustment/i })).toBeEnabled()
    })
    await userEvent.type(within(drawer).getByLabelText(/^amount$/i), '0')
    await userEvent.type(within(drawer).getByLabelText(/reason/i), 'Goodwill credit for user')
    await userEvent.click(within(drawer).getByRole('button', { name: /apply adjustment/i }))

    // The toast popover is deferred while the native drawer dialog is open, so
    // the validation message has to be inside that dialog.
    const alert = await within(drawer).findByRole('alert')
    expect(alert).toHaveTextContent('Enter a non-zero whole number of credits.')
    expect(alert.closest('[popover]')).toBeNull()
    expect(drawer).toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('keeps the backend credit-adjustment failure inline in the open drawer', async () => {
    api.post.mockRejectedValueOnce({
      response: { status: 402, data: { detail: 'Credit ledger is locked' } },
    })

    renderPage()
    await screen.findByText('Alice Doe')
    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    await waitFor(() => {
      expect(within(drawer).getByRole('button', { name: /apply adjustment/i })).toBeEnabled()
    })
    await userEvent.type(within(drawer).getByLabelText(/^amount$/i), '25')
    await userEvent.type(within(drawer).getByLabelText(/reason/i), 'Goodwill credit for user')
    await userEvent.click(within(drawer).getByRole('button', { name: /apply adjustment/i }))

    const alert = await within(drawer).findByRole('alert')
    expect(alert).toHaveTextContent('Credit ledger is locked')
    expect(drawer).toBeInTheDocument()
  })

  it('wraps the user drawer in a ScrollableRegion and registers its sticky header height on --scroll-pad-top', async () => {
    renderPage()
    await screen.findByText('Alice Doe')
    await userEvent.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    const scrollRegion = drawer.querySelector('[data-scrollable-region]')
    expect(scrollRegion).not.toBeNull()

    const stickyHeader = scrollRegion.firstElementChild
    stickyHeader.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 400,
      bottom: 84,
      width: 400,
      height: 84,
      toJSON: () => ({}),
    })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    // 84px sticky header + 16px buffer = 100px
    expect(scrollRegion.style.getPropertyValue('--scroll-pad-top')).toBe('100px')
  })
})
