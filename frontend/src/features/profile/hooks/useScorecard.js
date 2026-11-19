import { useCallback, useEffect, useState } from 'react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'

/**
 * useScorecard — the ATS scorecard, keyed on the job picked in the selector.
 *
 * `enabled` is false while there is no resume payload or a parse is running:
 * grading is only meaningful once parsing has settled. `resumeToken` is the
 * resume payload object itself, so one fetch happens per settled resume (or
 * per job change) — never once per parse-poll tick, because the poll keeps
 * `enabled` false and the token changes are ignored until it flips back.
 *
 * The scorecard failure is deliberately kept as data: a 404 typically means
 * "no parsed resume to grade yet", and the page renders the reason inline with
 * its own Retry instead of hiding the grader.
 */
export function useScorecard({ enabled, jobId, resumeToken }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const refresh = useCallback(
    async (targetJobId = jobId) => {
      setLoading(true)
      try {
        const url = targetJobId
          ? `/api/student/resume/scorecard?job_id=${targetJobId}`
          : '/api/student/resume/scorecard'
        const response = await api.get(url)
        setData(response.data)
        setError('')
      } catch (err) {
        // A 404 here means "no parsed resume to grade yet"; anything else is a
        // real failure. Either way, say so instead of silently hiding the grader.
        setError(getApiError(err, 'Unable to load your ATS scorecard'))
        setData(null)
      } finally {
        setLoading(false)
      }
    },
    [jobId]
  )

  useEffect(() => {
    if (!enabled) return
    refresh()
  }, [enabled, jobId, resumeToken, refresh])

  return { data, loading, error, refresh }
}
