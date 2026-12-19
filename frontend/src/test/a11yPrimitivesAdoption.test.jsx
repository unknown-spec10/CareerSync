import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../shared/api/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
  },
  API_BASE_URL: '',
  apiUrl: (path) => path,
  clearApiReadCache: vi.fn(),
}))

vi.mock('../features/interview/components/EditorPane', () => ({ default: () => <div data-testid="mock-editor" /> }))

import api from '../shared/api/api'
import { clearQueryCache } from '../shared/hooks/useCachedQuery'
import ProfileHeader from '../features/profile/components/ProfileHeader'
import ProfileSidebar from '../features/profile/components/ProfileSidebar'
import ResumeBuilderModal from '../features/profile/components/ResumeBuilderModal'
import ResumeSection from '../features/profile/components/ResumeSection'
import ScorecardSection from '../features/profile/components/ScorecardSection'
import CreditsDrawer from '../shared/components/CreditsDrawer'
import DashboardLayout from '../shared/components/DashboardLayout'
import Disclosure, { DisclosurePanel, DisclosureTrigger } from '../shared/components/Disclosure'
import InterviewerPanel from '../features/interview/components/InterviewerPanel'
import Interview from '../features/interview/components/Interview'
import Debrief from '../features/interview/components/Debrief'
import Evaluating from '../features/interview/components/Evaluating'
import AiGuruPage from '../features/interview/pages/AiGuruPage'
import MyLearningPathsPage from '../features/learning/pages/MyLearningPathsPage'
import TransactionHistoryPage from '../features/credits/pages/TransactionHistoryPage'
import JobsPage from '../features/jobs/pages/JobsPage'
import AdminDashboardPage from '../features/admin/pages/AdminDashboardPage'
import AdminUsersPage from '../features/admin/pages/AdminUsersPage'
import AdminJobsPage from '../features/admin/pages/AdminJobsPage'

const makeInterviewProp = (overrides = {}) => ({
  session: {
    session_id: 'sess-1',
    mode: 'coding',
    problem: {
      id: 'two-sum',
      title: 'Two Sum',
      statement: 'Find two numbers.',
      difficulty: 'easy',
    },
    duration_sec: 1800,
  },
  phase: 'CORE_TASK',
  remainingSec: 1500,
  presence: 'listening',
  transcript: [],
  copilot: [],
  copilotBusy: false,
  codeByLang: { python: 'pass', javascript: '', cpp: '', notes: '' },
  language: 'python',
  runResult: null,
  running: false,
  micOn: false,
  speakerOn: true,
  notice: '',
  announcement: '',
  ended: false,
  queuedCount: 0,
  listening: false,
  interim: '',
  draft: '',
  setDraft: vi.fn(),
  executionEnabled: true,
  activity: vi.fn(),
  clock: vi.fn(() => '25:00'),
  send: vi.fn(),
  toggleMic: vi.fn(),
  toggleSpeaker: vi.fn(),
  runCode: vi.fn(),
  askCopilot: vi.fn(),
  copySnippet: vi.fn(),
  onCodeChange: vi.fn(),
  selectLanguage: vi.fn(),
  endInterview: vi.fn().mockResolvedValue('sess-1'),
  ...overrides,
})

describe('Accessible primitives adoption across feature modules', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    sessionStorage.clear()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('ProfileSidebar exposes uniquely named complementary and navigation landmarks', () => {
    render(<MemoryRouter><ProfileSidebar /></MemoryRouter>)
    expect(screen.getByRole('complementary', { name: 'Profile sections' })).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Sections' })).toBeInTheDocument()
  })

  it('ResumeSection announces upload status via StatusBanner roles', () => {
    const baseProps = {
      resumeData: {},
      hasParsedResume: false,
      loadingResumeData: false,
      uploading: false,
      parsing: false,
      onUpload: vi.fn(),
      scorecard: { data: null, loading: false, error: null },
      selectedJobId: null,
      onSelectJob: vi.fn(),
      recommendations: [],
      onScorecardRetry: vi.fn(),
      preview: { data: { showPreview: false, previewUrl: null }, loading: false, error: null, toggle: vi.fn(), download: vi.fn() },
    }
    const { rerender } = render(
      <ResumeSection {...baseProps} statusMessage="Parsing resume..." statusType="info" />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Parsing resume...')

    rerender(
      <ResumeSection {...baseProps} statusMessage="Unsupported file format" statusType="error" />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Unsupported file format')
  })

  it('InterviewerPanel announces presence, notices, queued count, and interim speech without a live region on the transcript feed', () => {
    const iv = makeInterviewProp({
      presence: 'thinking',
      notice: 'Reconnecting audio stream...',
      queuedCount: 2,
      interim: 'Let me check edge cases',
      transcript: [{ id: 't1', role: 'interviewer', text: 'Explain your approach.', ts: '00:05' }],
    })
    const { container } = render(<InterviewerPanel iv={iv} />)

    const statuses = screen.getAllByRole('status')
    expect(statuses.some((el) => el.textContent.includes('Thinking...'))).toBe(true)
    expect(statuses.some((el) => el.textContent.includes('2 queued — sends next'))).toBe(true)
    expect(statuses.some((el) => el.textContent.includes('Let me check edge cases'))).toBe(true)
    expect(screen.getByRole('alert')).toHaveTextContent('Reconnecting audio stream...')

    const transcriptText = screen.getByText('Explain your approach.')
    expect(transcriptText.closest('[role="status"], [role="alert"], [aria-live]')).toBeNull()
    expect(container.querySelectorAll('[aria-live]').length).toBe(0)
  })

  it('Evaluating exposes role="status" while polling and role="alert" on failure', async () => {
    api.get.mockResolvedValueOnce({ data: { status: 'ERROR', message: 'Scoring timed out.' } })
    render(<Evaluating sid="sess-1" onReady={vi.fn()} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Evaluation failed')
    expect(alert).toHaveTextContent('Scoring timed out.')
  })

  it('Interview supports keyboard tab navigation across all 3 tablists and exposes output drawer aria-expanded/aria-controls', async () => {
    const user = userEvent.setup()
    render(<Interview iv={makeInterviewProp()} onEnded={vi.fn()} />)

    // 1. Coding workspace tabs (Code Editor is initially selected)
    const workspaceList = screen.getByRole('tablist', { name: 'Coding workspace tabs' })
    const problemTab = within(workspaceList).getByRole('tab', { name: 'Problem Statement' })
    const editorTab = within(workspaceList).getByRole('tab', { name: 'Code Editor' })
    expect(editorTab).toHaveAttribute('aria-selected', 'true')
    expect(editorTab).toHaveAttribute('tabindex', '0')
    expect(editorTab).toHaveAttribute('aria-controls', 'interview-workspace-editor-panel')
    expect(problemTab).toHaveAttribute('aria-selected', 'false')
    expect(problemTab).toHaveAttribute('tabindex', '-1')
    expect(problemTab).not.toHaveAttribute('aria-controls')

    editorTab.focus()
    await user.keyboard('{ArrowLeft}')
    expect(problemTab).toHaveFocus()
    expect(problemTab).toHaveAttribute('aria-selected', 'true')
    expect(problemTab).toHaveAttribute('aria-controls', 'interview-workspace-problem-panel')
    expect(editorTab).not.toHaveAttribute('aria-controls')

    await user.keyboard('{ArrowRight}')
    expect(editorTab).toHaveFocus()
    expect(editorTab).toHaveAttribute('aria-selected', 'true')
    expect(editorTab).toHaveAttribute('aria-controls', 'interview-workspace-editor-panel')
    expect(problemTab).not.toHaveAttribute('aria-controls')

    // 2. Execution drawer tabs + collapsible drawer toggle
    const drawerToggle = screen.getByRole('button', { name: 'Collapse or expand output drawer' })
    expect(drawerToggle).toHaveAttribute('aria-expanded', 'true')
    expect(drawerToggle).toHaveAttribute('aria-controls', 'interview-output-drawer')
    expect(document.getElementById('interview-output-drawer')).not.toBeNull()

    const drawerList = screen.getByRole('tablist', { name: 'Execution drawer tabs' })
    const casesTab = within(drawerList).getByRole('tab', { name: 'Test Cases' })
    const consoleTab = within(drawerList).getByRole('tab', { name: 'Console Output' })
    casesTab.focus()
    await user.keyboard('{End}')
    expect(consoleTab).toHaveFocus()
    expect(consoleTab).toHaveAttribute('aria-selected', 'true')
    expect(consoleTab).toHaveAttribute('aria-controls', 'interview-drawer-console-panel')
    expect(casesTab).not.toHaveAttribute('aria-controls')

    await user.click(drawerToggle)
    expect(drawerToggle).toHaveAttribute('aria-expanded', 'false')
    expect(consoleTab).not.toHaveAttribute('aria-controls')
    expect(casesTab).not.toHaveAttribute('aria-controls')

    // 3. Sidebar mode tabs
    const sidebarList = screen.getByRole('tablist', { name: 'Sidebar mode' })
    const interviewerTab = within(sidebarList).getByRole('tab', { name: 'Interviewer' })
    const assistantTab = within(sidebarList).getByRole('tab', { name: 'AI Assistant' })
    interviewerTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(assistantTab).toHaveFocus()
    expect(assistantTab).toHaveAttribute('aria-selected', 'true')
  })

  it('AdminDashboardPage supports ArrowRight/Home/End keyboard navigation across reference tabs', async () => {
    const user = userEvent.setup()
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/overview') {
        return Promise.resolve({
          data: { users_total: 10, applicants_total: 5, uploads_total: 3, jobs_by_status: {}, credit_totals: {} },
        })
      }
      if (url === '/api/admin/audit-logs') return Promise.resolve({ data: { logs: [], total: 0 } })
      if (url === '/api/admin/config') return Promise.resolve({ data: { config: [] } })
      return Promise.resolve({ data: {} })
    })

    render(
      <MemoryRouter>
        <AdminDashboardPage />
      </MemoryRouter>
    )

    const auditTab = await screen.findByRole('tab', { name: 'Audit log' })
    const configTab = screen.getByRole('tab', { name: 'Configuration' })
    expect(auditTab).toHaveAttribute('aria-selected', 'true')
    expect(auditTab).toHaveAttribute('tabindex', '0')
    expect(configTab).toHaveAttribute('tabindex', '-1')

    auditTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(configTab).toHaveFocus()
    expect(configTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'admin-config-tab')

    await user.keyboard('{Home}')
    expect(auditTab).toHaveFocus()
    expect(auditTab).toHaveAttribute('aria-selected', 'true')
  })

  it('TransactionHistoryPage exposes aria-pressed on filter toggle buttons', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({ data: [] })
    render(
      <MemoryRouter>
        <TransactionHistoryPage />
      </MemoryRouter>
    )

    const allBtn = await screen.findByRole('button', { name: 'All' })
    const spendBtn = screen.getByRole('button', { name: 'Spend' })
    expect(allBtn).toHaveAttribute('aria-pressed', 'true')
    expect(spendBtn).toHaveAttribute('aria-pressed', 'false')

    await user.click(spendBtn)
    expect(allBtn).toHaveAttribute('aria-pressed', 'false')
    expect(spendBtn).toHaveAttribute('aria-pressed', 'true')
  })

  it('AiGuruPage and MyLearningPathsPage expose accessible progressbar meters', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        sessions_count: 2,
        role_readiness: { junior: 80, mid_level: 55, senior: 30 },
        skill_trajectories: [],
      },
    })
    const { unmount } = render(
      <MemoryRouter>
        <AiGuruPage />
      </MemoryRouter>
    )

    const juniorBar = await screen.findByRole('progressbar', { name: 'Junior roles' })
    expect(juniorBar).toHaveAttribute('aria-valuenow', '80')
    expect(juniorBar).toHaveAttribute('aria-valuemin', '0')
    expect(juniorBar).toHaveAttribute('aria-valuemax', '100')
    unmount()

    sessionStorage.setItem('_secure_db_applicant_id', btoa(JSON.stringify(7)))
    api.get.mockResolvedValueOnce({
      data: [
        {
          id: 42,
          status: 'active',
          created_at: '2026-10-01T10:00:00Z',
          priority_skills: ['SQL'],
          progress_percentage: 60,
        },
      ],
    })
    render(
      <MemoryRouter>
        <MyLearningPathsPage />
      </MemoryRouter>
    )

    const pathBar = await screen.findByRole('progressbar', { name: 'Learning Path #42 progress' })
    expect(pathBar).toHaveAttribute('aria-valuenow', '60')
    expect(pathBar).toHaveAttribute('aria-valuemin', '0')
    expect(pathBar).toHaveAttribute('aria-valuemax', '100')
  })

  it('AdminUsersPage and AdminJobsPage announce filter result counts inside status live regions', async () => {
    api.get.mockResolvedValueOnce({ data: { users: [], total: 3 } })
    const { unmount } = render(
      <MemoryRouter>
        <AdminUsersPage />
      </MemoryRouter>
    )
    const userCount = await screen.findByText(/3 accounts matching the current search/i)
    expect(userCount).toHaveAttribute('role', 'status')
    unmount()

    api.get.mockResolvedValueOnce({ data: { jobs: [], total: 2 } })
    render(
      <MemoryRouter>
        <AdminJobsPage />
      </MemoryRouter>
    )
    const jobCount = await screen.findByText(/2 pending listings/i)
    expect(jobCount).toHaveAttribute('role', 'status')
  })

  it('ProfileHeader exposes an accessible progressbar for Profile Completeness', () => {
    render(
      <ProfileHeader
        profile={{ full_name: 'Ada Lovelace' }}
        editing={false}
        savingProfile={false}
        onToggleEdit={vi.fn()}
        onSaveProfile={vi.fn()}
        uploadingResume={false}
        parsingResume={false}
        onResumeUpload={vi.fn()}
        completion={75}
        missingItems={[]}
        onJumpToSection={vi.fn()}
        completionLoading={false}
        onProfilePictureChange={vi.fn()}
        toast={{ success: vi.fn(), error: vi.fn() }}
      />
    )

    const bar = screen.getByRole('progressbar', { name: 'Profile Completeness' })
    expect(bar).toHaveAttribute('aria-valuenow', '75')
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '100')
    expect(bar).toHaveAttribute('aria-labelledby')
  })

  it('ScorecardSection exposes role="meter" on the overall ATS dial and each breakdown bar with no unlabeled SVGs', () => {
    const { container } = render(
      <ScorecardSection
        scorecard={{
          total: 84,
          target_job_title: 'Backend Engineer',
          breakdown: {
            keyword_match: 88,
            completeness: 75,
            experience_depth: 52,
          },
          suggestions: ['Great job on structure', 'Add measurable outcomes'],
        }}
        loading={false}
        error={null}
        selectedJobId=""
        onSelectJob={vi.fn()}
        recommendations={[]}
        onRetry={vi.fn()}
      />
    )

    const dial = screen.getByRole('meter', { name: 'Overall ATS resume score' })
    expect(dial).toHaveAttribute('aria-valuenow', '84')
    expect(dial).toHaveAttribute('aria-valuemin', '0')
    expect(dial).toHaveAttribute('aria-valuemax', '100')
    expect(dial).toHaveAttribute('aria-valuetext', '84%, EXCELLENT')
    expect(dial.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    const keywordMeter = screen.getByRole('meter', { name: 'Keyword Match (35%)' })
    expect(keywordMeter).toHaveAttribute('aria-valuenow', '88')
    expect(keywordMeter).toHaveAttribute('aria-valuemin', '0')
    expect(keywordMeter).toHaveAttribute('aria-valuemax', '100')

    const completenessMeter = screen.getByRole('meter', { name: 'Section Completeness (20%)' })
    expect(completenessMeter).toHaveAttribute('aria-valuenow', '75')

    const depthMeter = screen.getByRole('meter', { name: 'Experience Depth (20%)' })
    expect(depthMeter).toHaveAttribute('aria-valuenow', '52')

    const unlabeledSvgs = Array.from(container.querySelectorAll('svg')).filter(
      (svg) => svg.getAttribute('aria-hidden') !== 'true' && !svg.getAttribute('aria-label')
    )
    expect(unlabeledSvgs).toHaveLength(0)
  })

  it('CreditsDrawer exposes role="meter" for weekly balance (including carryover) and daily usage', async () => {
    api.get.mockResolvedValueOnce({ data: [] })

    render(
      <MemoryRouter>
        <CreditsDrawer
          isOpen
          onClose={vi.fn()}
          credits={{
            current_credits: 120,
            weekly_limit: 100,
            usage_today: { credits: 30 },
            limits: { max_daily_credits: 50 },
          }}
        />
      </MemoryRouter>
    )

    const weeklyMeter = await screen.findByRole('meter', { name: 'Weekly credit balance' })
    expect(weeklyMeter).toHaveAttribute('aria-valuenow', '100')
    expect(weeklyMeter).toHaveAttribute('aria-valuemin', '0')
    expect(weeklyMeter).toHaveAttribute('aria-valuemax', '100')
    expect(weeklyMeter).toHaveAttribute('aria-valuetext', '120 of 100 weekly credits')

    const dailyMeter = screen.getByRole('meter', { name: 'Daily usage' })
    expect(dailyMeter).toHaveAttribute('aria-valuenow', '30')
    expect(dailyMeter).toHaveAttribute('aria-valuemin', '0')
    expect(dailyMeter).toHaveAttribute('aria-valuemax', '50')
    expect(dailyMeter).toHaveAttribute('aria-valuetext', '30 of 50 credits used today')
  })

  it('DashboardLayout renders decorative aria-hidden wallet bars with no nested meter or progressbar roles inside buttons', async () => {
    const user = userEvent.setup()
    const student = { id: 5, email: 'sam@example.com', role: 'student', name: 'Sam Scholar' }
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify('token')))

    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: student })
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 60, weekly_limit: 100 } })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      return Promise.resolve({ data: {} })
    })

    render(
      <MemoryRouter initialEntries={['/student/dashboard']}>
        <DashboardLayout>
          <div>Body</div>
        </DashboardLayout>
      </MemoryRouter>
    )

    const desktopWallet = await screen.findByRole('button', { name: /ai credits/i })
    await within(desktopWallet).findByText('60')
    expect(desktopWallet.querySelector('[role="progressbar"], [role="meter"]')).toBeNull()
    const desktopBar = desktopWallet.querySelector('[aria-hidden="true"].rounded-pill')
    expect(desktopBar).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Open navigation menu' }))
    const mobileDrawer = screen.getByRole('dialog', { name: /navigation menu/i })
    const mobileWallet = within(mobileDrawer).getByRole('button', { name: /^ai credits\s*60/i })
    expect(mobileWallet.querySelector('[role="progressbar"], [role="meter"]')).toBeNull()
    const mobileBar = mobileWallet.querySelector('[aria-hidden="true"].rounded-pill')
    expect(mobileBar).not.toBeNull()
    const mobileCoinsSvg = mobileWallet.querySelector('svg')
    expect(mobileCoinsSvg).toHaveAttribute('aria-hidden', 'true')
  })

  it('JobsPage announces loading, filtered counts, end-of-list, and empty states without moving focus from FilterBar', async () => {
    const user = userEvent.setup()
    let resolveInitialJobs
    const initialJobsPromise = new Promise((res) => { resolveInitialJobs = res })

    api.get.mockImplementation((url, config) => {
      if (url === '/api/jobs') {
        const q = config?.params?.q || ''
        if (!q) return initialJobsPromise
        return Promise.resolve({ data: { jobs: [], total: 0 } })
      }
      return Promise.resolve({ data: {} })
    })

    render(
      <MemoryRouter>
        <JobsPage />
      </MemoryRouter>
    )

    // Loading skeletons expose role="status" with screen-reader text.
    const loadingStatus = screen.getAllByRole('status').find((el) =>
      el.textContent.includes('Loading jobs...')
    )
    expect(loadingStatus).toBeDefined()

    // Resolve initial load with 2 jobs (end-of-list because < pageSize).
    resolveInitialJobs({
      data: {
        jobs: [
          { id: 1, title: 'Frontend Engineer', company: 'Acme', location_city: 'Remote', work_type: 'remote' },
          { id: 2, title: 'Backend Engineer', company: 'Beta', location_city: 'Austin', work_type: 'hybrid' },
        ],
        total: 2,
      },
    })

    expect(await screen.findByText('Frontend Engineer')).toBeInTheDocument()

    // LiveRegion announces loaded result count and end-of-list completion.
    await waitFor(() => {
      const liveRegion = screen.getAllByRole('status').find(
        (el) => el.getAttribute('aria-live') === 'polite' && el.getAttribute('aria-atomic') === 'true'
      )
      expect(liveRegion).toHaveTextContent('Showing 2 jobs. No more jobs to load.')
    }, { timeout: 2000 })

    // Filtering to zero results keeps focus on the FilterBar search input and announces empty state.
    const searchInput = screen.getByLabelText('Keyword search')
    await user.click(searchInput)
    await user.type(searchInput, 'zzzz-no-match')
    expect(searchInput).toHaveFocus()

    await waitFor(() => {
      const liveRegion = screen.getAllByRole('status').find(
        (el) => el.getAttribute('aria-live') === 'polite' && el.getAttribute('aria-atomic') === 'true'
      )
      expect(liveRegion).toHaveTextContent('No matching jobs found for "zzzz-no-match".')
    }, { timeout: 2500 })
    expect(searchInput).toHaveFocus()
  })

  it('MyLearningPathsPage announces initial loading, debounced filter counts, and empty states without moving focus', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('_secure_db_applicant_id', btoa(JSON.stringify(7)))

    let resolvePaths
    api.get.mockImplementationOnce(() => new Promise((res) => { resolvePaths = res }))

    render(
      <MemoryRouter>
        <MyLearningPathsPage />
      </MemoryRouter>
    )

    // Initial loading spinner exposes role="status" with sr-only text.
    expect(screen.getByRole('status')).toHaveTextContent('Loading learning paths...')

    resolvePaths({
      data: [
        { id: 1, status: 'active', created_at: '2026-10-01T10:00:00Z', priority_skills: ['React'], progress_percentage: 20 },
        { id: 2, status: 'completed', created_at: '2026-10-02T10:00:00Z', priority_skills: ['Python'], progress_percentage: 100 },
      ],
    })

    const searchInput = await screen.findByLabelText('Search learning paths')
    const liveRegion = screen.getAllByRole('status').find(
      (el) => el.getAttribute('aria-live') === 'polite' && el.getAttribute('aria-atomic') === 'true'
    )
    expect(liveRegion).toBeDefined()
    expect(liveRegion).toHaveTextContent('')

    // Typing filters paths and announces debounced count while keeping focus on the input.
    await user.click(searchInput)
    await user.type(searchInput, 'React')
    expect(searchInput).toHaveFocus()

    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('Showing 1 learning path.')
    }, { timeout: 1500 })
    expect(searchInput).toHaveFocus()

    // Clicking a status pill with no matches keeps focus on the pill and announces empty state.
    const completedBtn = screen.getByRole('button', { name: 'Completed' })
    await user.click(completedBtn)
    expect(completedBtn).toHaveFocus()

    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('No matching completed learning paths for "React".')
    }, { timeout: 1500 })
    expect(completedBtn).toHaveFocus()
  })

  it('TransactionHistoryPage announces loading, type filter counts, and empty states without moving focus', async () => {
    const user = userEvent.setup()
    const sampleRows = [
      { id: 1, transaction_type: 'spend', activity_type: 'interview', amount: -10, balance_after: 90, created_at: '2026-10-01T10:00:00Z' },
      { id: 2, transaction_type: 'refill', activity_type: 'weekly_refill', amount: 100, balance_after: 100, created_at: '2026-09-25T10:00:00Z' },
    ]
    let resolveTx
    api.get
      .mockImplementationOnce(() => new Promise((res) => { resolveTx = res }))
      .mockImplementation((_url, config) => {
        const txType = config?.params?.transaction_type
        const filtered = txType
          ? sampleRows.filter((row) => row.transaction_type === txType)
          : sampleRows
        return Promise.resolve({
          data: {
            items: filtered,
            total_count: filtered.length,
            skip: 0,
            limit: 50,
            has_more: false,
            summary: { total_spent: 10, total_refilled: 100, total_bonuses: 0, total_refunded: 0 },
          },
        })
      })

    render(
      <MemoryRouter>
        <TransactionHistoryPage />
      </MemoryRouter>
    )

    expect(screen.getByRole('status')).toHaveTextContent('Loading credit transactions...')

    resolveTx({ data: sampleRows })

    const spendBtn = await screen.findByRole('button', { name: 'Spend' })
    const refundBtn = screen.getByRole('button', { name: 'Refund' })
    const liveRegion = screen.getAllByRole('status').find(
      (el) => el.getAttribute('aria-live') === 'polite' && el.getAttribute('aria-atomic') === 'true'
    )
    expect(liveRegion).toBeDefined()
    expect(liveRegion).toHaveTextContent('')

    await user.click(spendBtn)
    expect(spendBtn).toHaveFocus()
    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('Showing 1 spend transaction.')
    })

    await user.click(refundBtn)
    expect(refundBtn).toHaveFocus()
    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('No refund transactions found.')
    })
  })

  it('AdminJobsPage and AdminUsersPage avoid double-announcing empty states via EmptyState', async () => {
    api.get.mockResolvedValueOnce({ data: { jobs: [], total: 0 } })
    const { unmount } = render(
      <MemoryRouter>
        <AdminJobsPage />
      </MemoryRouter>
    )

    expect(await screen.findByText('Moderation queue is clear')).toBeInTheDocument()
    const jobStatuses = screen.getAllByRole('status')
    expect(jobStatuses).toHaveLength(1)
    expect(jobStatuses[0]).toHaveTextContent('0 pending listings')
    unmount()

    api.get.mockResolvedValueOnce({ data: { users: [], total: 0 } })
    render(
      <MemoryRouter>
        <AdminUsersPage />
      </MemoryRouter>
    )

    expect(await screen.findByText('No users found')).toBeInTheDocument()
    const userStatuses = screen.getAllByRole('status')
    expect(userStatuses).toHaveLength(1)
    expect(userStatuses[0]).toHaveTextContent('0 accounts matching the current search')
  })

  it('AdminDashboardPage announces updated audit pagination range and page via a single status region', async () => {
    const user = userEvent.setup()
    api.get.mockImplementation((url, config) => {
      if (url === '/api/admin/overview') {
        return Promise.resolve({
          data: { users_total: 10, applicants_total: 5, uploads_total: 3, jobs_by_status: {}, credit_totals: {} },
        })
      }
      if (url === '/api/admin/audit-logs') {
        const skip = config?.params?.skip ?? 0
        if (skip === 0) {
          return Promise.resolve({
            data: {
              logs: [{ id: 1, action: 'job.approve', target_type: 'job', target_id: 1, user_id: 1, created_at: '2026-10-01T10:00:00Z' }],
              total: 25,
            },
          })
        }
        return Promise.resolve({
          data: {
            logs: [{ id: 21, action: 'job.reject', target_type: 'job', target_id: 21, user_id: 1, created_at: '2026-10-01T10:00:00Z' }],
            total: 25,
          },
        })
      }
      return Promise.resolve({ data: {} })
    })

    render(
      <MemoryRouter>
        <AdminDashboardPage />
      </MemoryRouter>
    )

    const nextBtn = await screen.findByRole('button', { name: 'Next' })
    const paginationStatus = screen.getByRole('status')
    expect(paginationStatus).toHaveAttribute('aria-live', 'polite')
    expect(paginationStatus).toHaveAttribute('aria-atomic', 'true')
    expect(paginationStatus).toHaveTextContent('')

    await user.click(nextBtn)

    await waitFor(() => {
      expect(paginationStatus).toHaveTextContent('Showing 21–25 of 25, page 2 of 2')
    })
  })

  it('AiGuruPage announces thinking status and incoming replies via persistent LiveRegion with role="log" without moving focus', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        sessions_count: 2,
        summary: 'Steady progress.',
        role_readiness: { junior: 70, mid_level: 50, senior: 20 },
      },
    })

    let resolveCoach
    api.post.mockImplementationOnce(() => new Promise((res) => { resolveCoach = res }))

    render(
      <MemoryRouter>
        <AiGuruPage />
      </MemoryRouter>
    )

    const input = await screen.findByLabelText('Ask AI Guru a follow-up question')
    const log = screen.getByRole('log', { name: 'AI Guru conversation' })
    expect(log).toBeInTheDocument()

    const liveRegion = screen.getAllByRole('status').find(
      (el) => el.getAttribute('aria-live') === 'polite' && el.getAttribute('aria-atomic') === 'true'
    )
    expect(liveRegion).toBeDefined()
    expect(liveRegion).toHaveTextContent('')

    await user.click(input)
    await user.type(input, 'How should I pace my edge cases?{Enter}')
    expect(input).toHaveFocus()
    expect(liveRegion).toHaveTextContent('AI Guru is thinking…')

    resolveCoach({
      data: { answer: 'Reserve the last 3 minutes to test boundary inputs.' },
    })

    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('Reserve the last 3 minutes to test boundary inputs.')
    })
    expect(within(log).getByText('Reserve the last 3 minutes to test boundary inputs.')).toBeInTheDocument()
    expect(input).toHaveFocus()
  })

  it('Debrief announces debounced transcript match counts via LiveRegion when filtering', async () => {
    const user = userEvent.setup()
    const debriefData = {
      session_id: 'sess-debrief-a11y',
      status: 'READY',
      executive_summary: 'Clear explanation.',
      rubric: {},
      transcript: [
        { role: 'interviewer', ts: '00:10', text: 'Explain your caching design.' },
        { role: 'candidate', ts: '00:45', text: 'I would use Redis with a TTL.' },
        { role: 'interviewer', ts: '01:30', text: 'How do you handle stampedes?' },
      ],
    }

    render(<Debrief title="Cache Design" debrief={debriefData} onNewMock={vi.fn()} />)

    await user.click(screen.getByRole('tab', { name: 'Transcript' }))
    const liveRegion = screen.getAllByRole('status').find(
      (el) => el.getAttribute('aria-live') === 'polite' && el.getAttribute('aria-atomic') === 'true'
    )
    expect(liveRegion).toBeDefined()
    expect(liveRegion).toHaveTextContent('')

    const filterInput = screen.getByLabelText('Filter transcript')
    await user.click(filterInput)
    await user.type(filterInput, 'Redis')
    expect(filterInput).toHaveFocus()

    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('1 turn matching "Redis".')
    }, { timeout: 1500 })
    expect(filterInput).toHaveFocus()

    await user.clear(filterInput)
    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('3 turns in transcript.')
    }, { timeout: 1500 })
  })

  it('Interview shows AlertTriangle and Low time cue at <= 300s and announces the 5-minute warning once', () => {
    let remaining = 301
    const listeners = new Set()
    const subscribeClock = (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }
    const getRemainingSec = () => remaining
    const setRemaining = (next) => {
      remaining = next
      act(() => {
        for (const cb of listeners) cb()
      })
    }

    render(
      <Interview
        iv={makeInterviewProp({
          remainingSec: 301,
          subscribeClock,
          getRemainingSec,
        })}
        onEnded={vi.fn()}
      />
    )

    expect(screen.queryByText('Low time')).not.toBeInTheDocument()
    const alertRegion = screen.getByRole('alert')
    expect(alertRegion).toHaveAttribute('aria-live', 'assertive')
    expect(alertRegion).toHaveTextContent('')

    // Cross into the 5-minute warning threshold.
    setRemaining(300)
    const lowTimeLabel = screen.getByText('Low time')
    expect(lowTimeLabel).toBeInTheDocument()
    expect(lowTimeLabel.parentElement.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(alertRegion).toHaveTextContent('5 minutes remaining in the interview.')

    // Subsequent 1-second ticks must not re-mutate the alert live region.
    let alertMutations = 0
    const observer = new MutationObserver(() => {
      alertMutations += 1
    })
    observer.observe(alertRegion, { childList: true, characterData: true, subtree: true })

    setRemaining(299)
    setRemaining(298)
    expect(screen.getByText('Low time')).toBeInTheDocument()
    expect(screen.getByText('04:58')).toBeInTheDocument()
    expect(alertMutations).toBe(0)
    observer.disconnect()
  })

  it('ResumeBuilderModal uses Disclosure so tailoring overrides expose aria-expanded and aria-controls', async () => {
    const user = userEvent.setup()
    render(
      <ResumeBuilderModal
        isOpen
        onClose={vi.fn()}
        profileSummary="Backend engineer."
        profileSkills={['Python', 'FastAPI']}
        onGenerate={vi.fn().mockResolvedValue({ ok: true })}
      />
    )

    const toggle = screen.getByRole('button', { name: /^summary$/i })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).not.toHaveAttribute('aria-controls')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const panelId = toggle.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    const panel = document.getElementById(panelId)
    expect(panel).not.toBeNull()
    expect(within(panel).getByLabelText('Tailored Summary')).toBeInTheDocument()

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).not.toHaveAttribute('aria-controls')
    expect(document.getElementById(panelId)).toBeNull()
  })

  it('ResumeSection uses Disclosure so preview toggles expose aria-expanded and aria-controls linked to the preview panel', () => {
    const resumes = [
      { id: 10, label: 'Backend CV', file_name: 'backend.pdf', is_primary: true, created_at: '2026-04-12T10:00:00Z', application_count: 1 },
      { id: 20, label: 'Frontend CV', file_name: 'frontend.pdf', is_primary: false, created_at: '2026-04-13T10:00:00Z', application_count: 0 },
    ]
    const baseProps = {
      resumeData: { resume_filename: 'backend.pdf', summary: 'Summary.' },
      hasParsedResume: true,
      hasResumeFile: true,
      loadingResumeData: false,
      uploading: false,
      parsing: false,
      onUpload: vi.fn(),
      resumeLibrary: { resumes, maxResumes: 10, mutatingId: null, error: '' },
      scorecard: { data: null, loading: false, error: '' },
      selectedJobId: '',
      onSelectJob: vi.fn(),
      recommendations: [],
      onScorecardRetry: vi.fn(),
    }

    const { rerender } = render(
      <MemoryRouter>
        <ResumeSection
          {...baseProps}
          preview={{
            data: { showPreview: false, previewUrl: '', activeUploadId: null },
            loading: false,
            error: '',
            toggle: vi.fn(),
            download: vi.fn(),
          }}
        />
      </MemoryRouter>
    )

    const previewButtons = screen.getAllByRole('button', { name: /view preview/i })
    expect(previewButtons).toHaveLength(2)
    expect(previewButtons[0]).toHaveAttribute('aria-expanded', 'false')
    expect(previewButtons[1]).toHaveAttribute('aria-expanded', 'false')
    expect(previewButtons[0]).not.toHaveAttribute('aria-controls')
    expect(previewButtons[1]).not.toHaveAttribute('aria-controls')

    rerender(
      <MemoryRouter>
        <ResumeSection
          {...baseProps}
          preview={{
            data: { showPreview: true, previewUrl: 'blob:resume-10', activeUploadId: 10 },
            loading: false,
            error: '',
            toggle: vi.fn(),
            download: vi.fn(),
          }}
        />
      </MemoryRouter>
    )

    const hideBtn = screen.getByRole('button', { name: /hide preview/i })
    const viewBtn = screen.getByRole('button', { name: /view preview/i })
    expect(hideBtn).toHaveAttribute('aria-expanded', 'true')
    const panelId = hideBtn.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    expect(viewBtn).toHaveAttribute('aria-expanded', 'false')
    expect(viewBtn).not.toHaveAttribute('aria-controls')

    const panel = document.getElementById(panelId)
    expect(panel).not.toBeNull()
    expect(within(panel).getByTitle('Resume Preview')).toHaveAttribute('src', 'blob:resume-10')
  })

  it('Disclosure primitive exposes stable panel linkage across toggle states', async () => {
    const user = userEvent.setup()
    render(
      <Disclosure>
        <DisclosureTrigger>More details</DisclosureTrigger>
        <DisclosurePanel>Expanded content</DisclosurePanel>
      </Disclosure>
    )

    const trigger = screen.getByRole('button', { name: 'More details' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).not.toHaveAttribute('aria-controls')
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const panelId = trigger.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    expect(document.getElementById(panelId)).toHaveTextContent('Expanded content')
  })
})
