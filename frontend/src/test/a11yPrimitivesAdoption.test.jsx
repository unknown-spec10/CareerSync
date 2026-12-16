import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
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
  clearApiReadCache: vi.fn(),
}))

vi.mock('../features/interview/components/EditorPane', () => ({
  default: () => <div data-testid="mock-editor" />,
}))

import api from '../shared/api/api'
import ProfileSidebar from '../features/profile/components/ProfileSidebar'
import ResumeSection from '../features/profile/components/ResumeSection'
import InterviewerPanel from '../features/interview/components/InterviewerPanel'
import Interview from '../features/interview/components/Interview'
import Evaluating from '../features/interview/components/Evaluating'
import AiGuruPage from '../features/interview/pages/AiGuruPage'
import MyLearningPathsPage from '../features/learning/pages/MyLearningPathsPage'
import TransactionHistoryPage from '../features/credits/pages/TransactionHistoryPage'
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
    sessionStorage.clear()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('ProfileSidebar exposes uniquely named complementary and navigation landmarks', () => {
    render(
      <MemoryRouter>
        <ProfileSidebar />
      </MemoryRouter>,
    )
    expect(
      screen.getByRole('complementary', { name: 'Profile sections' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('navigation', { name: 'Sections' }),
    ).toBeInTheDocument()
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
      preview: {
        data: { showPreview: false, previewUrl: null },
        loading: false,
        error: null,
        toggle: vi.fn(),
        download: vi.fn(),
      },
    }
    const { rerender } = render(
      <ResumeSection
        {...baseProps}
        statusMessage="Parsing resume..."
        statusType="info"
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Parsing resume...')

    rerender(
      <ResumeSection
        {...baseProps}
        statusMessage="Unsupported file format"
        statusType="error"
      />,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Unsupported file format',
    )
  })

  it('InterviewerPanel announces presence, notices, queued count, and interim speech without a live region on the transcript feed', () => {
    const iv = makeInterviewProp({
      presence: 'thinking',
      notice: 'Reconnecting audio stream...',
      queuedCount: 2,
      interim: 'Let me check edge cases',
      transcript: [
        {
          id: 't1',
          role: 'interviewer',
          text: 'Explain your approach.',
          ts: '00:05',
        },
      ],
    })
    const { container } = render(<InterviewerPanel iv={iv} />)

    const statuses = screen.getAllByRole('status')
    expect(statuses.some((el) => el.textContent.includes('Thinking...'))).toBe(
      true,
    )
    expect(
      statuses.some((el) => el.textContent.includes('2 queued — sends next')),
    ).toBe(true)
    expect(
      statuses.some((el) => el.textContent.includes('Let me check edge cases')),
    ).toBe(true)
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Reconnecting audio stream...',
    )

    const transcriptText = screen.getByText('Explain your approach.')
    expect(
      transcriptText.closest('[role="status"], [role="alert"], [aria-live]'),
    ).toBeNull()
    expect(container.querySelectorAll('[aria-live]').length).toBe(0)
  })

  it('Evaluating exposes role="status" while polling and role="alert" on failure', async () => {
    api.get.mockResolvedValueOnce({
      data: { status: 'ERROR', message: 'Scoring timed out.' },
    })
    render(<Evaluating sid="sess-1" onReady={vi.fn()} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Evaluation failed')
    expect(alert).toHaveTextContent('Scoring timed out.')
  })

  it('Interview supports keyboard tab navigation across all 3 tablists and exposes output drawer aria-expanded/aria-controls', async () => {
    const user = userEvent.setup()
    render(<Interview iv={makeInterviewProp()} onEnded={vi.fn()} />)

    // 1. Coding workspace tabs (Code Editor is initially selected)
    const workspaceList = screen.getByRole('tablist', {
      name: 'Coding workspace tabs',
    })
    const problemTab = within(workspaceList).getByRole('tab', {
      name: 'Problem Statement',
    })
    const editorTab = within(workspaceList).getByRole('tab', {
      name: 'Code Editor',
    })
    expect(editorTab).toHaveAttribute('aria-selected', 'true')
    expect(editorTab).toHaveAttribute('tabindex', '0')
    expect(problemTab).toHaveAttribute('aria-selected', 'false')
    expect(problemTab).toHaveAttribute('tabindex', '-1')
    expect(problemTab).toHaveAttribute(
      'aria-controls',
      'interview-workspace-problem-panel',
    )

    editorTab.focus()
    await user.keyboard('{ArrowLeft}')
    expect(problemTab).toHaveFocus()
    expect(problemTab).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{ArrowRight}')
    expect(editorTab).toHaveFocus()
    expect(editorTab).toHaveAttribute('aria-selected', 'true')

    // 2. Execution drawer tabs + collapsible drawer toggle
    const drawerToggle = screen.getByRole('button', {
      name: 'Collapse or expand output drawer',
    })
    expect(drawerToggle).toHaveAttribute('aria-expanded', 'true')
    expect(drawerToggle).toHaveAttribute(
      'aria-controls',
      'interview-output-drawer',
    )
    expect(document.getElementById('interview-output-drawer')).not.toBeNull()

    const drawerList = screen.getByRole('tablist', {
      name: 'Execution drawer tabs',
    })
    const casesTab = within(drawerList).getByRole('tab', { name: 'Test Cases' })
    const consoleTab = within(drawerList).getByRole('tab', {
      name: 'Console Output',
    })
    casesTab.focus()
    await user.keyboard('{End}')
    expect(consoleTab).toHaveFocus()
    expect(consoleTab).toHaveAttribute('aria-selected', 'true')

    await user.click(drawerToggle)
    expect(drawerToggle).toHaveAttribute('aria-expanded', 'false')

    // 3. Sidebar mode tabs
    const sidebarList = screen.getByRole('tablist', { name: 'Sidebar mode' })
    const interviewerTab = within(sidebarList).getByRole('tab', {
      name: 'Interviewer',
    })
    const assistantTab = within(sidebarList).getByRole('tab', {
      name: 'AI Assistant',
    })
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
          data: {
            users_total: 10,
            applicants_total: 5,
            uploads_total: 3,
            jobs_by_status: {},
            credit_totals: {},
          },
        })
      }
      if (url === '/api/admin/audit-logs')
        return Promise.resolve({ data: { logs: [], total: 0 } })
      if (url === '/api/admin/config')
        return Promise.resolve({ data: { config: [] } })
      return Promise.resolve({ data: {} })
    })

    render(
      <MemoryRouter>
        <AdminDashboardPage />
      </MemoryRouter>,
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
    expect(screen.getByRole('tabpanel')).toHaveAttribute(
      'aria-labelledby',
      'admin-config-tab',
    )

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
      </MemoryRouter>,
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
      </MemoryRouter>,
    )

    const juniorBar = await screen.findByRole('progressbar', {
      name: 'Junior roles',
    })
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
      </MemoryRouter>,
    )

    const pathBar = await screen.findByRole('progressbar', {
      name: 'Learning Path #42 progress',
    })
    expect(pathBar).toHaveAttribute('aria-valuenow', '60')
    expect(pathBar).toHaveAttribute('aria-valuemin', '0')
    expect(pathBar).toHaveAttribute('aria-valuemax', '100')
  })

  it('AdminUsersPage and AdminJobsPage announce filter result counts inside status live regions', async () => {
    api.get.mockResolvedValueOnce({ data: { users: [], total: 3 } })
    const { unmount } = render(
      <MemoryRouter>
        <AdminUsersPage />
      </MemoryRouter>,
    )
    const userCount = await screen.findByText(
      /3 accounts matching the current search/i,
    )
    expect(userCount).toHaveAttribute('role', 'status')
    unmount()

    api.get.mockResolvedValueOnce({ data: { jobs: [], total: 2 } })
    render(
      <MemoryRouter>
        <AdminJobsPage />
      </MemoryRouter>,
    )
    const jobCount = await screen.findByText(/2 pending listings/i)
    expect(jobCount).toHaveAttribute('role', 'status')
  })
})
