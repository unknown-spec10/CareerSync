import { useCallback, useEffect, useRef, useState } from 'react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import { hasParsedResumeData } from './useProfileOverview'

// Poll for up to ~60 seconds while the parser updates the student profile.
const POLL_ATTEMPTS = 12
const POLL_INTERVAL_MS = 5000

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * useResumeUpload — upload, parse trigger, and the inline 60-second parse poll.
 *
 * `refreshResume` is the page's resume read path (`GET /api/student/profile`
 * that also stores the payload). The poll calls it with `reportError: false`
 * so a transient poll failure is retried silently instead of replacing the
 * page with the load-failure alert. `refreshRecommendations` is called once the
 * parse settles, because the new skills change the scorecard's job options.
 *
 * The poll is cancellable: a ref is set on unmount, so leaving the page stops
 * the loop instead of firing ~12 more GETs (and scorecard fetches).
 *
 * Status is rendered by the resume section, not a toast — one channel per
 * failure, and the message is what the user needs to read.
 */
export function useResumeUpload({ refreshResume, refreshRecommendations }) {
  const [uploading, setUploading] = useState(false)
  const [parsing, setParsing] = useState(false)
  const [statusMessage, setStatusMessage] = useState('')
  const [statusType, setStatusType] = useState('info')

  // Synchronous in-flight guard. The matching state drives the disabled UI, but
  // a ref is what stops a second click that arrives before React has
  // re-rendered with the new disabled attribute.
  const uploadInFlightRef = useRef(false)
  // Set on unmount so the parse poll stops instead of firing ~12 more GETs.
  const pollCancelledRef = useRef(false)

  useEffect(() => {
    // Re-arm on mount (StrictMode remounts in development) and cancel on
    // unmount so a poll started by an upload cannot outlive the page.
    pollCancelledRef.current = false
    return () => {
      pollCancelledRef.current = true
    }
  }, [])

  const pollForParsedResume = useCallback(async () => {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
      await wait(POLL_INTERVAL_MS)
      // Leaving the page must stop the loop: otherwise it keeps running for a
      // further ~60s, issuing a GET (and a scorecard fetch) on every tick.
      if (pollCancelledRef.current) return
      try {
        const data = await refreshResume({ reportError: false })
        if (pollCancelledRef.current) return
        if (hasParsedResumeData(data)) {
          setParsing(false)
          setStatusType('success')
          setStatusMessage('Parsing complete. Your profile has been updated.')
          refreshRecommendations(data?.applicant_id)
          return
        }
      } catch (err) {
        // silent-ok: transient poll; the loop retries, then shows the parse-delay notice
        console.error('Error polling parsed resume data:', err)
      }
    }

    if (pollCancelledRef.current) return
    setParsing(false)
    setStatusType('info')
    setStatusMessage('Parsing is taking longer than usual. Please refresh after a moment.')
  }, [refreshResume, refreshRecommendations])

  const upload = useCallback(
    async (event) => {
      // The file inputs are disabled while a job is in flight; this catches a
      // second change event queued before that state lands. Two uploads would
      // otherwise run two upload + parse jobs for one file.
      if (uploadInFlightRef.current || uploading || parsing) return

      const file = event.target.files[0]
      if (!file) return

      uploadInFlightRef.current = true
      setUploading(true)
      setParsing(false)
      setStatusType('info')
      setStatusMessage('Uploading resume...')
      try {
        const formData = new FormData()
        formData.append('resume', file)

        const response = await api.post('/api/upload/resume', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        })

        if (response.data?.applicant_id) {
          setStatusMessage('Resume uploaded. Parsing in progress...')
          setParsing(true)

          const parseResponse = await api.post(`/parse/${response.data.applicant_id}`, null, {
            timeout: 120000,
          })

          if (parseResponse?.data?.status === 'queued') {
            setStatusType('info')
            setStatusMessage('Parsing queued. This may take up to a minute...')
            await pollForParsedResume()
          } else {
            // Keep `parsing` true until the fresh payload lands, so the
            // scorecard effect fetches once with the new resume instead of twice.
            const fresh = await refreshResume()
            setParsing(false)
            setStatusType('success')
            setStatusMessage('Resume uploaded and parsed successfully.')
            refreshRecommendations(fresh?.applicant_id)
          }
        }
      } catch (err) {
        // The resume section renders this status inline; a toast duplicated it.
        setParsing(false)
        setStatusType('error')
        setStatusMessage(getApiError(err, 'Failed to upload or parse resume.'))
      } finally {
        uploadInFlightRef.current = false
        setUploading(false)
      }
    },
    [uploading, parsing, refreshResume, refreshRecommendations, pollForParsedResume]
  )

  return {
    data: { statusMessage, statusType },
    uploading,
    parsing,
    upload,
  }
}
