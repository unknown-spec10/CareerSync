import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import Debrief from '../components/Debrief'
import Evaluating from '../components/Evaluating'

export default function InterviewResultsPage() {
  const { sessionId } = useParams()
  const navigate = useNavigate()
  const [debrief, setDebrief] = useState(null)
  const [title, setTitle] = useState('Live interview')
  const [learningBusy, setLearningBusy] = useState(false)
  const [learningError, setLearningError] = useState('')
  const [learningPathId, setLearningPathId] = useState(null)

  useEffect(() => {
    let alive = true
    void api
      .get('/api/live-interview/history')
      .then(({ data }) => {
        if (!alive || !Array.isArray(data)) return
        const row = data.find((r) => r.session_id === sessionId)
        if (row?.problem_title) setTitle(row.problem_title)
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
    try {
      const { data } = await api.post(`/api/interview/generate-learning-path/${sessionId}`)
      if (data?.path_id) setLearningPathId(data.path_id)
    } catch (err) {
      setLearningError(getApiError(err, 'Could not create your learning path yet.'))
    } finally {
      setLearningBusy(false)
    }
  }

  if (!debrief) {
    return <Evaluating sid={sessionId} onReady={onReady} />
  }

  // Actions per the stylized debrief design: AI Guru rides in the top pill
  // row; the closing row carries one filled primary (create/open path).
  const primaryActionClass =
    'inline-flex items-center justify-center gap-xs px-lg py-sm rounded-lg bg-primary text-white font-body text-body font-semibold hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-raised transition-opacity disabled:opacity-60'
  const topActions = (
    <Link
      to="/student/ai-guru"
      className="inline-flex items-center justify-center gap-xs px-3 py-1.5 rounded-full border border-hairline font-body text-caption text-ink-muted hover:text-ink hover:border-hairline-strong transition-colors"
    >
      AI Guru Profile
    </Link>
  )
  const footerActions = (
    <>
      {learningPathId ? (
        <Link to={`/dashboard/learning-path/${learningPathId}`} className={primaryActionClass}>
          Open Learning Path
        </Link>
      ) : (
        <button
          type="button"
          onClick={() => void createLearningPath()}
          disabled={learningBusy}
          className={primaryActionClass}
        >
          {learningBusy ? 'Creating…' : 'Create Learning Path'}
        </button>
      )}
      {learningError && (
        <span role="alert" className="w-full font-body text-body text-error">
          {learningError}
        </span>
      )}
    </>
  )

  return (
    <Debrief
      title={title}
      debrief={debrief}
      onNewMock={() => navigate('/dashboard/interview')}
      footerActions={footerActions}
      topActions={topActions}
    />
  )
}
