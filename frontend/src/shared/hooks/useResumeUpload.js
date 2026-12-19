import { useCallback, useEffect, useRef, useState } from 'react'
import api from '../api/api'
import { getApiError } from '../utils/apiError'
import { logApiFailure } from '../utils/apiRetry'
import { hasParsedResumeData } from '../utils/resumeData'
import { CACHE_KEYS, invalidate } from './useCachedQuery'

const invalidateDashboardResumeQueries = () => {
  invalidate(CACHE_KEYS.studentApplicant)
  invalidate(CACHE_KEYS.studentProfile)
  invalidate(CACHE_KEYS.studentResumes)
  invalidate(CACHE_KEYS.resumeScorecard)
  invalidate(CACHE_KEYS.dashboardRecommendations)
  invalidate(CACHE_KEYS.liveInterviewHistory)
}

// Poll for up to ~60 seconds while the parser updates the student profile.
const POLL_ATTEMPTS = 12
const POLL_INTERVAL_MS = 5000

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * useResumeUpload — upload, parse trigger, and the inline 60-second parse poll.
 *
 * One hook for every upload surface: `upload` accepts either a file input's
 * change event (the profile page binds it directly to `onChange`) or a `File`
 * (the dashboard's modal form). `fields` are extra form values for that upload;
 * `onParsed` runs once the parse has actually settled.
 *
 * `refreshResume` is the page's resume read path (`GET /api/student/profile`
 * that also stores the payload, or the dashboard's adapter that returns it).
 * The poll calls it with `reportError: false` so a transient poll failure is
 * retried silently instead of replacing the page with the load-failure alert.
 * `refreshRecommendations` is called once the parse settles, because the new
 * skills change the scorecard's job options.
 *
 * `queued` is the backend's default answer, not success: only the poll may
 * report a parse as complete. A sync parse is only a success when the fresh
 * profile carries parsed data — the body's `applicant_id` is present on
 * failure answers too. `duplicate` is a message, not a success, and a failed
 * parse (`ok:false`, `status:'failed'`, `parse_status:'failed'`) keeps the
 * file selected so the caller can retry. The poll is cancellable — a ref is set
 * on unmount, so leaving the page stops the loop instead of firing ~12 more
 * GETs (and scorecard fetches). `reset()` clears the message for a caller that
 * reopens its upload surface; `clearStatus()` is the same latch-clear for any
 * other profile action that supersedes an earlier upload result.
 *
 * Status is rendered by the caller, not a toast — one channel per failure, and
 * the message is what the user needs to read.
 */
const responseMessage = (data) => {
  if (typeof data?.message === 'string' && data.message.trim()) return data.message
  if (typeof data?.detail === 'string' && data.detail.trim()) return data.detail
  return ''
}

const isNewerParseTimestamp = (candidate, baseline) => {
  if (!candidate || typeof candidate !== 'string') return false
  if (!baseline || typeof baseline !== 'string') return true
  const candidateMs = Date.parse(candidate)
  const baselineMs = Date.parse(baseline)
  if (!Number.isNaN(candidateMs) && !Number.isNaN(baselineMs)) {
    if (candidateMs !== baselineMs) return candidateMs > baselineMs
    return candidate > baseline
  }
  return candidate !== baseline
}

const isCompletedParseStatus = (status) =>
  status === 'accepted' || status === 'pending_review'

export function useResumeUpload({
  refreshResume,
  refreshRecommendations,
  currentParseUpdatedAt = null,
  onLibraryUpdated = null,
}) {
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
  // Latest known parse_updated_at before an upload begins, used as the poll baseline.
  const currentParseUpdatedAtRef = useRef(currentParseUpdatedAt)
  currentParseUpdatedAtRef.current = currentParseUpdatedAt

  useEffect(() => {
    // Re-arm on mount (StrictMode remounts in development) and cancel on
    // unmount so a poll started by an upload cannot outlive the page.
    pollCancelledRef.current = false
    return () => {
      pollCancelledRef.current = true
    }
  }, [])

  const pollForParsedResume = useCallback(
    async (baselineUpdatedAt = null) => {
      for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
        await wait(POLL_INTERVAL_MS)
        // Leaving the page must stop the loop: otherwise it keeps running for a
        // further ~60s, issuing a GET (and a scorecard fetch) on every tick.
        if (pollCancelledRef.current) return null
        try {
          const data = await refreshResume({ reportError: false })
          if (pollCancelledRef.current) return null

          const parseStatus = data?.parse_status
          if (parseStatus === 'failed') {
            setParsing(false)
            setStatusType('error')
            setStatusMessage(
              'We could not parse your new resume. Your previous profile data remains visible — upload a replacement file to try again.'
            )
            return null
          }

          if (parseStatus === 'processing') {
            continue
          }

          const settledByStatus =
            isCompletedParseStatus(parseStatus) &&
            (baselineUpdatedAt
              ? isNewerParseTimestamp(data?.parse_updated_at, baselineUpdatedAt)
              : Boolean(data?.parse_updated_at) || hasParsedResumeData(data))
          const settledLegacy = !parseStatus && !baselineUpdatedAt && hasParsedResumeData(data)

          if (settledByStatus || settledLegacy) {
            setParsing(false)
            setStatusType('success')
            setStatusMessage('Parsing complete. Your profile has been updated.')
            invalidateDashboardResumeQueries()
            // Await the caller's refresh so `onParsed` runs against fresh state:
            // a modal that closes on parse completion must not show the old data.
            await refreshRecommendations?.(data?.applicant_id)
            return data
          }
        } catch (err) {
          // silent-ok: transient poll; the loop retries, then shows the parse-delay notice
          logApiFailure('Error polling parsed resume data:', err)
        }
      }

      if (pollCancelledRef.current) return null
      setParsing(false)
      setStatusType('info')
      setStatusMessage('Parsing is taking longer than usual. Please refresh after a moment.')
      return null
    },
    [refreshResume, refreshRecommendations]
  )

  const upload = useCallback(
    async (input, { fields = {}, onParsed, baselineParseUpdatedAt } = {}) => {
      // The file inputs are disabled while a job is in flight; this catches a
      // second change event queued before that state lands. Two uploads would
      // otherwise run two upload + parse jobs for one file.
      if (uploadInFlightRef.current || uploading || parsing) return

      // An input change event carries the file under `target.files`; the
      // dashboard's modal passes the selected File itself.
      const fileInput = input?.target?.files ? input.target : null
      const file = fileInput ? fileInput.files[0] : input
      if (!file) return

      // A file input fires `change` only when its value changes. Leaving the
      // previous path behind made re-selecting the same file after a failure a
      // no-op; the File is already held above, so the input can be cleared now.
      if (fileInput) fileInput.value = ''

      const baselineUpdatedAt =
        baselineParseUpdatedAt !== undefined
          ? baselineParseUpdatedAt
          : currentParseUpdatedAtRef.current

      uploadInFlightRef.current = true
      setUploading(true)
      setParsing(false)
      setStatusType('info')
      setStatusMessage('Uploading resume...')
      try {
        const formData = new FormData()
        formData.append('resume', file)
        Object.entries(fields).forEach(([name, value]) => {
          if (value !== undefined && value !== null && value !== '') {
            formData.append(name, value)
          }
        })

        const response = await api.post('/api/upload/resume', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        })
        const uploadData = response?.data ?? {}

        if (uploadData.status === 'duplicate') {
          // The backend only calls this a duplicate when the earlier parse was
          // accepted, and it queues nothing: report the state without claiming
          // a new parse or closing the caller's surface.
          setParsing(false)
          setStatusType('info')
          setStatusMessage('This resume is already on file.')
          return
        }

        if (uploadData.ok === false || uploadData.status === 'failed') {
          setParsing(false)
          setStatusType('error')
          setStatusMessage(
            responseMessage(uploadData) || 'The resume could not be uploaded. Please try again.'
          )
          return
        }

        if (!uploadData.applicant_id) {
          setParsing(false)
          setStatusType('error')
          setStatusMessage('The upload did not return a profile to parse. Please try again.')
          return
        }

        // Library-only upload: the file was appended to the student's resume
        // library without touching LLMParsedRecord, so skip /parse/ and polling.
        if (uploadData.profile_synced === false) {
          setParsing(false)
          setStatusType('success')
          setStatusMessage(
            'Resume added to your library. Your master profile was not modified.'
          )
          invalidate(CACHE_KEYS.studentResumes)
          await onLibraryUpdated?.(uploadData)
          onParsed?.(uploadData)
          return
        }

        invalidate(CACHE_KEYS.studentResumes)
        await onLibraryUpdated?.(uploadData)
        setParsing(true)

        // When upload storage already queued a background parse (ASYNC_PARSE_ENABLED),
        // skip the separate POST /parse trigger and poll directly so only one parse runs.
        if (uploadData.parse_task_id) {
          setStatusType('info')
          setStatusMessage('Parsing queued. This may take up to a minute...')
          const parsed = await pollForParsedResume(baselineUpdatedAt)
          if (parsed) onParsed?.(parsed)
          return
        }

        setStatusMessage('Resume uploaded. Parsing in progress...')

        const parseResponse = await api.post(`/parse/${uploadData.applicant_id}`, null, {
          timeout: 120000,
        })
        const parseData = parseResponse?.data ?? {}

        if (
          parseData.ok === false ||
          parseData.status === 'failed' ||
          parseData.parse_status === 'failed'
        ) {
          // The route answers 200 with `ok:false` / `status:'failed'` for a
          // parse it could not persist. Keep the file: the caller may retry.
          setParsing(false)
          setStatusType('error')
          setStatusMessage(
            responseMessage(parseData) || 'The resume could not be parsed. Please try again.'
          )
          return
        }

        if (parseData.status === 'queued') {
          // Queued is not parsed. The poll is the only path that may claim
          // success, and `onParsed` fires only when it actually finds the data.
          setStatusType('info')
          setStatusMessage('Parsing queued. This may take up to a minute...')
          const parsed = await pollForParsedResume(baselineUpdatedAt)
          if (parsed) onParsed?.(parsed)
          return
        }

        // Keep `parsing` true until the fresh payload lands, so the
        // scorecard effect fetches once with the new resume instead of twice.
        const fresh = await refreshResume()
        setParsing(false)

        // `applicant_id` in the response proves a row exists, not that the
        // parser produced anything. Only the fresh profile can say that.
        if (!hasParsedResumeData(fresh)) {
          setStatusType('error')
          setStatusMessage(
            'The parse finished, but no resume details were found. Try a different file.'
          )
          return
        }

        setStatusType('success')
        setStatusMessage('Resume uploaded and parsed successfully.')
        invalidateDashboardResumeQueries()
        // Same ordering as the queued path: refresh before `onParsed`.
        await refreshRecommendations?.(fresh?.applicant_id)
        onParsed?.(fresh)
      } catch (err) {
        // The caller renders this status inline; a toast duplicated it.
        setParsing(false)
        setStatusType('error')
        setStatusMessage(getApiError(err, 'Failed to upload or parse resume.'))
      } finally {
        uploadInFlightRef.current = false
        setUploading(false)
      }
    },
    [uploading, parsing, refreshResume, refreshRecommendations, pollForParsedResume, onLibraryUpdated]
  )

  // Any other profile action (avatar upload, preview, edit/save) supersedes a
  // previous upload result. Without this, a 429 from an earlier upload stayed
  // on screen as a live alert while the user was doing something unrelated.
  const clearStatus = useCallback(() => {
    setStatusMessage('')
    setStatusType('info')
  }, [])

  const reset = useCallback(() => {
    // A modal closed and reopened describes a new attempt; the previous
    // message and the previous attempt's status must not carry over.
    clearStatus()
  }, [clearStatus])

  return {
    data: { statusMessage, statusType },
    uploading,
    parsing,
    upload,
    reset,
    clearStatus,
  }
}
