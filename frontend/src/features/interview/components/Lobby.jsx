import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight, Briefcase, ChevronRight, ClipboardCheck, Code2, Info, Mic, MessageSquare, PenLine,
  Play, Scale, Square, Volume2,
} from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError, parseCreditError } from '../../../shared/utils/apiError'
import EmptyState from '../../../shared/components/EmptyState'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import CreditLimitNotice from '../../../shared/components/CreditLimitNotice'
import Heading from '../../../shared/components/Heading'
import Modal from '../../../shared/components/Modal'
import StatusBadge from '../../../shared/components/StatusBadge'
import { LANGS } from '../utils/interviewConfig'
import { clearLiveSessionDraft } from '../hooks/useLiveInterview'

// The API's own vocabulary is not the student's: "ready" means graded (the
// debrief is up), not "about to start". Translate it here rather than teaching
// the lobby's readers a session-state enum.
const SESSION_STATE = {
  ready: { label: 'Debrief ready', tone: 'success' },
  evaluating: { label: 'Grading', tone: 'warning' },
  active: { label: 'In progress', tone: 'info' },
  paused: { label: 'Paused', tone: 'warning' },
  created: { label: 'Not started', tone: 'neutral' },
  abandoned: { label: 'Abandoned', tone: 'neutral' },
}

const MODES = [
  { id: 'coding', label: 'Coding', icon: Code2 },
  { id: 'discussion', label: 'System design & discussion', icon: PenLine },
  { id: 'behavioral', label: 'Behavioral (STAR)', icon: MessageSquare },
]

const EXPECTATIONS = {
  coding: [
    {
      icon: Scale,
      title: 'One problem, on its own clock',
      body: 'You choose the problem. Easy screens run 30 minutes, medium and hard 45.',
    },
    {
      icon: MessageSquare,
      title: 'Spoken, not typed',
      body: 'Talk through the approach — the interviewer probes your reasoning and offers a hint instead of letting you stall.',
    },
    {
      icon: Mic,
      title: 'A coach in the sidebar',
      body: 'Ask the copilot for hints; it never hands you the solution, and the interviewer can see every prompt you send.',
    },
    {
      icon: ClipboardCheck,
      title: 'A debrief worth acting on',
      body: 'Afterwards: rubric scores, the moments that moved them, and a study path. Grading runs when you open the debrief.',
    },
  ],
  discussion: [
    {
      icon: Scale,
      title: 'One scenario, on its own clock',
      body: 'A system to design or an incident to debug — forty-five minutes, no editor.',
    },
    {
      icon: MessageSquare,
      title: 'Spoken design',
      body: 'Scope it, sketch the architecture, then defend the trade-offs. The interviewer keeps drilling into one component at a time.',
    },
    {
      icon: PenLine,
      title: 'Notes, not code',
      body: 'You have both a scratchpad and an architecture whiteboard for requirements, components, and data flow. Both are saved to the interviewer’s notes and reviewed in your debrief.',
    },
    {
      icon: ClipboardCheck,
      title: 'A debrief worth acting on',
      body: 'Framing, architecture depth and trade-offs, plus a study path. Grading runs when you open the debrief.',
    },
  ],
  behavioral: [
    {
      icon: Scale,
      title: 'One story, on its own clock',
      body: '30-minute spoken behavioral round, no code editor.',
    },
    {
      icon: MessageSquare,
      title: 'STAR follow-up probing',
      body: 'Interviewer drills into your specific actions and measurable outcomes.',
    },
    {
      icon: PenLine,
      title: 'Structured scratchpad',
      body: 'Jot Situation, Task, Action, and Result notes saved to your debrief.',
    },
    {
      icon: ClipboardCheck,
      title: 'A debrief worth acting on',
      body: 'STAR structure, ownership, reflection, and communication rubric scores.',
    },
  ],
}

function MicMeter({ onTestVoice }) {
  const [micTest, setMicTest] = useState('idle')
  const [lit, setLit] = useState(0)
  const [db, setDb] = useState('-- dB')
  const streamRef = useRef(null)
  const ctxRef = useRef(null)
  const rafRef = useRef(0)
  const activeRef = useRef(false)

  const stopMeter = useCallback(() => {
    activeRef.current = false
    cancelAnimationFrame(rafRef.current)
    rafRef.current = 0
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    void ctxRef.current?.close().catch(() => {})
    ctxRef.current = null
    setMicTest('idle')
    setLit(0)
    setDb('-- dB')
  }, [])

  const startMeter = useCallback(async () => {
    if (activeRef.current) return
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicTest('unsupported')
      return
    }
    activeRef.current = true
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!activeRef.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      streamRef.current = stream
      const ctx = new AudioContext()
      ctxRef.current = ctx
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      ctx.createMediaStreamSource(stream).connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      setMicTest('live')
      const tick = () => {
        if (!activeRef.current) return
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (const v of samples) sum += v * v
        const rms = Math.sqrt(sum / samples.length)
        setLit(Math.round(Math.min(1, rms * 4) * 8))
        setDb(rms > 0.001 ? `${(20 * Math.log10(rms)).toFixed(0)} dB` : '-- dB')
        rafRef.current = requestAnimationFrame(tick)
      }
      rafRef.current = requestAnimationFrame(tick)
    } catch {
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
      void ctxRef.current?.close().catch(() => {})
      ctxRef.current = null
      if (!activeRef.current) return
      activeRef.current = false
      setMicTest('denied')
    }
  }, [])

  useEffect(() => () => stopMeter(), [stopMeter])

  const message =
    micTest === 'live'
      ? 'Mic active — say something'
      : micTest === 'denied'
        ? 'Microphone permission denied'
        : micTest === 'unsupported'
          ? 'Voice not supported in this browser'
          : 'Voice enabled — run a quick check'
  return (
    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
      <div className="flex items-center gap-3">
        <Mic className="h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
        <div className="flex h-4 flex-1 items-center gap-1" aria-hidden="true">
          {Array.from({ length: 8 }, (_, i) => (
            <span
              key={i}
              className={`h-full flex-1 rounded-pill transition-colors ${
                i < lit ? 'bg-primary-500' : 'bg-hairline'
              }`}
            />
          ))}
        </div>
        <span className="w-12 shrink-0 text-right font-mono text-caption tabular-nums text-ink-muted">{db}</span>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <p
          role={
            micTest === 'denied' || micTest === 'unsupported'
              ? 'alert'
              : micTest === 'live'
                ? 'status'
                : undefined
          }
          aria-live={micTest === 'denied' || micTest === 'unsupported' ? undefined : 'polite'}
          className="text-caption text-ink-muted"
        >
          {message}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={micTest === 'live' ? stopMeter : () => void startMeter()}
            className="app-btn-secondary app-btn-sm"
          >
            {micTest === 'live'
              ? <Square className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              : <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span>{micTest === 'live' ? 'Stop Test' : 'Test Mic'}</span>
          </button>
          <button type="button" onClick={onTestVoice} className="app-btn-secondary app-btn-sm">
            <Volume2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Test Voice</span>
          </button>
        </div>
      </div>
    </div>
  )
}

function roleSourceLabel(role) {
  if (!role) return ''
  if (role.source === 'job') return 'From the job you opened'
  if (role.source === 'resume') return 'Your resume targets this role'
  return 'Role you chose'
}

function formatSessionDate(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

export default function Lobby({
  iv,
  onJoin,
  jobId = null,
  initialRoleTitle = '',
  initialMode = null,
  initialProblemSlug = null,
  initialLanguage = null,
}) {
  const [language, setLanguage] = useState(initialLanguage || 'python')
  const [roleChoice, setRoleChoice] = useState(() =>
    jobId ? { jobId } : initialRoleTitle ? { roleTitle: initialRoleTitle } : {}
  )
  const [roleEditorOpen, setRoleEditorOpen] = useState(false)
  const [customRole, setCustomRole] = useState('')
  const [mode, setMode] = useState(initialMode || 'coding')
  const [selectedSlug, setSelectedSlug] = useState('')
  const [error, setError] = useState('')
  const [creditError, setCreditError] = useState(null)
  const [resumable, setResumable] = useState(null)
  const [resumableChecked, setResumableChecked] = useState(false)
  const [resumableCheckError, setResumableCheckError] = useState('')
  const [loadingProblems, setLoadingProblems] = useState(true)
  const [historyModalOpen, setHistoryModalOpen] = useState(false)
  const [historyModeFilter, setHistoryModeFilter] = useState('all')
  const [historyStatusFilter, setHistoryStatusFilter] = useState('all')
  const [abandonModalOpen, setAbandonModalOpen] = useState(false)
  const [abandoning, setAbandoning] = useState(false)
  const [abandonError, setAbandonError] = useState('')
  const [starting, setStarting] = useState(false)

  // A daily-cap block is tied to the current problem/mode/role/language choice.
  // Changing any of them clears the error so Start can be retried without a remount.
  useEffect(() => {
    setCreditError(null)
  }, [mode, selectedSlug, roleChoice, language])
  const startingRef = useRef(false)
  const abandoningRef = useRef(false)
  const preferredSlugRef = useRef(initialProblemSlug)

  const refreshResumable = useCallback(async () => {
    try {
      const state = await iv.refreshActive()
      setResumable(state && state.status !== 'none' ? state : null)
      setResumableCheckError('')
    } catch (err) {
      setResumable(null)
      setResumableCheckError(
        getApiError(err, 'Could not check for an in-progress interview. Please retry.')
      )
    } finally {
      setResumableChecked(true)
    }
  }, [iv])

  const applyRole = useCallback(
    async (next, { preferredMode = null, preferredSlug = null } = {}) => {
      setLoadingProblems(true)
      setRoleChoice(next)
      setRoleEditorOpen(false)
      preferredSlugRef.current = preferredSlug
      try {
        const data = await iv.loadProblems(next)
        const rankedList = Array.isArray(data?.ranked) ? data.ranked : []
        const matchedRow = preferredSlug
          ? rankedList.find((row) => row.id === preferredSlug) || null
          : null
        if (preferredSlug && !matchedRow) {
          preferredSlugRef.current = null
        }
        const nextMode =
          matchedRow?.mode || preferredMode || data?.recommended_mode || 'coding'
        setMode(nextMode)
        if (matchedRow) {
          setSelectedSlug(matchedRow.id)
        }
      } finally {
        setLoadingProblems(false)
      }
    },
    [iv]
  )

  useEffect(() => {
    if (initialLanguage) setLanguage(initialLanguage)
  }, [initialLanguage])

  useEffect(() => {
    const initialChoice = jobId
      ? { jobId }
      : initialRoleTitle
        ? { roleTitle: initialRoleTitle }
        : {}
    void refreshResumable()
    void applyRole(initialChoice, {
      preferredMode: initialMode,
      preferredSlug: initialProblemSlug,
    })
    void iv.refreshHistory()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, initialRoleTitle, initialMode, initialProblemSlug])

  const rankedForMode = useMemo(
    () => iv.ranked.filter((row) => row.mode === mode),
    [iv.ranked, mode]
  )
  const recommended = rankedForMode.find((row) => row.match_strength === 'role') || null

  // The preselection follows the role/mode, not the other way round: a manual
  // pick survives re-renders, but a new role or mode re-ranks the list.
  // A valid retry problem slug takes precedence once on initial load.
  useEffect(() => {
    if (!rankedForMode.length) {
      setSelectedSlug('')
      return
    }
    const preferred = preferredSlugRef.current
    if (preferred) {
      if (rankedForMode.some((row) => row.id === preferred)) {
        preferredSlugRef.current = null
        setSelectedSlug(preferred)
        return
      }
    }
    const top = recommended || rankedForMode[0]
    setSelectedSlug(top.id)
  }, [rankedForMode, recommended])

  const filteredHistory = useMemo(
    () =>
      iv.history.filter((row) => {
        const rowMode = row.mode || 'coding'
        if (historyModeFilter !== 'all' && rowMode !== historyModeFilter) return false
        if (historyStatusFilter !== 'all' && row.status !== historyStatusFilter) return false
        return true
      }),
    [iv.history, historyModeFilter, historyStatusFilter]
  )

  const selected = rankedForMode.find((row) => row.id === selectedSlug) || null
  const role = iv.role
  const isCoding = mode === 'coding'
  const hasBlockingResumable =
    resumable?.status === 'active' || resumable?.status === 'paused'
  const hasUnstartedResumable = resumable?.status === 'created'
  // Problem and history reads can fail together; show the shared failure once.
  const loadError = iv.problemsError || iv.historyError

  const openAbandonModal = () => {
    if (!hasBlockingResumable) return
    setAbandonError('')
    setAbandonModalOpen(true)
  }

  const closeAbandonModal = () => {
    if (abandoningRef.current || abandoning) return
    setAbandonError('')
    setAbandonModalOpen(false)
  }

  const onJoinClick = async () => {
    if (
      startingRef.current ||
      hasBlockingResumable ||
      !resumableChecked ||
      Boolean(resumableCheckError)
    ) {
      return
    }
    setError('')
    setCreditError(null)
    if (iv.needsProfile) {
      setError('Add your resume to set up your profile first.')
      return
    }
    const slug = selectedSlug || rankedForMode[0]?.id
    if (!slug) {
      setError('Choose a problem before starting.')
      return
    }
    startingRef.current = true
    setStarting(true)
    try {
      const created = await iv.join({
        problemSlug: slug,
        language,
        jobId: roleChoice?.jobId || null,
        // A role shown in the lobby is the role the session is created for;
        // its skills keep the resume-derived ranking accurate server-side.
        roleTitle: roleChoice?.jobId ? '' : (role?.title || ''),
        roleSkills: roleChoice?.jobId ? [] : (role?.skills || []),
      })
      if (created?.status === 'active' || created?.status === 'paused') {
        // The server silently reuses an existing active/paused session. Do not
        // bypass the explicit Resume/Abandon choice: refresh the banner instead.
        await refreshResumable()
        return
      }
      onJoin?.(created.session_id)
    } catch (err) {
      const parsedCreditError = parseCreditError(err, 'Could not start the interview. Please try again.')
      setCreditError(parsedCreditError)
      setError(
        parsedCreditError
          ? parsedCreditError.message
          : getApiError(err, 'Could not start the interview. Please try again.')
      )
    } finally {
      startingRef.current = false
      setStarting(false)
    }
  }

  const onConfirmAbandon = async () => {
    if (!hasBlockingResumable || !resumable?.session_id || abandoningRef.current) return
    abandoningRef.current = true
    setAbandoning(true)
    setAbandonError('')
    const sid = resumable.session_id
    try {
      await api.post(`/api/live-interview/${sid}/abandon`)
      clearLiveSessionDraft(sid)
      setAbandonModalOpen(false)
      await refreshResumable()
      void iv.refreshHistory()
    } catch (err) {
      const status = err?.response?.status ?? err?.status ?? null
      if (status === 404 || status === 409) {
        // The session already changed elsewhere (completed/abandoned). Close
        // this stale confirmation and re-sync the banner instead of leaving a
        // Retry button pointed at nothing.
        setAbandonModalOpen(false)
        setAbandonError('')
        await refreshResumable()
        void iv.refreshHistory()
        return
      }
      setAbandonError(
        getApiError(err, 'Could not abandon the interview session. Please try again.')
      )
    } finally {
      abandoningRef.current = false
      setAbandoning(false)
    }
  }

  const rolePicker = roleEditorOpen ? (
    <div className="mt-3 rounded-card border border-hairline bg-surface-sunken p-4">
      <p className="text-caption font-semibold text-ink">Practise for a different role</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select
          aria-label="Role"
          value=""
          onChange={(event) => {
            const value = event.target.value
            if (!value) return
            if (value === 'resume') void applyRole({})
            else if (value === 'custom') setCustomRole('')
            else void applyRole({ roleTitle: value })
          }}
          className="app-input-sm w-full sm:max-w-xs"
        >
          <option value="">Choose a role…</option>
          <option value="resume">My resume target role</option>
          {(iv.roles || []).map((entry) => (
            <option key={entry.name} value={entry.name}>{entry.name}</option>
          ))}
        </select>
        <div className="flex w-full items-center gap-2">
          <input
            aria-label="Custom role"
            value={customRole}
            onChange={(event) => setCustomRole(event.target.value)}
            placeholder="Or type a role, e.g. Payments Engineer"
            className="app-input-sm flex-1"
          />
          <button
            type="button"
            className="app-btn-secondary app-btn-sm"
            onClick={() => {
              const title = customRole.trim()
              if (title) void applyRole({ roleTitle: title })
            }}
            disabled={!customRole.trim()}
          >
            Use role
          </button>
        </div>
      </div>
    </div>
  ) : null

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 text-ink">
      <header className="mb-8 border-b border-hairline pb-6">
        <p className="eyebrow mb-2">Practice</p>
        <h1 className="app-page-title flex items-center gap-3">
          <Mic className="text-primary-600 dark:text-primary-400" size={28} aria-hidden="true" />
          Live interview
        </h1>
        <p className="app-page-subtitle">
          Pick the role you are interviewing for, then rehearse it: coding, system design, or
          behavioral (STAR) rounds with real-time follow-ups. Same interviewer, same debrief.
        </p>
      </header>

      {loadError && (
        <ErrorNotice
          className="mb-6"
          title="Interview setup unavailable"
          message={loadError}
          onRetry={() => {
            void applyRole(roleChoice)
            void iv.refreshHistory()
          }}
        />
      )}

      {resumable && (
        hasUnstartedResumable ? (
          <div
            role="status"
            className="mb-6 flex flex-col justify-between gap-4 rounded-card border border-primary-500/30 bg-primary-500/10 p-4 sm:flex-row sm:items-center"
          >
            <div className="space-y-1">
              <p className="flex items-center gap-2 text-body font-semibold text-ink">
                <Info
                  className="h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400"
                  aria-hidden="true"
                />
                <span>
                  Paid session ready
                  {resumable.problem?.title ? `: ${resumable.problem.title}` : ''}
                  {resumable.role?.title ? ` · ${resumable.role.title}` : ''}
                  {resumable.mode === 'discussion'
                    ? ' · System design'
                    : resumable.mode === 'behavioral'
                      ? ' · Behavioral (STAR)'
                      : ' · Coding'}
                  {' (not started yet)'}
                </span>
              </p>
              <p className="pl-6 text-caption text-ink-muted">
                Your 10-credit session has not started yet. Resume it now, or pick any role or
                problem below to reuse it at no extra cost.
              </p>
            </div>
            <div className="shrink-0 pl-6 sm:pl-0">
              <Link
                to={`/dashboard/interview/${resumable.session_id}`}
                className="app-btn-primary app-btn-sm"
              >
                Resume interview
                <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </Link>
            </div>
          </div>
        ) : (
          <div role="status" className="mb-6 rounded-card border border-warning/30 bg-warning/10 p-4">
            <p className="text-body font-semibold text-ink">
              You have an interview in progress
              {resumable.problem?.title ? `: ${resumable.problem.title}` : ''}
              {resumable.role?.title ? ` · ${resumable.role.title}` : ''}
              {resumable.mode === 'discussion'
                ? ' · System design'
                : resumable.mode === 'behavioral'
                  ? ' · Behavioral (STAR)'
                  : ' · Coding'}
              {resumable.status === 'paused' ? ' (paused)' : ''}
              .
            </p>
            <p className="mt-1 text-caption text-ink-muted">
              Abandoning applies to the session you already paid for: the 10 credits are not
              refunded.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Link
                to={`/dashboard/interview/${resumable.session_id}`}
                className="app-btn-primary app-btn-sm"
              >
                Resume interview
                <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </Link>
              <button
                type="button"
                onClick={openAbandonModal}
                className="app-btn-secondary app-btn-sm"
              >
                Abandon &amp; start new
              </button>
            </div>
          </div>
        )
      )}

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] xl:items-start">
        <section aria-labelledby="setup-heading" className="surface-card p-6 md:p-8">
          <Heading level={2} id="setup-heading" className="sr-only">
            Interview setup
          </Heading>
          {/* 1. Role */}
          <div className="mb-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="app-label">Role</p>
                {iv.needsProfile ? (
                  <p className="mt-1 text-body text-ink-muted">
                    No profile yet — add your resume to choose a role.
                  </p>
                ) : role ? (
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-body text-ink">
                    <Briefcase className="h-4 w-4 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                    <span className="font-semibold">{role.title}</span>
                    {role.company ? <span className="text-ink-muted">· {role.company}</span> : null}
                    <span className="text-caption text-ink-subtle">({roleSourceLabel(role)})</span>
                  </p>
                ) : (
                  <p className="mt-1 text-body text-ink-muted">
                    No role selected — you are practising the general set.
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setRoleEditorOpen((open) => !open)}
                className="app-btn-secondary app-btn-sm"
                aria-expanded={roleEditorOpen}
              >
                {role ? 'Change role' : 'Choose a role'}
              </button>
            </div>
            {rolePicker}
          </div>

          {/* 2. Mode */}
          <div className="mb-6">
            <p className="app-label">Interview type</p>
            <div className="mt-1 flex flex-wrap gap-2">
              {MODES.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={mode === id}
                  onClick={() => setMode(id)}
                  className={`inline-flex items-center gap-2 rounded-card border px-4 py-2 text-caption font-semibold transition-colors ${
                    mode === id
                      ? 'border-primary-500 bg-primary-500/10 text-primary-700 dark:text-primary-300'
                      : 'border-hairline bg-surface-raised text-ink-muted hover:text-ink'
                  }`}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                  {label}
                  {iv.recommendedMode === id ? (
                    <span
                      className={`text-[10px] uppercase tracking-[0.1em] ${
                        mode === id ? 'text-primary-700 dark:text-primary-300' : 'text-ink-muted'
                      }`}
                    >
                      suggested
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          </div>

          {/* 3. Recommendation */}
          <div className="mb-6">
            <p className="app-label">{!isCoding ? 'Recommended scenario' : 'Recommended problem'}</p>
            {iv.needsProfile ? (
              <div className="mt-2 rounded-card border border-hairline bg-surface-sunken p-4">
                <p className="text-body font-semibold text-ink">Add your resume to start</p>
                <p className="mt-1 text-caption text-ink-muted">
                  Your resume creates the profile the question bank is matched against. Upload it
                  and the recommended {!isCoding ? 'scenarios' : 'problems'} appear here.
                </p>
                <Link to="/student/profile" className="app-btn-secondary app-btn-sm mt-3">
                  Go to profile
                </Link>
              </div>
            ) : loadingProblems ? (
              <div className="mt-2 h-24 animate-pulse rounded-card border border-hairline bg-surface-sunken" />
            ) : iv.problemsError ? (
              <p className="mt-2 text-caption text-ink-muted">
                The {!isCoding ? 'scenario' : 'problem'} list could not be loaded. Use Retry above.
              </p>
            ) : selected ? (
              <div className="mt-2 rounded-card border border-primary-500/30 bg-primary-500/5 p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-body font-semibold text-ink">{selected.title}</p>
                  <p className="text-caption text-ink-muted">
                    {selected.difficulty} · {Math.round(selected.duration_sec / 60)} min
                  </p>
                </div>
                <p className="mt-1 text-caption text-ink-muted">{selected.why}</p>
                {!recommended && role ? (
                  <p className="mt-2 text-caption text-ink-subtle">
                    Nothing in the bank carries this role’s stack tags, so this is from the
                    general set rather than a made-up match.
                  </p>
                ) : null}
              </div>
            ) : (
              <p className="mt-2 text-caption text-ink-muted">The bank is empty for this mode.</p>
            )}

            {rankedForMode.length > 0 && (
              <details className="mt-3">
                <summary className="cursor-pointer text-caption font-semibold text-ink-muted">
                  Other {!isCoding ? 'scenarios' : 'problems'} ({rankedForMode.length})
                </summary>
                <ul className="mt-2 flex flex-col divide-y divide-hairline rounded-card border border-hairline">
                  {rankedForMode.map((row) => (
                    <li key={row.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedSlug(row.id)}
                        aria-pressed={row.id === selectedSlug}
                        className={`flex w-full flex-wrap items-baseline justify-between gap-2 px-4 py-2 text-left text-caption transition-colors hover:bg-surface-sunken ${
                          row.id === selectedSlug ? 'font-semibold text-ink' : 'text-ink-muted'
                        }`}
                      >
                        <span>{row.title}</span>
                        <span className="tabular-nums">
                          {row.difficulty} · {Math.round(row.duration_sec / 60)} min
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>

          {/* 4. Setup */}
          <div className="mb-6">
            {isCoding && (
              <label className="mb-4 flex flex-col gap-1.5">
                <span className="app-label">Language</span>
                <select
                  aria-label="Programming language"
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  className="app-input-sm w-full sm:max-w-xs"
                >
                  {LANGS.map((l) => (
                    <option key={l.value} value={l.value}>{l.label}</option>
                  ))}
                </select>
              </label>
            )}
            <MicMeter onTestVoice={iv.testVoice} />
          </div>

          {isCoding && !iv.executionEnabled && iv.problems.length > 0 && (
            <p className="mb-4 text-caption text-ink-subtle">
              Code execution is not available in this demo yet — the interview runs without a Run
              button.
            </p>
          )}

          {creditError ? (
            <CreditLimitNotice className="mb-4" error={creditError} />
          ) : error ? (
            <ErrorNotice className="mb-4" message={error} />
          ) : null}

          <div className="border-t border-hairline pt-6">
            {hasBlockingResumable ? (
              <div className="flex flex-col gap-3">
                <p className="text-body text-ink-muted">
                  Finish or abandon your {resumable.status === 'paused' ? 'paused' : 'active'}{' '}
                  <span className="font-semibold text-ink">
                    {resumable.problem?.title || 'in-progress'}
                  </span>{' '}
                  session before starting{' '}
                  {selected?.title && selected.title !== resumable.problem?.title ? (
                    <span className="font-semibold text-ink">{selected.title}</span>
                  ) : (
                    'a new interview'
                  )}
                  .
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <Link
                    to={`/dashboard/interview/${resumable.session_id}`}
                    className="app-btn-primary"
                  >
                    {resumable.problem?.title
                      ? `Resume ${resumable.problem.title}`
                      : 'Resume interview'}
                    <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                  </Link>
                  <button
                    type="button"
                    onClick={openAbandonModal}
                    className="app-btn-secondary"
                  >
                    Abandon &amp; start new
                  </button>
                </div>
                <p className="text-caption text-ink-muted">
                  10 credits apply to a new session.
                </p>
              </div>
            ) : resumableCheckError ? (
              <div className="flex flex-col gap-3">
                {resumableCheckError !== loadError && (
                  <ErrorNotice message={resumableCheckError} />
                )}
                <div>
                  <button
                    type="button"
                    onClick={() => void refreshResumable()}
                    className="app-btn-secondary"
                  >
                    Retry status check
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-4">
                <button
                  type="button"
                  onClick={() => void onJoinClick()}
                  className="app-btn-primary"
                  disabled={
                    iv.needsProfile ||
                    starting ||
                    !resumableChecked ||
                    creditError?.reason === 'daily_limit_reached'
                  }
                  aria-busy={starting || undefined}
                >
                  {starting ? (
                    'Starting...'
                  ) : (
                    <>
                      Start the interview
                      <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                    </>
                  )}
                </button>
                <p className="text-caption text-ink-muted">
                  {creditError?.reason === 'daily_limit_reached'
                    ? 'Available again after daily reset.'
                    : iv.needsProfile
                      ? 'The interview bank unlocks once your profile exists.'
                      : hasUnstartedResumable
                        ? '0 extra credits — reuses your unstarted paid session (turns and coach prompts are free).'
                        : '10 credits, charged once — turns and coach prompts are free.'}
                </p>
              </div>
            )}
          </div>
        </section>

        <aside className="flex flex-col gap-6">
          <section aria-labelledby="history-heading" className="surface-card p-6">
            <div className="mb-4 flex items-center justify-between gap-3">
              <h2 id="history-heading" className="app-section-title">Recent interviews</h2>
              <div className="flex items-center gap-3">
                {iv.history.length > 0 && (
                  <span className="text-caption tabular-nums text-ink-subtle">
                    {iv.history.length === 1 ? '1 session' : `${iv.history.length} sessions`}
                  </span>
                )}
                {iv.history.length > 5 && (
                  <button
                    type="button"
                    onClick={() => setHistoryModalOpen(true)}
                    className="text-caption font-semibold text-primary-600 hover:underline dark:text-primary-400"
                  >
                    View all ({iv.history.length})
                  </button>
                )}
              </div>
            </div>
            {iv.historyError ? (
              <p className="text-caption text-ink-muted">
                Recent interviews could not be loaded. Use Retry above.
              </p>
            ) : iv.history.length === 0 ? (
              <EmptyState
                title="No interviews yet"
                description="Your first round will appear here with its score and debrief."
                className="flex flex-col items-start px-0 py-2 text-left"
              />
            ) : (
              <ul className="flex flex-col divide-y divide-hairline">
                {iv.history.slice(0, 5).map((row) => {
                  const state = SESSION_STATE[row.status] || { label: row.status, tone: 'neutral' }
                  const isResumable =
                    row.status === 'active' || row.status === 'created' || row.status === 'paused'
                  const isAbandoned = row.status === 'abandoned'

                  if (isAbandoned) {
                    return (
                      <li key={row.session_id} className="py-3 first:pt-0 last:pb-0">
                        <div className="flex items-center justify-between gap-3">
                          <span className="min-w-0 text-body text-ink-subtle">
                            <span className="block truncate">{row.problem_title}</span>
                            {row.role_title ? (
                              <span className="mt-0.5 block truncate text-caption text-ink-subtle">
                                {row.role_title}
                              </span>
                            ) : null}
                          </span>
                          <span className="flex shrink-0 items-center gap-2">
                            <StatusBadge size="xs" tone={state.tone} label={state.label} />
                          </span>
                        </div>
                      </li>
                    )
                  }

                  if (isResumable) {
                    return (
                      <li key={row.session_id} className="py-3 first:pt-0 last:pb-0">
                        <Link
                          to={`/dashboard/interview/${row.session_id}`}
                          className="group flex items-center justify-between gap-3"
                        >
                          <span className="min-w-0 text-body text-ink group-hover:text-primary-600 dark:group-hover:text-primary-400">
                            <span className="block truncate">{row.problem_title}</span>
                            {row.role_title ? (
                              <span className="mt-0.5 block truncate text-caption text-ink-subtle">
                                {row.role_title}
                              </span>
                            ) : null}
                          </span>
                          <span className="flex shrink-0 items-center gap-2.5">
                            <StatusBadge size="xs" tone={state.tone} label={state.label} />
                            <span className="inline-flex items-center gap-1 text-caption font-semibold text-primary-600 group-hover:underline dark:text-primary-400">
                              Resume
                              <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            </span>
                          </span>
                        </Link>
                      </li>
                    )
                  }

                  return (
                    <li key={row.session_id} className="py-3 first:pt-0 last:pb-0">
                      <Link
                        to={`/dashboard/interview/results/${row.session_id}`}
                        className="group flex items-center justify-between gap-3"
                      >
                        <span className="min-w-0 text-body text-ink group-hover:text-primary-600 dark:group-hover:text-primary-400">
                          <span className="block truncate">{row.problem_title}</span>
                          {row.role_title ? (
                            <span className="mt-0.5 block truncate text-caption text-ink-subtle">
                              {row.role_title}
                            </span>
                          ) : null}
                        </span>
                        <span className="flex shrink-0 items-center gap-2">
                          {row.overall_score != null && (
                            <span className="text-caption font-semibold tabular-nums text-ink">
                              {Math.round(row.overall_score * 100)}%
                            </span>
                          )}
                          <StatusBadge size="xs" tone={state.tone} label={state.label} />
                          <ChevronRight
                            className="h-4 w-4 shrink-0 text-ink-subtle transition-colors group-hover:text-ink"
                            aria-hidden="true"
                          />
                        </span>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <section aria-labelledby="expect-heading" className="surface-card p-6">
            <h2 id="expect-heading" className="app-section-title mb-4">What to expect</h2>
            <ul className="flex flex-col gap-4">
              {(EXPECTATIONS[mode] || EXPECTATIONS.coding).map(({ icon: Icon, title, body }) => (
                <li key={title} className="flex items-start gap-3">
                  <Icon
                    className="mt-0.5 h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="text-caption font-semibold text-ink">{title}</p>
                    <p className="mt-0.5 text-caption text-ink-muted">{body}</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>

      <Modal
        isOpen={historyModalOpen}
        onClose={() => setHistoryModalOpen(false)}
        title="All interviews"
        size="lg"
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by mode"
              value={historyModeFilter}
              onChange={(event) => setHistoryModeFilter(event.target.value)}
              className="app-input-sm w-auto"
            >
              <option value="all">All modes</option>
              <option value="coding">Coding</option>
              <option value="discussion">System design &amp; discussion</option>
              <option value="behavioral">Behavioral (STAR)</option>
            </select>
            <select
              aria-label="Filter by status"
              value={historyStatusFilter}
              onChange={(event) => setHistoryStatusFilter(event.target.value)}
              className="app-input-sm w-auto"
            >
              <option value="all">All statuses</option>
              {Object.entries(SESSION_STATE).map(([key, info]) => (
                <option key={key} value={key}>{info.label}</option>
              ))}
            </select>
          </div>
          <span className="text-caption text-ink-muted tabular-nums">
            Showing {filteredHistory.length} of {iv.history.length}
          </span>
        </div>

        {filteredHistory.length === 0 ? (
          <p className="py-6 text-center text-body text-ink-muted">
            No interviews match the selected filters.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-hairline">
            {filteredHistory.map((row) => {
              const state = SESSION_STATE[row.status] || { label: row.status, tone: 'neutral' }
              const dateLabel = formatSessionDate(row.completed_at || row.created_at)
              const modeLabel =
                row.mode === 'discussion'
                  ? 'Discussion'
                  : row.mode === 'behavioral'
                    ? 'Behavioral (STAR)'
                    : 'Coding'
              const isResumable =
                row.status === 'active' || row.status === 'created' || row.status === 'paused'
              const isAbandoned = row.status === 'abandoned'

              if (isAbandoned) {
                return (
                  <li key={row.session_id} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-3">
                      <span className="min-w-0 text-body text-ink-subtle">
                        <span className="font-medium">{row.problem_title}</span>
                        <span className="mt-0.5 block text-caption text-ink-subtle">
                          {[modeLabel, row.role_title, dateLabel].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        <StatusBadge size="xs" tone={state.tone} label={state.label} />
                      </span>
                    </div>
                  </li>
                )
              }

              if (isResumable) {
                return (
                  <li key={row.session_id} className="py-3 first:pt-0 last:pb-0">
                    <Link
                      to={`/dashboard/interview/${row.session_id}`}
                      onClick={() => setHistoryModalOpen(false)}
                      className="group flex items-start justify-between gap-3"
                    >
                      <span className="min-w-0 text-body text-ink group-hover:text-primary-600 dark:group-hover:text-primary-400">
                        <span className="font-medium">{row.problem_title}</span>
                        <span className="mt-0.5 block text-caption text-ink-subtle">
                          {[modeLabel, row.role_title, dateLabel].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2.5">
                        <StatusBadge size="xs" tone={state.tone} label={state.label} />
                        <span className="inline-flex items-center gap-1 text-caption font-semibold text-primary-600 group-hover:underline dark:text-primary-400">
                          Resume
                          <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        </span>
                      </span>
                    </Link>
                  </li>
                )
              }

              return (
                <li key={row.session_id} className="py-3 first:pt-0 last:pb-0">
                  <Link
                    to={`/dashboard/interview/results/${row.session_id}`}
                    onClick={() => setHistoryModalOpen(false)}
                    className="group flex items-start justify-between gap-3"
                  >
                    <span className="min-w-0 text-body text-ink group-hover:text-primary-600 dark:group-hover:text-primary-400">
                      <span className="font-medium">{row.problem_title}</span>
                      <span className="mt-0.5 block text-caption text-ink-subtle">
                        {[modeLabel, row.role_title, dateLabel].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {row.overall_score != null && (
                        <span className="text-caption font-semibold tabular-nums text-ink">
                          {Math.round(row.overall_score * 100)}%
                        </span>
                      )}
                      <StatusBadge size="xs" tone={state.tone} label={state.label} />
                    </span>
                  </Link>
                </li>
              )
            })}
          </ul>
        )}
      </Modal>

      <Modal
        isOpen={abandonModalOpen && hasBlockingResumable}
        onClose={closeAbandonModal}
        title="Abandon interview?"
        size="sm"
        closeOnOverlayClick={!abandoning}
        closeOnEscape={!abandoning}
        footer={
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={abandoning}
              onClick={closeAbandonModal}
              className="app-btn-secondary app-btn-sm"
            >
              Keep session
            </button>
            <button
              type="button"
              disabled={abandoning}
              onClick={() => void onConfirmAbandon()}
              className="inline-flex items-center justify-center rounded-card bg-error px-3 py-1.5 text-caption font-semibold text-white hover:opacity-90 transition-opacity disabled:opacity-60"
            >
              {abandoning ? 'Abandoning…' : 'Abandon session'}
            </button>
          </div>
        }
      >
        <p className="text-body text-ink-muted text-pretty">
          Discarding{' '}
          <span className="font-semibold text-ink">
            {resumable?.problem?.title || 'this interview'}
          </span>{' '}
          is permanent and cannot be undone. The 10 credits charged when this session was created
          are non-refundable.
        </p>
        {abandonError && <ErrorNotice className="mt-4" message={abandonError} />}
      </Modal>
    </div>
  )
}
