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

  const footerActions = (
    <>
      {learningPathId ? (
        <Link
          to={`/dashboard/learning-path/${learningPathId}`}
          className="inline-flex items-center justify-center gap-xs px-md py-sm rounded bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors"
        >
          Open Learning Path
        </Link>
      ) : (
        <button
          type="button"
          onClick={() => void createLearningPath()}
          disabled={learningBusy}
          className="inline-flex items-center justify-center gap-xs px-md py-sm rounded bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors disabled:opacity-60"
        >
          {learningBusy ? 'Creating…' : 'Create Learning Path'}
        </button>
      )}
      <Link
        to="/student/ai-guru"
        className="inline-flex items-center justify-center gap-xs px-md py-sm rounded bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors"
      >
        AI Guru Profile
      </Link>
      {learningError && (
        <span role="alert" className="font-body text-body text-error">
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
    />
  )
}
