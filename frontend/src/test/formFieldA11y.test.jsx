import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../shared/api/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    defaults: { headers: { common: {} } },
  },
  API_BASE_URL: '',
  clearApiReadCache: vi.fn(),
}))

import api from '../shared/api/api'
import InterviewerPanel from '../features/interview/components/InterviewerPanel'
import CopilotPanel from '../features/interview/components/CopilotPanel'
import FilterBar from '../features/jobs/components/FilterBar'
import StudentDashboard from '../features/dashboard/pages/StudentDashboard'
import JobsPage from '../features/jobs/pages/JobsPage'
import LoginPage from '../features/auth/pages/LoginPage'
import RegisterPage from '../features/auth/pages/RegisterPage'
import ForgotPasswordPage from '../features/auth/pages/ForgotPasswordPage'
import ResetPasswordPage from '../features/auth/pages/ResetPasswordPage'
import VerifyCodePage from '../features/auth/pages/VerifyCodePage'
import SecuritySection from '../features/profile/components/SecuritySection'
import AdminUsersPage from '../features/admin/pages/AdminUsersPage'
import { clearQueryCache } from '../shared/hooks/useCachedQuery'
import { __resetAuthTokenForTests } from '../shared/utils/authToken'

const enc = (v) => btoa(JSON.stringify(v))

const baseInterview = {
  presence: 'listening',
  listening: false,
  micOn: false,
  transcript: [],
  copilot: [],
  copilotBusy: false,
  draft: '',
  queuedCount: 0,
  interim: '',
  notice: '',
  setDraft: vi.fn(),
  send: vi.fn(),
  toggleMic: vi.fn(),
  activity: vi.fn(),
  askCopilot: vi.fn(),
  copySnippet: vi.fn(),
}

describe('Shared FormField accessibility across all 11 refactored forms', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('exposes programmatic <label> elements in InterviewerPanel and CopilotPanel', () => {
    render(
      <>
        <InterviewerPanel iv={baseInterview} />
        <CopilotPanel iv={baseInterview} />
      </>
    )

    const interviewInput = screen.getByLabelText('Interview response')
    expect(interviewInput.tagName).toBe('INPUT')
    expect(document.querySelector(`label[for="${interviewInput.id}"]`)).toHaveTextContent(
      'Interview response'
    )

    const copilotInput = screen.getByLabelText('Prompt for AI Assistant')
    expect(copilotInput.tagName).toBe('INPUT')
    expect(document.querySelector(`label[for="${copilotInput.id}"]`)).toHaveTextContent(
      'Prompt for AI Assistant'
    )
  })

  it('renders persistent visible labels in FilterBar when inputs contain text', () => {
    render(
      <FilterBar
        filters={{ q: 'React', location: 'Bengaluru', work_type: 'remote', sort: 'recent' }}
        updateFilter={vi.fn()}
        resetFilters={vi.fn()}
        activeFilterCount={3}
        showApplicantFeatures
      />
    )

    const keywordInput = screen.getByLabelText('Keyword search')
    const locationInput = screen.getByLabelText('Location')
    expect(keywordInput).toHaveValue('React')
    expect(locationInput).toHaveValue('Bengaluru')

    const keywordLabel = document.querySelector(`label[for="${keywordInput.id}"]`)
    const locationLabel = document.querySelector(`label[for="${locationInput.id}"]`)
    expect(keywordLabel).not.toHaveClass('sr-only')
    expect(locationLabel).not.toHaveClass('sr-only')
  })

  it('renders a persistent visible label for location and omits jee_rank in StudentDashboard upload modal', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('_secure_user', enc({ id: 5, email: 's@x.com', role: 'student' }))
    sessionStorage.setItem('_secure_token', enc('tok'))
    sessionStorage.setItem('_secure_db_applicant_id', enc(7))
    sessionStorage.setItem('_secure_login_time', enc(Date.now()))

    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({ data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar' } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_matches: [], total: 0 } })
      }
      if (url === '/api/live-interview/history') {
        return Promise.resolve({ data: [] })
      }
      return Promise.resolve({ data: { applications: [] } })
    })

    render(
      <MemoryRouter initialEntries={['/student/dashboard']}>
        <Routes>
          <Route path="/student/dashboard" element={<StudentDashboard />} />
        </Routes>
      </MemoryRouter>
    )

    await screen.findByText(/Welcome back/)
    await user.click(screen.getByRole('button', { name: /upload new resume/i }))

    const locationInput = await screen.findByLabelText('Preferred Location')
    expect(screen.queryByLabelText('JEE Rank (Optional)')).not.toBeInTheDocument()

    await user.type(locationInput, 'Mumbai')

    expect(locationInput).toHaveValue('Mumbai')
    expect(document.querySelector(`label[for="${locationInput.id}"]`)).not.toHaveClass('sr-only')
  })

  it('renders persistent visible labels for location and jee_rank in JobsPage upload modal', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('_secure_user', enc({ id: 9, email: 'new@x.com', role: 'student' }))
    sessionStorage.setItem('_secure_token', enc('tok'))
    sessionStorage.setItem('_secure_login_time', enc(Date.now()))

    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
      }
      if (url.startsWith('/api/student/profile')) {
        return Promise.resolve({ data: { skills: [], personal_info: {} } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url === '/api/jobs') {
        return Promise.resolve({
          data: {
            jobs: [
              {
                id: 1,
                title: 'Frontend Engineer',
                company: 'Acme Corp',
                location: 'Remote',
                work_type: 'remote',
              },
            ],
            total: 1,
          },
        })
      }
      return Promise.resolve({ data: {} })
    })

    render(
      <MemoryRouter initialEntries={['/jobs']}>
        <Routes>
          <Route path="/jobs" element={<JobsPage />} />
        </Routes>
      </MemoryRouter>
    )

    await screen.findByText('Frontend Engineer')
    await user.click(screen.getByRole('button', { name: /upload resume/i }))

    const dialog = await screen.findByRole('dialog', { name: 'Upload Resume' })
    const locationInput = within(dialog).getByLabelText('Preferred Location')
    const jeeRankInput = within(dialog).getByLabelText('JEE Rank (Optional)')

    await user.type(locationInput, 'Pune')
    await user.type(jeeRankInput, '2500')

    expect(locationInput).toHaveValue('Pune')
    expect(jeeRankInput).toHaveValue(2500)
    expect(document.querySelector(`label[for="${locationInput.id}"]`)).not.toHaveClass('sr-only')
    expect(document.querySelector(`label[for="${jeeRankInput.id}"]`)).not.toHaveClass('sr-only')
  })

  it('exposes exact WCAG 1.3.5 autoComplete tokens across all 12 authentication inputs', async () => {
    const user = userEvent.setup()

    // 1. LoginPage (2 inputs)
    const { unmount: unmountLogin } = render(
      <MemoryRouter initialEntries={['/login']}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </MemoryRouter>
    )
    expect(screen.getByLabelText('Email Address')).toHaveAttribute('autocomplete', 'email')
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'current-password')
    unmountLogin()

    // 2. RegisterPage (4 signup inputs + 1 verification code input = 5 inputs)
    api.post.mockResolvedValueOnce({ data: {} })
    const { unmount: unmountRegister } = render(
      <MemoryRouter initialEntries={['/register']}>
        <RegisterPage />
      </MemoryRouter>
    )
    expect(screen.getByLabelText('Full Name')).toHaveAttribute('autocomplete', 'name')
    expect(screen.getByLabelText('Email Address')).toHaveAttribute('autocomplete', 'email')
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'new-password')
    expect(screen.getByLabelText(/Phone/i)).toHaveAttribute('autocomplete', 'tel')

    await user.type(screen.getByLabelText('Full Name'), 'Jane Smith')
    await user.type(screen.getByLabelText('Email Address'), 'jane@example.com')
    await user.type(screen.getByLabelText('Password'), 'password123')
    await user.click(screen.getByRole('button', { name: /create account/i }))

    const registerCode = await screen.findByLabelText('Verification Code')
    expect(registerCode).toHaveAttribute('autocomplete', 'one-time-code')
    unmountRegister()

    // 3. ForgotPasswordPage (1 input)
    const { unmount: unmountForgot } = render(
      <MemoryRouter initialEntries={['/forgot-password']}>
        <ForgotPasswordPage />
      </MemoryRouter>
    )
    expect(screen.getByLabelText('Email Address')).toHaveAttribute('autocomplete', 'email')
    unmountForgot()

    // 4. ResetPasswordPage (2 new password inputs + email + code)
    const { unmount: unmountReset } = render(
      <MemoryRouter initialEntries={['/reset-password']}>
        <ResetPasswordPage />
      </MemoryRouter>
    )
    expect(screen.getByLabelText('Email Address')).toHaveAttribute('autocomplete', 'email')
    expect(screen.getByLabelText('6-Digit Reset Code')).toHaveAttribute('autocomplete', 'one-time-code')
    expect(screen.getByLabelText('New Password')).toHaveAttribute('autocomplete', 'new-password')
    expect(screen.getByLabelText('Confirm New Password')).toHaveAttribute('autocomplete', 'new-password')
    unmountReset()

    // 5. VerifyCodePage (2 inputs)
    render(
      <MemoryRouter initialEntries={['/verify-code']}>
        <VerifyCodePage />
      </MemoryRouter>
    )
    expect(screen.getByLabelText('Email Address')).toHaveAttribute('autocomplete', 'email')
    expect(screen.getByLabelText('Verification Code')).toHaveAttribute('autocomplete', 'one-time-code')
  })

  it('shows persistent inline error and focuses invalid email in ForgotPasswordPage without a toast', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/forgot-password']}>
        <ForgotPasswordPage />
      </MemoryRouter>
    )

    const emailInput = screen.getByLabelText('Email Address')
    await user.click(screen.getByRole('button', { name: /send reset code/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Please enter a valid email address')
    expect(alert.closest('[popover]')).toBeNull()
    expect(emailInput).toHaveAttribute('aria-invalid', 'true')
    expect(emailInput).toHaveAttribute('aria-describedby', 'email-error')
    expect(emailInput).toHaveFocus()
  })

  it('links hint + inline errors, focuses first invalid field, and skips validation toasts in ResetPasswordPage', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={[{ pathname: '/reset-password', state: { email: 'student@example.com' } }]}>
        <ResetPasswordPage />
      </MemoryRouter>
    )

    const codeInput = screen.getByLabelText('6-Digit Reset Code')
    const newPasswordInput = screen.getByLabelText('New Password')
    const confirmPasswordInput = screen.getByLabelText('Confirm New Password')

    expect(newPasswordInput).toHaveAttribute('aria-describedby', 'newPassword-hint')

    await user.type(codeInput, '123')
    await user.type(newPasswordInput, '1234')
    await user.type(confirmPasswordInput, '5678')
    await user.click(screen.getByRole('button', { name: /^reset password$/i }))

    expect(codeInput).toHaveAttribute('aria-invalid', 'true')
    expect(codeInput).toHaveAttribute('aria-describedby', 'code-error')
    expect(codeInput).toHaveFocus()

    expect(newPasswordInput).toHaveAttribute('aria-invalid', 'true')
    expect(newPasswordInput).toHaveAttribute('aria-describedby', 'newPassword-hint newPassword-error')

    expect(confirmPasswordInput).toHaveAttribute('aria-invalid', 'true')
    expect(confirmPasswordInput).toHaveAttribute('aria-describedby', 'confirmPassword-error')

    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(3)
    for (const alert of alerts) {
      expect(alert.closest('[popover]')).toBeNull()
    }
  })

  it('reports password validation inline and focuses first invalid field in SecuritySection without calling toast.error', async () => {
    const user = userEvent.setup()
    const toast = { success: vi.fn(), error: vi.fn() }
    render(
      <MemoryRouter initialEntries={['/student/profile']}>
        <SecuritySection accountActive toast={toast} />
      </MemoryRouter>
    )

    const newPwd = screen.getByLabelText('New Password')
    const confirmPwd = screen.getByLabelText('Confirm New Password')

    await user.type(newPwd, 'short')
    await user.type(confirmPwd, 'different')
    await user.click(screen.getByRole('button', { name: /update password/i }))

    expect(toast.error).not.toHaveBeenCalled()
    expect(newPwd).toHaveAttribute('aria-invalid', 'true')
    expect(newPwd).toHaveAttribute('aria-describedby', 'new-password-error')
    expect(newPwd).toHaveFocus()
    expect(confirmPwd).toHaveAttribute('aria-invalid', 'true')
    expect(confirmPwd).toHaveAttribute('aria-describedby', 'confirm-password-error')
    expect(screen.getByText('Password must be at least 8 characters')).toBeInTheDocument()
    expect(screen.getByText('New passwords do not match')).toBeInTheDocument()
  })

  it('links audit hint and persistent inline validation errors in AdminUsersPage credit adjustment form', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('_secure_user', enc({ id: 3, email: 'admin@example.com', role: 'admin' }))
    sessionStorage.setItem('_secure_login_time', enc(Date.now()))

    api.get.mockImplementation((url) => {
      if (url === '/api/admin/users') {
        return Promise.resolve({
          data: {
            users: [{ id: 5, email: 'alice@example.com', name: 'Alice Doe', role: 'student', is_active: true, applicant_id: 7 }],
            total: 1,
          },
        })
      }
      if (url === '/api/admin/credits/transactions') {
        return Promise.resolve({ data: { transactions: [], total: 0 } })
      }
      return Promise.resolve({ data: {} })
    })

    render(
      <MemoryRouter>
        <AdminUsersPage />
      </MemoryRouter>
    )

    await screen.findByText('Alice Doe')
    await user.click(screen.getByRole('button', { name: /manage alice@example.com/i }))

    const drawer = await screen.findByRole('dialog', { name: /manage alice@example.com/i })
    await waitFor(() => {
      expect(within(drawer).getByRole('button', { name: /apply adjustment/i })).toBeEnabled()
    })

    const amountInput = within(drawer).getByLabelText(/^amount$/i)
    const reasonInput = within(drawer).getByLabelText(/reason/i)
    expect(reasonInput).toHaveAttribute('aria-describedby', 'adjust-reason-hint')

    await user.type(amountInput, '0')
    await user.type(reasonInput, 'short')
    await user.click(within(drawer).getByRole('button', { name: /apply adjustment/i }))

    expect(amountInput).toHaveAttribute('aria-invalid', 'true')
    expect(amountInput).toHaveAttribute('aria-describedby', 'adjust-amount-error')
    expect(amountInput).toHaveFocus()

    expect(reasonInput).toHaveAttribute('aria-invalid', 'true')
    expect(reasonInput).toHaveAttribute('aria-describedby', 'adjust-reason-hint adjust-reason-error')
    expect(within(drawer).getByText('Enter a non-zero whole number of credits.')).toBeInTheDocument()
    expect(within(drawer).getByText('Add a reason of at least 10 characters for the audit trail.')).toBeInTheDocument()
  })
})
