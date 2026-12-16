import { useCallback, useEffect, useRef, useState } from 'react'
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
 * Fast job switching used to show the previous job's score under the new job:
 * every request writes `data` whenever it happens to resolve. Each request now
 * owns a generation and an AbortController; only the newest generation may
 * write state, and switching jobs (or unmounting) retires the older request.
 *
 * The scorecard failure is deliberately kept as data: a 404 typically means
 * "no parsed resume to grade yet", and the page renders the reason inline with
 * its own Retry instead of hiding the grader.
 */
export function useScorecard({ enabled, jobId, resumeToken }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const generationRef = useRef(0)
  const abortRef = useRef(null)

  const refresh = useCallback(
    async (targetJobId = jobId) => {
      const generation = ++generationRef.current
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller

      setLoading(true)
      try {
        const url = targetJobId
          ? `/api/student/resume/scorecard?job_id=${targetJobId}`
          : '/api/student/resume/scorecard'
        const response = await api.get(url, { signal: controller.signal })
        if (generation !== generationRef.current) return
        setData(response.data)
        setError('')
      } catch (err) {
        // An aborted/retired request is not a failure of the current job.
        if (generation !== generationRef.current || controller.signal.aborted)
          return
        // A 404 here means "no parsed resume to grade yet"; anything else is a
        // real failure. Either way, say so instead of silently hiding the grader.
        setError(getApiError(err, 'Unable to load your ATS scorecard'))
        setData(null)
      } finally {
        if (generation === generationRef.current) setLoading(false)
      }
    },
    [jobId],
  )

  useEffect(() => {
    if (!enabled) {
      // Grading is paused: retire anything already on the wire so it cannot
      // paint an answer for a resume/job the page is no longer showing.
      generationRef.current += 1
      abortRef.current?.abort()
      setLoading(false)
      return undefined
    }

    refresh()
    return () => {
      generationRef.current += 1
      abortRef.current?.abort()
    }
  }, [enabled, jobId, resumeToken, refresh])

  return { data, loading, error, refresh }
}
