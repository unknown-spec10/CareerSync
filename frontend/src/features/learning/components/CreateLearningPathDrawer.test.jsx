import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import CreateLearningPathDrawer from './CreateLearningPathDrawer'
import { invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'

const CREDITS_RESPONSE = {
  data: {
    current_credits: 60,
    limits: { max_daily_credits: 20 },
    usage_today: { credits: 0 },
    costs: { learning_path: 10 },
  },
}

function renderDrawer({ isOpen = true, onClose = vi.fn(), applicantId = 7 } = {}) {
  const utils = render(
    <MemoryRouter initialEntries={['/dashboard/learning-paths']}>
      <Routes>
        <Route
          path="/dashboard/learning-paths"
          element={
            <CreateLearningPathDrawer
              isOpen={isOpen}
              onClose={onClose}
              applicantId={applicantId}
            />
          }
        />
        <Route path="/jobs" element={<div>JOBS_PAGE</div>} />
        <Route path="/dashboard/learning-path/:pathId" element={<div>LEARNING_PATH_DETAIL</div>} />
      </Routes>
    </MemoryRouter>
  )

  const rerenderDrawer = (nextProps) =>
    utils.rerender(
      <MemoryRouter initialEntries={['/dashboard/learning-paths']}>
        <Routes>
          <Route
            path="/dashboard/learning-paths"
            element={
              <CreateLearningPathDrawer
                isOpen={nextProps.isOpen ?? isOpen}
                onClose={nextProps.onClose ?? onClose}
                applicantId={nextProps.applicantId ?? applicantId}
              />
            }
          />
          <Route path="/jobs" element={<div>JOBS_PAGE</div>} />
          <Route path="/dashboard/learning-path/:pathId" element={<div>LEARNING_PATH_DETAIL</div>} />
        </Routes>
      </MemoryRouter>
    )

  return { ...utils, onClose, rerenderDrawer }
}

describe('CreateLearningPathDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    invalidate(CACHE_KEYS.credits)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('links the empty Saved Job state to /jobs and closes the drawer on click', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/credits/balance') return Promise.resolve(CREDITS_RESPONSE)
      if (url === '/api/recommendations/7') {
        return Promise.resolve({ data: { recommended: [], more_matches: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    const onClose = vi.fn()
    const user = userEvent.setup()

    renderDrawer({ onClose })
    await user.click(screen.getByRole('tab', { name: /from a saved job/i }))

    const browseLink = await screen.findByRole('link', { name: /browse recommended jobs/i })
    expect(browseLink).toHaveAttribute('href', '/jobs')

    await user.click(browseLink)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('JOBS_PAGE')).toBeInTheDocument()
  })

  it('parses nested saved-job payloads, renders up to 3 missing skills plus count, and submits job.id', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/credits/balance') return Promise.resolve(CREDITS_RESPONSE)
      if (url === '/api/recommendations/7') {
        return Promise.resolve({
          data: {
            recommended: [
              {
                id: 901,
                job: {
                  id: 42,
                  title: 'Backend Engineer',
                  company: 'Acme Cloud',
                },
                missing_skills: ['System Design', 'Docker', 'Kubernetes', 'Redis'],
              },
            ],
            more_matches: [
              {
                id: 902,
                job: {
                  id: 55,
                  title: 'Data Platform Engineer',
                  company: 'Northstar Analytics',
                },
                missing_skills: ['Spark', 'Airflow'],
              },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValueOnce({ data: { path_id: 123, already_exists: false } })
    const user = userEvent.setup()

    renderDrawer()
    await user.click(screen.getByRole('tab', { name: /from a saved job/i }))

    const firstRadio = await screen.findByRole('radio', { name: /backend engineer/i })
    const firstCard = firstRadio.closest('label')
    expect(firstRadio).toBeChecked()
    expect(within(firstCard).getByText('Acme Cloud')).toBeInTheDocument()
    expect(within(firstCard).getByText('System Design')).toBeInTheDocument()
    expect(within(firstCard).getByText('Docker')).toBeInTheDocument()
    expect(within(firstCard).getByText('Kubernetes')).toBeInTheDocument()
    expect(within(firstCard).getByText('+1 more')).toBeInTheDocument()
    expect(within(firstCard).queryByText('Redis')).not.toBeInTheDocument()
    expect(screen.queryByText('Job #901')).not.toBeInTheDocument()

    const secondRadio = screen.getByRole('radio', { name: /data platform engineer/i })
    const secondCard = secondRadio.closest('label')
    expect(within(secondCard).getByText('Northstar Analytics')).toBeInTheDocument()
    expect(within(secondCard).getByText('Spark')).toBeInTheDocument()
    expect(within(secondCard).getByText('Airflow')).toBeInTheDocument()

    await user.click(secondRadio)
    expect(secondRadio).toBeChecked()

    await user.click(screen.getByRole('button', { name: /generate learning path/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/learning-paths/generate', {
        job_id: 55,
        idempotency_key: expect.any(String),
      })
    })
    expect(await screen.findByText('LEARNING_PATH_DETAIL')).toBeInTheDocument()
  })

  it('marks zero-gap saved jobs as already matched, skips them on auto-select, and disables submit when all are matched', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/credits/balance') return Promise.resolve(CREDITS_RESPONSE)
      if (url === '/api/recommendations/7') {
        return Promise.resolve({
          data: {
            recommended: [
              {
                id: 801,
                job: { id: 101, title: 'Frontend Developer', company: 'PixelWorks' },
                missing_skills: [],
              },
              {
                id: 802,
                job: { id: 102, title: 'Backend Engineer', company: 'Acme Cloud' },
                missing_skills: ['Docker'],
              },
            ],
            more_matches: [],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    const user = userEvent.setup()

    renderDrawer()
    await user.click(screen.getByRole('tab', { name: /from a saved job/i }))

    const matchedRadio = await screen.findByRole('radio', { name: /frontend developer/i })
    const matchedCard = matchedRadio.closest('label')
    expect(matchedRadio).toBeDisabled()
    expect(matchedRadio).not.toBeChecked()
    expect(within(matchedCard).getByText('All required skills matched')).toBeInTheDocument()

    // Auto-selects the first job with missing skills instead of the zero-gap job.
    const gapRadio = screen.getByRole('radio', { name: /backend engineer/i })
    expect(gapRadio).toBeChecked()

    await user.click(matchedRadio)
    expect(matchedRadio).not.toBeChecked()
    expect(gapRadio).toBeChecked()
  })

  it('disables Generate when every saved job has zero missing skills', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/credits/balance') return Promise.resolve(CREDITS_RESPONSE)
      if (url === '/api/recommendations/7') {
        return Promise.resolve({
          data: {
            recommended: [
              {
                id: 803,
                job: { id: 201, title: 'Frontend Developer', company: 'PixelWorks' },
                missing_skills: [],
              },
            ],
            more_matches: [],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    const user = userEvent.setup()

    renderDrawer()
    await user.click(screen.getByRole('tab', { name: /from a saved job/i }))

    const matchedCard = await screen.findByRole('radio', { name: /frontend developer/i })
    expect(matchedCard).toBeDisabled()
    expect(screen.getByRole('button', { name: /generate learning path/i })).toBeDisabled()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('labels the manual tab Role & Skills and offers all five canonical roles including General', async () => {
    api.get.mockResolvedValue(CREDITS_RESPONSE)
    api.post.mockResolvedValueOnce({ data: { path_id: 77, already_exists: false } })
    const user = userEvent.setup()

    renderDrawer()

    expect(screen.getByRole('tab', { name: 'Role & Skills' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: /custom role/i })).not.toBeInTheDocument()

    const roleGroup = screen.getByRole('group', { name: /target role/i })
    const canonicalRoles = [
      'Software Engineer',
      'Frontend Developer',
      'Backend Developer',
      'Data Scientist',
      'General',
    ]
    for (const role of canonicalRoles) {
      expect(within(roleGroup).getByRole('button', { name: role })).toBeInTheDocument()
    }

    await user.click(within(roleGroup).getByRole('button', { name: 'General' }))
    expect(screen.getByText('Suggested for General')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '+ Problem Solving' }))
    await user.click(screen.getByRole('button', { name: /generate learning path/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/learning-paths/generate', {
        target_role: 'General',
        experience_level: 'mid-level',
        focus_skills: ['Problem Solving'],
        idempotency_key: expect.any(String),
      })
    })
  })

  it('resets errors, skillInput, and idempotency_key when closed and reopened', async () => {
    api.get.mockResolvedValue(CREDITS_RESPONSE)
    api.post
      .mockRejectedValueOnce({
        response: { status: 402, data: { detail: 'Insufficient credits.' } },
      })
      .mockResolvedValueOnce({ data: { path_id: 88, already_exists: false } })
    const user = userEvent.setup()

    const { rerenderDrawer } = renderDrawer({ isOpen: true })

    const skillInput = screen.getByLabelText(/add a skill/i)
    await user.type(skillInput, 'SQL{Enter}')
    await user.type(skillInput, 'DraftSkill')
    await user.click(screen.getByRole('button', { name: /generate learning path/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/insufficient credits/i)
    expect(within(alert).getByRole('link', { name: /see plans/i })).toBeInTheDocument()
    const firstKey = api.post.mock.calls[0][1].idempotency_key

    // Close and reopen while keeping the component mounted (same as MyLearningPathsPage).
    rerenderDrawer({ isOpen: false })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    rerenderDrawer({ isOpen: true })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText(/add a skill/i)).toHaveValue('')

    await user.click(screen.getByRole('button', { name: /generate learning path/i }))
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2))

    const secondKey = api.post.mock.calls[1][1].idempotency_key
    expect(secondKey).not.toBe(firstKey)
  })

  it('reuses idempotency_key on direct retry and resets it when the user edits inputs', async () => {
    api.get.mockResolvedValue(CREDITS_RESPONSE)
    api.post
      .mockRejectedValueOnce({ response: { status: 500, data: { detail: 'Transient error' } } })
      .mockRejectedValueOnce({ response: { status: 500, data: { detail: 'Transient error' } } })
      .mockResolvedValueOnce({ data: { path_id: 91, already_exists: false } })
    const user = userEvent.setup()

    renderDrawer({ isOpen: true })

    await user.type(screen.getByLabelText(/add a skill/i), 'SQL{Enter}')
    await user.click(screen.getByRole('button', { name: /generate learning path/i }))
    await screen.findByRole('alert')
    const key1 = api.post.mock.calls[0][1].idempotency_key

    // Direct retry without editing reuses the same key.
    await user.click(screen.getByRole('button', { name: /generate learning path/i }))
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2))
    const key2 = api.post.mock.calls[1][1].idempotency_key
    expect(key2).toBe(key1)

    // Changing role clears the key so the next submit sends a fresh key.
    await user.click(screen.getByRole('button', { name: 'General' }))
    await user.click(screen.getByRole('button', { name: /generate learning path/i }))
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(3))
    const key3 = api.post.mock.calls[2][1].idempotency_key
    expect(key3).not.toBe(key1)
  })

  it('supports keyboard navigation, roving tabIndex, and panel linkage for Creation Mode tabs and native Saved jobs radios', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/credits/balance') return Promise.resolve(CREDITS_RESPONSE)
      if (url === '/api/recommendations/7') {
        return Promise.resolve({
          data: {
            recommended: [
              {
                id: 910,
                job: { id: 10, title: 'Backend Engineer', company: 'Acme Cloud' },
                missing_skills: ['Docker'],
              },
              {
                id: 911,
                job: { id: 11, title: 'Frontend Developer', company: 'PixelWorks' },
                missing_skills: [],
              },
              {
                id: 912,
                job: { id: 12, title: 'Platform Engineer', company: 'Northstar' },
                missing_skills: ['Kubernetes'],
              },
            ],
            more_matches: [],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    const user = userEvent.setup()

    renderDrawer()

    expect(screen.getByRole('tablist', { name: 'Creation Mode' })).toBeInTheDocument()
    const manualTab = screen.getByRole('tab', { name: 'Role & Skills' })
    const jobTab = screen.getByRole('tab', { name: 'From a Saved Job' })

    expect(manualTab).toHaveAttribute('aria-selected', 'true')
    expect(manualTab).toHaveAttribute('tabindex', '0')
    expect(manualTab).toHaveAttribute('aria-controls', 'create-learning-path-mode-manual-panel')
    expect(jobTab).toHaveAttribute('tabindex', '-1')

    const manualPanel = screen.getByRole('tabpanel')
    expect(manualPanel).toHaveAttribute('id', 'create-learning-path-mode-manual-panel')
    expect(manualPanel).toHaveAttribute('aria-labelledby', manualTab.getAttribute('id'))

    // ArrowRight moves focus and activates the Saved Job tab and panel.
    manualTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(jobTab).toHaveFocus()
    expect(jobTab).toHaveAttribute('aria-selected', 'true')
    expect(jobTab).toHaveAttribute('tabindex', '0')
    expect(manualTab).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'create-learning-path-mode-job-panel')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', jobTab.getAttribute('id'))

    // Wait for saved jobs native radio fieldset to render.
    const backendRadio = await screen.findByRole('radio', { name: /backend engineer/i })
    const matchedRadio = screen.getByRole('radio', { name: /frontend developer/i })
    const platformRadio = screen.getByRole('radio', { name: /platform engineer/i })

    const radioGroup = screen.getByRole('group', { name: 'Saved jobs' })
    expect(radioGroup.tagName).toBe('FIELDSET')
    expect(backendRadio.tagName).toBe('INPUT')
    expect(backendRadio).toHaveAttribute('type', 'radio')
    expect(matchedRadio).toBeDisabled()
    expect(backendRadio).toBeChecked()

    // ArrowDown skips the disabled matched job and selects Platform Engineer.
    backendRadio.focus()
    await user.keyboard('{ArrowDown}')
    expect(platformRadio).toHaveFocus()
    expect(platformRadio).toBeChecked()
    expect(matchedRadio).not.toBeChecked()

    // Tab exits the radio group in a single stop to the footer Generate button.
    await user.tab()
    expect(screen.getByRole('button', { name: /generate learning path/i })).toHaveFocus()

    // Home returns to Role & Skills tab when focused on jobTab.
    jobTab.focus()
    await user.keyboard('{Home}')
    expect(manualTab).toHaveFocus()
    expect(manualTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'create-learning-path-mode-manual-panel')

  })

  it('uses native <dialog class="app-drawer"> via showModal(), closes via close() on unmount, and blocks Escape/backdrop while submitting', async () => {
    const proto = window.HTMLDialogElement?.prototype
    const origShowModal = proto?.showModal
    const origClose = proto?.close
    const showModalSpy = vi.fn(function showModal() {
      this.setAttribute('open', '')
    })
    const closeSpy = vi.fn(function close() {
      if (!this.open) return
      this.open = false
      this.dispatchEvent(new Event('close'))
    })
    if (proto) {
      proto.showModal = showModalSpy
      proto.close = closeSpy
    }

    try {
      api.get.mockResolvedValue(CREDITS_RESPONSE)
      let resolvePost
      api.post.mockImplementationOnce(() => new Promise((res) => { resolvePost = res }))

      const onClose = vi.fn()
      const user = userEvent.setup()
      const { rerenderDrawer } = renderDrawer({ isOpen: true, onClose })

      const dialog = screen.getByRole('dialog', { name: 'Create Learning Path' })
      expect(dialog.tagName).toBe('DIALOG')
      expect(dialog).toHaveClass('app-drawer')
      expect(dialog).toHaveAttribute('closedby', 'any')
      expect(dialog).not.toHaveAttribute('aria-modal')
      expect(showModalSpy).toHaveBeenCalledTimes(1)

      // Start a generation request so submitting=true blocks all dismissal paths.
      await user.type(screen.getByLabelText(/add a skill/i), 'SQL{Enter}')
      await user.click(screen.getByRole('button', { name: /generate learning path/i }))

      await waitFor(() => expect(dialog).toHaveAttribute('closedby', 'none'))
      expect(screen.getByRole('button', { name: 'Close drawer' })).toBeDisabled()

      const cancelEvent = new Event('cancel', { cancelable: true })
      dialog.dispatchEvent(cancelEvent)
      expect(cancelEvent.defaultPrevented).toBe(true)

      await user.keyboard('{Escape}')
      await user.click(dialog)
      expect(onClose).not.toHaveBeenCalled()

      // Finish the request so the drawer closes and calls dialog.close() before unmounting.
      resolvePost({ data: { path_id: 144, already_exists: false } })
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))

      rerenderDrawer({ isOpen: false, onClose })
      expect(closeSpy).toHaveBeenCalled()
    } finally {
      if (proto) {
        if (origShowModal === undefined) delete proto.showModal
        else proto.showModal = origShowModal
        if (origClose === undefined) delete proto.close
        else proto.close = origClose
      }
    }
  })

  it('closes on Escape and backdrop click when idle in fallback mode', async () => {
    api.get.mockResolvedValue(CREDITS_RESPONSE)
    const onClose = vi.fn()
    const user = userEvent.setup()

    renderDrawer({ isOpen: true, onClose })
    const dialog = screen.getByRole('dialog', { name: 'Create Learning Path' })

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)

    await user.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
