import { useState, useRef, useCallback, useEffect } from 'react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'

export const MAX_RECORD_SECONDS = 55 // cap stays under the 60s axios timeout
// A permission prompt can stay open indefinitely (user away from the browser).
// Without a deadline the page is stuck with 'starting' and disabled controls.
export const MIC_PERMISSION_TIMEOUT_MS = 10000

// A declined or unanswered permission prompt is the user's answer, not an
// incident: the page renders `error` inline. Only unexpected start failures
// (a broken device API, a thrown constructor error) belong at error level.
const HANDLED_MIC_START_ERRORS = new Set([
  'NotAllowedError',
  'PermissionDeniedError',
  'NotFoundError',
  'AbortError',
])
const isHandledMicStartError = (err) =>
  err?.message === 'MIC_PERMISSION_TIMEOUT' ||
  HANDLED_MIC_START_ERRORS.has(err?.name)

export default function useAudioRecorder() {
  // 'idle' | 'starting' | 'recording' | 'transcribing'
  // 'starting' covers the getUserMedia/permission window: the control must be
  // disabled there, otherwise two quick taps open two mic streams and the
  // second MediaRecorder replaces the first without ever releasing it.
  const [status, setStatus] = useState('idle')
  const [error, setError] = useState(null)
  const errorRef = useRef(null)
  // The start timestamp, not a per-second counter: the recording clock is a
  // leaf that owns its own interval (C25).
  const [recordStartedAt, setRecordStartedAt] = useState(null)
  const [micStream, setMicStream] = useState(null)
  const [isSpeechSupported, setIsSpeechSupported] = useState(false)
  const [recordLimitHit, setRecordLimitHit] = useState(false)

  const mediaRecorderRef = useRef(null)
  const recognitionRef = useRef(null)
  const streamRef = useRef(null)
  const audioChunksRef = useRef([])
  const timerRef = useRef(null)
  const recordTimeRef = useRef(0)
  const limitFiredRef = useRef(false)
  const limitCbRef = useRef(null)
  const stopRef = useRef(null)
  // Guards for the two async edges: a start waiting on permission and a stop
  // waiting on the MediaRecorder. Re-entering either one is a bug, so it is a
  // no-op rather than a second live recorder.
  const startingRef = useRef(false)
  const stoppingRef = useRef(false)
  // Invalidates asynchronous work (pending getUserMedia, recorder callbacks,
  // recognition callbacks) that belongs to a previous take.
  const captureIdRef = useRef(0)

  // Check browser SpeechRecognition support on mount
  useEffect(() => {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition
    setIsSpeechSupported(!!SpeechRecognition)
  }, [])

  // Clear timer and recordTime counter
  const cleanupTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    recordTimeRef.current = 0
    setRecordStartedAt(null)
  }, [])

  // Stop active microphone streams
  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }
    setMicStream(null)
  }, [])

  const stopRecognition = useCallback(() => {
    const recognition = recognitionRef.current
    recognitionRef.current = null
    if (!recognition) return
    recognition.onresult = null
    recognition.onerror = null
    try {
      recognition.stop()
    } catch (e) {
      // silent-ok: teardown: speech recognition is already stopping; nothing user-visible
      console.warn('SpeechRecognition stop error:', e)
    }
  }, [])

  // Discard any recorder (no upload): used before a new take and on teardown.
  const releaseRecorder = useCallback(() => {
    const recorder = mediaRecorderRef.current
    mediaRecorderRef.current = null
    if (!recorder) return
    // Detach handlers first so stopping a discarded take never uploads it.
    recorder.ondataavailable = null
    recorder.onstart = null
    recorder.onstop = null
    try {
      if (recorder.state !== 'inactive') recorder.stop()
    } catch (e) {
      // silent-ok: teardown of a discarded take; it is never uploaded
      console.warn('MediaRecorder stop error:', e)
    }
  }, [])

  /**
   * Start recording.
   * @param {function} onLiveTextChange - Callback to receive real-time Web Speech transcriptions
   * @param {function} onLimit - Called once when the recording cap is hit;
   *   the handler is expected to call stopRecording() (same as a manual stop).
   * @returns {Promise<boolean>} whether a recording actually started
   */
  const startRecording = useCallback(
    async (onLiveTextChange, onLimit) => {
      // Re-entrancy guard: while the permission prompt is open `status` is
      // 'starting' and a second click would open a second stream. The second
      // call is a no-op.
      if (startingRef.current || stoppingRef.current) return false
      const existing = mediaRecorderRef.current
      if (existing && existing.state !== 'inactive') return false
      if (status !== 'idle') return false

      startingRef.current = true
      const captureId = captureIdRef.current + 1
      captureIdRef.current = captureId
      const isCurrent = () => captureIdRef.current === captureId

      setStatus('starting')
      errorRef.current = null
      setError(null)
      setRecordLimitHit(false)
      limitFiredRef.current = false
      limitCbRef.current = onLimit || null
      cleanupTimer()
      audioChunksRef.current = []

      // Release anything left over from a previous take before asking for a new
      // mic stream, so a stale recorder/stream can never keep recording.
      releaseRecorder()
      stopRecognition()
      stopStream()

      let started = false
      try {
        // 1. Setup MediaRecorder for background Groq Whisper capture. Bound the
        // permission window: an unanswered browser prompt must not leave the
        // answer controls disabled forever.
        let permissionTimer = null
        const permissionTimeout = new Promise((_, reject) => {
          permissionTimer = setTimeout(
            () => reject(new Error('MIC_PERMISSION_TIMEOUT')),
            MIC_PERMISSION_TIMEOUT_MS,
          )
        })
        const stream = await Promise.race([
          navigator.mediaDevices.getUserMedia({ audio: true }),
          permissionTimeout,
        ]).finally(() => {
          if (permissionTimer) clearTimeout(permissionTimer)
        })

        // clearRecorder()/unmount may have run while the permission prompt was
        // open: release the stream we just obtained instead of recording into a
        // hook that is no longer listening.
        if (!isCurrent() || !startingRef.current) {
          stream.getTracks().forEach((track) => track.stop())
          return false
        }

        streamRef.current = stream
        setMicStream(stream)

        let options = {}
        if (MediaRecorder.isTypeSupported('audio/webm')) {
          options = { mimeType: 'audio/webm' }
        } else if (MediaRecorder.isTypeSupported('audio/ogg')) {
          options = { mimeType: 'audio/ogg' }
        } else if (MediaRecorder.isTypeSupported('audio/mp4')) {
          options = { mimeType: 'audio/mp4' }
        }

        const mediaRecorder = new MediaRecorder(stream, options)
        mediaRecorderRef.current = mediaRecorder

        mediaRecorder.ondataavailable = (event) => {
          if (!isCurrent()) return
          if (event.data && event.data.size > 0) {
            audioChunksRef.current.push(event.data)
          }
        }

        mediaRecorder.onstart = () => {
          if (!isCurrent()) return
          setStatus('recording')
          setRecordStartedAt(Date.now())
          timerRef.current = setInterval(() => {
            if (!isCurrent()) {
              clearInterval(timerRef.current)
              timerRef.current = null
              return
            }
            recordTimeRef.current += 1
            if (
              recordTimeRef.current >= MAX_RECORD_SECONDS &&
              !limitFiredRef.current
            ) {
              // Auto-stop at the cap so a long answer never hits the 60s axios
              // timeout mid-upload with only a generic error.
              //
              // The stop must go through the hook's own latest stopRecording
              // (`stopRef` is refreshed every render). Calling the callback passed
              // at start time used to reuse a `stopRecording` from an older render
              // whose `status` was still 'idle', so it bailed with "Not recording"
              // and the cap silently never fired.
              limitFiredRef.current = true
              setRecordLimitHit(true)
              Promise.resolve(stopRef.current?.())
                .then((result) => {
                  limitCbRef.current?.(result)
                })
                .catch(() => {
                  // stopRecording() never rejects; keep the cap path quiet anyway.
                })
            }
          }, 1000)
        }

        // 2. Setup browser-native SpeechRecognition for live feedback
        const SpeechRecognition =
          window.SpeechRecognition || window.webkitSpeechRecognition
        if (SpeechRecognition && onLiveTextChange) {
          const recognition = new SpeechRecognition()
          recognition.continuous = true
          recognition.interimResults = true
          recognition.lang = 'en-US'

          recognition.onresult = (event) => {
            if (!isCurrent()) return
            const transcript = Array.from(event.results)
              .map((result) => result[0].transcript)
              .join('')
            onLiveTextChange(transcript)
          }

          recognition.onerror = (e) => {
            console.error('Speech recognition runtime error:', e)
          }

          recognition.start()
          recognitionRef.current = recognition
        }

        mediaRecorder.start(250) // collect audio chunks in intervals
        started = true
      } catch (err) {
        if (isHandledMicStartError(err)) {
          // silent-ok: the recorder card owns this message; warning keeps a trace
          // without reporting a handled permission answer as a failure.
          console.warn('Microphone start was declined or timed out:', err)
        } else {
          console.error('Error starting audio recording:', err)
        }
        if (err?.message === 'MIC_PERMISSION_TIMEOUT') {
          // Invalidate a late permission grant so it cannot start a recorder
          // after the UI has already recovered.
          captureIdRef.current += 1
          startingRef.current = false
          setStatus('idle')
          const timeoutMsg =
            'Microphone permission timed out. Check your browser permissions and try again.'
          errorRef.current = timeoutMsg
          setError(timeoutMsg)
          stopStream()
        } else if (isCurrent()) {
          // Inline surface: the page renders `error` inside the recorder card.
          const deniedMsg = 'Microphone access denied or unavailable.'
          errorRef.current = deniedMsg
          setError(deniedMsg)
          stopStream()
        }
      } finally {
        if (isCurrent()) {
          startingRef.current = false
          if (!started) {
            setStatus((prev) => (prev === 'starting' ? 'idle' : prev))
          }
        }
      }

      return started
    },
    [status, cleanupTimer, stopStream, stopRecognition, releaseRecorder],
  )

  /**
   * Stop recording.
   * Compiles audio and sends it asynchronously to Groq Whisper for correction.
   * A second stop while one is in flight is a no-op (resolves null): calling
   * MediaRecorder.stop() again throws InvalidStateError, and an un-awaited
   * caller would surface that as an unhandled rejection.
   * @returns {Promise<Object|null>} transcription result, null when nothing was stopped
   */
  const stopRecording = useCallback(() => {
    const mediaRecorder = mediaRecorderRef.current

    if (stoppingRef.current) return Promise.resolve(null)
    if (
      !mediaRecorder ||
      mediaRecorder.state === 'inactive' ||
      status !== 'recording'
    ) {
      return Promise.resolve(null)
    }

    stoppingRef.current = true
    // Flip the UI immediately: the recorder flushes its last chunk before
    // onstop, and the control must not stay clickable in that window.
    setStatus('transcribing')

    // Stop SpeechRecognition immediately for clean exit UI
    stopRecognition()

    return new Promise((resolve) => {
      mediaRecorder.onstop = async () => {
        cleanupTimer()

        try {
          const mimeType = mediaRecorder.mimeType || 'audio/webm'
          const audioBlob = new Blob(audioChunksRef.current, { type: mimeType })

          if (audioBlob.size === 0) {
            throw new Error('Recorded audio blob is empty.')
          }

          // Build multipart form payload (using parameter name 'audio' matching design spec)
          const formData = new FormData()
          const rawExt = mimeType.split('/')[1] || 'webm'
          const fileExtension = rawExt.split(';')[0].trim()
          formData.append('audio', audioBlob, `answer.${fileExtension}`)

          const res = await api.post('/api/interview/transcribe', formData, {
            headers: {
              'Content-Type': 'multipart/form-data',
            },
          })

          resolve({
            success: true,
            text: res.data.transcript,
            mock: !!res.data.mock,
          })
        } catch (err) {
          console.error('STT Transcription error:', err)
          const errMsg = getApiError(
            err,
            err.message || 'Transcription failed.',
          )
          // Inline surface: the page renders `error` inside the recorder card.
          errorRef.current = errMsg
          setError(errMsg)
          resolve({ success: false, error: errMsg })
        } finally {
          stoppingRef.current = false
          setStatus('idle')
          stopStream()
        }
      }

      try {
        mediaRecorder.stop()
      } catch (err) {
        // Synchronous InvalidStateError (already inactive). There is no inline
        // surface for a failed stop action, so the page turns `stopFailed` into
        // a single toast; do not set `error` here (that would be a second one).
        console.error('Failed to stop MediaRecorder:', err)
        stoppingRef.current = false
        cleanupTimer()
        setStatus('idle')
        stopStream()
        resolve({
          success: false,
          stopFailed: true,
          error:
            'The recording could not be stopped cleanly. Please try again.',
        })
      }
    })
  }, [status, cleanupTimer, stopStream, stopRecognition])

  // Latest stopRecording for the auto-cap path (avoids stale closures).
  stopRef.current = stopRecording

  // Reset recorder states and free mic stream
  const clearRecorder = useCallback(() => {
    // Invalidate a start that is still waiting on the permission prompt.
    captureIdRef.current += 1
    startingRef.current = false
    stoppingRef.current = false
    cleanupTimer()
    releaseRecorder()
    stopRecognition()
    stopStream()
    setStatus('idle')
    errorRef.current = null
    setError(null)
  }, [cleanupTimer, releaseRecorder, stopRecognition, stopStream])

  // Clean resources on component teardown
  useEffect(() => {
    return () => {
      captureIdRef.current += 1
      startingRef.current = false
      stoppingRef.current = false
      cleanupTimer()
      releaseRecorder()
      stopRecognition()
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop())
        streamRef.current = null
      }
    }
  }, [cleanupTimer, releaseRecorder, stopRecognition])

  return {
    status,
    error,
    errorRef,
    recordStartedAt,
    recordLimit: MAX_RECORD_SECONDS,
    recordLimitHit,
    micStream,
    isSpeechSupported,
    startRecording,
    stopRecording,
    clearRecorder,
  }
}
