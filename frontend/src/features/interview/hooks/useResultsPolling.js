/**
 * useResultsPolling — polls GET /api/interview/results/:sessionId
 * with backoff until status is complete, a timeout is hit, or polling
 * is abandoned. Non-complete payloads are never treated as results.
 */
import { useState, useEffect, useRef, useCallback } from 'react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'

const BASE_INTERVAL_MS = 2000
const MAX_INTERVAL_MS = 10000
const MAX_ATTEMPTS = 60
const MAX_WAIT_MS = 5 * 60 * 1000

const isCompletePayload = (data) =>
  !!data && typeof data.status === 'string' && data.status.toLowerCase().startsWith('complet')

export default function useResultsPolling(sessionId) {
  const [results, setResults] = useState(null)
  const [isProcessing, setIsProcessing] = useState(true)
  const [completedCount, setCompletedCount] = useState(0)
  const [totalCount, setTotalCount] = useState(0)
  const [error, setError] = useState(null)
  const [timedOut, setTimedOut] = useState(false)
  const [attempts, setAttempts] = useState(0)
  // Bumped by retry() so the polling effect itself restarts the chain. retry()
  // must never call poll() directly: that starts a second chain while the
  // effect's chain is still scheduled, and only one of the two timers ever gets
  // cleared.
  const [runId, setRunId] = useState(0)

  // Exactly one pending timer is ever allowed. It is only ever held here and
  // always cleared before a new one is scheduled, so no timer can be orphaned.
  const timerRef = useRef(null)
  const mountedRef = useRef(true)
  const attemptsRef = useRef(0)
  const startedAtRef = useRef(0)
  const timedOutRef = useRef(false)
  // Every mount/retry/session change owns a generation. Timers and responses
  // from an older generation are ignored, so a chain cannot resurrect itself.
  const generationRef = useRef(0)
  const pollRef = useRef(null)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const scheduleNext = useCallback((generation) => {
    if (!mountedRef.current) return
    clearTimer()
    // Exponential backoff: 2s, 4s, 6s... capped at 10s.
    const delay = Math.min(MAX_INTERVAL_MS, BASE_INTERVAL_MS * Math.ceil((attemptsRef.current + 1) / 2))
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (generation !== generationRef.current) return
      pollRef.current?.(generation)
    }, delay)
  }, [clearTimer])

  const poll = useCallback(async (generation = generationRef.current) => {
    if (!sessionId || !mountedRef.current) return
    if (generation !== generationRef.current || timedOutRef.current) return

    // Bounded polling: stop after too many attempts or too much wall time.
    if (attemptsRef.current >= MAX_ATTEMPTS || Date.now() - startedAtRef.current > MAX_WAIT_MS) {
      timedOutRef.current = true
      if (mountedRef.current) {
        setTimedOut(true)
        setIsProcessing(false)
      }
      return
    }

    attemptsRef.current += 1
    setAttempts(attemptsRef.current)

    try {
      const res = await api.get(`/api/interview/results/${sessionId}`)
      if (!mountedRef.current || generation !== generationRef.current) return

      const data = res.data

      if (isCompletePayload(data)) {
        setIsProcessing(false)
        setResults(data)
        setCompletedCount(data.total || 0)
        setTotalCount(data.total || 0)
      } else {
        // Non-complete payload (e.g. {status:"processing"}): update progress
        // but never overwrite results.
        setIsProcessing(true)
        setCompletedCount(data.completed || 0)
        setTotalCount(data.total || 0)
        scheduleNext(generation)
      }
    } catch (err) {
      if (!mountedRef.current || generation !== generationRef.current) return
      console.error('Results polling error:', err)
      setError(getApiError(err, 'Failed to load results.'))
      setIsProcessing(false)
    }
  }, [sessionId, scheduleNext])

  pollRef.current = poll

  const retry = useCallback(() => {
    if (!sessionId) return
    // Reset only. The effect below owns the chain, so the restart happens once.
    clearTimer()
    attemptsRef.current = 0
    startedAtRef.current = Date.now()
    timedOutRef.current = false
    setAttempts(0)
    setTimedOut(false)
    setError(null)
    setIsProcessing(true)
    setRunId((id) => id + 1)
  }, [sessionId, clearTimer])

  // Track real mount lifetime. The polling effect below re-runs on session
  // changes and retries, so it must not clear this flag in its own cleanup.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    clearTimer()
    generationRef.current += 1
    const generation = generationRef.current
    attemptsRef.current = 0
    startedAtRef.current = Date.now()
    timedOutRef.current = false
    setTimedOut(false)

    if (sessionId) {
      poll(generation)
    }

    return () => {
      clearTimer()
      // A chain that belongs to this generation is dead once the effect is
      // torn down: any response still in flight is ignored.
      if (generationRef.current === generation) {
        generationRef.current += 1
      }
    }
  }, [sessionId, runId, poll, clearTimer])

  const refresh = useCallback(async () => {
    if (!sessionId || !mountedRef.current) return
    try {
      const res = await api.get(`/api/interview/results/${sessionId}`)
      // Ignore non-complete payloads: a "processing" response must never
      // wipe an already-rendered scorecard into a 0% render.
      if (mountedRef.current && isCompletePayload(res.data)) {
        setResults(res.data)
      }
    } catch (err) {
      // silent-ok: background refresh; the poll's error path already reports failures
      console.error('Results refresh error:', err)
    }
  }, [sessionId])

  return { results, isProcessing, completedCount, totalCount, error, timedOut, attempts, refresh, retry }
}
