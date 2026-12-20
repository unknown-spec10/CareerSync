import { useCallback, useEffect, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import api from '../../../shared/api/api'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import { invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { getApiError } from '../../../shared/utils/apiError'
import Debrief from '../components/Debrief'
import Evaluating from '../components/Evaluating'

export default function InterviewResultsPage() {
  const { sessionId } = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const routeMode = typeof location.state?.mode === 'string' ? location.state.mode : null
  const [debrief, setDebrief] = useState(null)
  const [title, setTitle] = useState('Live interview')
  const [historyProblemId, setHistoryProblemId] = useState('')
  const [historyMode, setHistoryMode] = useState(null)
  const [learningBusy, setLearningBusy] = useState(false)
  const [learningError, setLearningError] = useState('')
  const [learningCreditError, setLearningCreditError] = useState(false)
  const [learningPathId, setLearningPathId] = useState(null)

  useEffect(() => {
    let alive = true
    setHistoryMode(null)
    void api
      .get('/api/live-interview/history')
      .then(({ data }) => {
        if (!alive || !Array.isArray(data)) return
        const row = data.find((r) => r.session_id === sessionId)
        if (row?.problem_title) setTitle(row.problem_title)
        if (row?.problem_id) setHistoryProblemId(row.problem_id)
        if (row?.mode) setHistoryMode(row.mode)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [sessionId])

  // If this session already paid for a path, say so up front: the CTA renders
  // "Open" instead of inviting a second (doomed) generation. Read-only probe —
  // page load must never trigger or charge a generation.
  useEffect(() => {
    let alive = true
    void api
      .get(`/api/learning-paths/by-session/${sessionId}`)
      .then(({ data }) => {
        if (alive && data?.path_id) setLearningPathId(data.path_id)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [sessionId])

  const onReady = useCallback((d) => setDebrief(d), [])

  const createLearningPath = async () => {
    setLearningBusy(true)
    setLearningError('')
    setLearningCreditError(false)
    try {
      const { data } = await api.post(`/api/interview/generate-learning-path/${sessionId}`)
      invalidate(CACHE_KEYS.credits)
      if (data?.path_id) setLearningPathId(data.path_id)
    } catch (err) {
      const status = err?.response?.status ?? err?.status ?? null
      setLearningCreditError(status === 402)
      setLearningError(getApiError(err, 'Could not create your learning path yet.'))
    } finally {
      setLearningBusy(false)
    }
  }

  const sessionMode = historyMode || routeMode || null

  if (!debrief) {
    return <Evaluating sid={sessionId} mode={sessionMode} onReady={onReady} />
  }

  // All debrief actions live in one header row: Download and AI Guru as
  // secondary small buttons, the learning path as the single primary.
  const targetRole = debrief.role?.title || ''
  const topActions = (
    <>
      <Link to="/student/ai-guru" className="app-btn-secondary app-btn-sm">
        AI Guru Profile
      </Link>
      {learningPathId ? (
        <Link to={`/dashboard/learning-path/${learningPathId}`} className="app-btn-primary app-btn-sm">
          Open Learning Path
        </Link>
      ) : (
        <div className="inline-flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void createLearningPath()}
            disabled={learningBusy}
            className="app-btn-primary app-btn-sm"
          >
            {learningBusy
              ? 'Creating…'
              : targetRole ? `Create path for ${targetRole}` : 'Create Learning Path'}
          </button>
          <span className="text-caption tabular-nums text-ink-subtle">10 credits</span>
        </div>
      )}
      {learningError && (
        <ErrorNotice
          className="w-full"
          message={learningError}
          action={learningCreditError ? { to: '/dashboard/upgrade', label: 'See plans' } : undefined}
        />
      )}
    </>
  )

  const resolvedTitle = debrief.problem?.title || title
  const resolvedMode = debrief.mode || debrief.problem?.mode || 'coding'
  const problemId = debrief.problem?.id || historyProblemId

  const handleRetry = problemId
    ? () => {
        const params = new URLSearchParams()
        params.set('problem', problemId)
        params.set('mode', resolvedMode)
        if (
          resolvedMode === 'coding' &&
          ['python', 'javascript', 'cpp'].includes(debrief.language)
        ) {
          params.set('lang', debrief.language)
        }
        if (debrief.role?.job_id) {
          params.set('job', String(debrief.role.job_id))
        } else if (debrief.role?.title) {
          params.set('role', debrief.role.title)
        }
        navigate(`/dashboard/interview?${params.toString()}`)
      }
    : undefined

  return (
    <Debrief
      title={resolvedTitle}
      debrief={debrief}
      mode={resolvedMode}
      role={debrief.role || null}
      onRetry={handleRetry}
      onNewMock={() => navigate('/dashboard/interview')}
      topActions={topActions}
    />
  )
}
