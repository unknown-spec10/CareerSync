import { useCallback, useEffect, useRef, useState } from 'react'
import api from '../../../shared/api/api'
import { authHeaders, endpointUrl } from '../../../shared/api/endpoints'
import { streamNamedSse } from '../../../shared/api/streamNamedSse'
import { CACHE_KEYS, invalidate } from '../../../shared/hooks/useCachedQuery'
import { getApiError } from '../../../shared/utils/apiError'
import { copyTextToClipboard } from '../../../shared/utils/clipboard'
import { SpeechSynthesisTTS } from '../audio/ttsAdapter'
import { BrowserSTT } from './useBrowserSpeech'
import useAudioRecorder from './useAudioRecorder'
import { LIVE_BASE } from '../utils/interviewConfig'

const IDLE_MS = 90_000
const SNAPSHOT_DEBOUNCE_MS = 2_000
const DRAFT_DEBOUNCE_MS = 300
const IDLE_DISABLED_PHASES = ['INTRO', 'WRAP_UP']
const DRAFT_PREFIX = 'careersync:live-draft:'

export function clearLiveSessionDraft(sessionId) {
  if (!sessionId) return
  try {
    window.localStorage.removeItem(`${DRAFT_PREFIX}${sessionId}`)
  } catch {
    /* ignore storage errors */
  }
}

function readLiveSessionDraft(sessionId) {
  if (!sessionId) return null
  try {
    const raw = window.localStorage.getItem(`${DRAFT_PREFIX}${sessionId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed &&
      (typeof parsed.code === 'string' || typeof parsed.whiteboardScene === 'string')
      ? parsed
      : null
  } catch {
    return null
  }
}

function writeLiveSessionDraft(sessionId, payload) {
  if (!sessionId) return
  try {
    window.localStorage.setItem(`${DRAFT_PREFIX}${sessionId}`, JSON.stringify(payload))
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

function elapsedClock(durationSec, remainingSec) {
  const s = Math.max(0, durationSec - remainingSec)
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

function diffSummary(oldCode, newCode) {
  const oldLines = new Set(oldCode ? oldCode.split('\n') : [])
  const newLines = newCode.split('\n')
  let added = 0
  for (const l of newLines) if (!oldLines.has(l)) added++
  const newSet = new Set(newLines)
  let removed = 0
  for (const l of oldLines) if (!newSet.has(l)) removed++
  return added || removed ? `+${added} -${removed} lines` : 'edited'
}

/**
 * Live-interview session hook (port of Cadence useInterview, Phase 1 voice).
 * Differs from Cadence: shared axios for REST, streamNamedSse for SSE,
 * speechSynthesis TTS behind an adapter seam (no Kokoro), browser STT primary
 * with the legacy Groq recorder as fallback, and page-local instances — the
 * lobby creates+starts via join(), the workspace page rehydrates from
 * GET /active (auto-starting a CREATED session) so a reload never 409s.
 */
export default function useLiveInterview() {
  const [session, setSession] = useState(null)
  const [phase, setPhase] = useState('INTRO')
  const [presence, setPresence] = useState('listening')
  const [transcript, setTranscript] = useState([])
  const [copilot, setCopilot] = useState([])
  const [language, setLanguage] = useState('python')
  const [runResult, setRunResult] = useState(null)
  const [running, setRunning] = useState(false)
  const [copilotBusy, setCopilotBusy] = useState(false)
  const [micOn, setMicOn] = useState(false)
  const [speakerOn, setSpeakerOn] = useState(true)
  const [notice, setNotice] = useState('')
  const [copilotNotice, setCopilotNotice] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const [ended, setEnded] = useState(false)
  const [paused, setPaused] = useState(false)
  const [pauseBusy, setPauseBusy] = useState(false)
  const [pauseError, setPauseError] = useState('')
  const [wrapUp, setWrapUp] = useState(false)
  const [wrapUpReason, setWrapUpReason] = useState(null)
  const [saveStatus, setSaveStatus] = useState('idle')
  const [lastSavedAt, setLastSavedAt] = useState(null)
  const [queuedCount, setQueuedCount] = useState(0)
  const [listening, setListening] = useState(false)
  const [interim, setInterim] = useState('')
  const [sttSupported] = useState(() => BrowserSTT.isSupported())
  const [problems, setProblems] = useState([])
  const [ranked, setRanked] = useState([])
  const [roles, setRoles] = useState([])
  const [role, setRole] = useState(null)
  // A student with no Applicants row yet (nothing uploaded) gets 404s from
  // every interview endpoint. The lobby must say so instead of calling the
  // bank empty or telling them to reload.
  const [needsProfile, setNeedsProfile] = useState(false)
  const [recommendedMode, setRecommendedMode] = useState('coding')
  const [mode, setMode] = useState('coding')
  const [suggestedSlug, setSuggestedSlug] = useState(null)
  // 'job' when the suggestion came from the role the student entered through
  // (the job→interview bridge), 'resume' when it came from the parsed resume.
  const [suggestionSource, setSuggestionSource] = useState('resume')
  const [executionEnabled, setExecutionEnabled] = useState(false)
  const [history, setHistory] = useState([])
  const [problemsError, setProblemsError] = useState('')
  const [historyError, setHistoryError] = useState('')

  const groqRecorder = useAudioRecorder()
  const groqRecorderRef = useRef(groqRecorder)
  groqRecorderRef.current = groqRecorder

  const sttRef = useRef(null)
  const ttsRef = useRef(null)
  const idRef = useRef(0)
  const sessionRef = useRef(null)
  const durationRef = useRef(2700)
  const remainingRef = useRef(2700)
  const deadlineMsRef = useRef(null)
  const clockListenersRef = useRef(new Set())
  const turnStreamBufferRef = useRef(null)
  const turnStreamSnapshotRef = useRef(null)
  const turnStreamListenersRef = useRef(new Set())
  const turnStreamRafRef = useRef(null)
  const turnStreamRunIdRef = useRef(0)
  const copilotStreamBufferRef = useRef(null)
  const copilotStreamSnapshotRef = useRef(null)
  const copilotStreamListenersRef = useRef(new Set())
  const copilotStreamRafRef = useRef(null)
  const copilotStreamRunIdRef = useRef(0)
  const resetEpochRef = useRef(0)
  const phaseRef = useRef('INTRO')
  const languageRef = useRef('python')
  const codeRef = useRef('')
  const codeByLangRef = useRef({ python: '', javascript: '', cpp: '' })
  const codeListenersRef = useRef(new Set())
  const draftRef = useRef('')
  const draftListenersRef = useRef(new Set())
  const copilotDraftRef = useRef('')
  const copilotDraftListenersRef = useRef(new Set())
  const saveStatusRef = useRef('idle')
  const draftWriteTimerRef = useRef(null)
  const pendingDraftRef = useRef(null)
  const whiteboardSceneRef = useRef('')
  const whiteboardSummaryRef = useRef('')
  const whiteboardElementCountRef = useRef(0)
  const whiteboardFlushRef = useRef(null)
  const modeRef = useRef('coding')
  const streamingRef = useRef(false)
  const copilotBusyRef = useRef(false)
  const runningRef = useRef(false)
  const endedRef = useRef(false)
  const pausedRef = useRef(false)
  const pauseBusyRef = useRef(false)
  const wrapUpRef = useRef(false)
  const queuedRef = useRef([])
  const turnAbortRef = useRef(null)
  const copilotAbortRef = useRef(null)
  const dirtyRef = useRef(false)
  const lastSnapshotRef = useRef('')
  const whiteboardDirtyRef = useRef(false)
  const lastWhiteboardSnapshotRef = useRef('')
  const snapshotTimerRef = useRef(null)
  const flushSnapshotRef = useRef(null)
  const lastActivityRef = useRef(Date.now())
  const speakerOnRef = useRef(true)
  const lastCompletedTurnIdRef = useRef(null)
  const playingTurnIdRef = useRef(null)
  const pendingBargeInRef = useRef(null)
  const startVoiceInputRef = useRef(null)
  const greetedRef = useRef(false)
  const transcriptRef = useRef(transcript)
  transcriptRef.current = transcript

  const notify = useCallback((text) => {
    setNotice(text)
    setAnnouncement(text)
  }, [])

  const notifyCopilot = useCallback((text) => {
    setCopilotNotice(text)
    setAnnouncement(text)
  }, [])

  const activity = useCallback(() => {
    lastActivityRef.current = Date.now()
  }, [])

  const notifyClock = useCallback(() => {
    for (const listener of clockListenersRef.current) listener()
  }, [])

  const notifyCode = useCallback(() => {
    for (const listener of codeListenersRef.current) listener()
  }, [])

  const subscribeCode = useCallback((listener) => {
    codeListenersRef.current.add(listener)
    return () => {
      codeListenersRef.current.delete(listener)
    }
  }, [])

  const getCode = useCallback((lang) => {
    const key = lang ?? languageRef.current
    return codeByLangRef.current[key] ?? ''
  }, [])

  const getWhiteboardScene = useCallback(() => whiteboardSceneRef.current, [])

  const registerWhiteboardFlush = useCallback((fn) => {
    whiteboardFlushRef.current = fn
    return () => {
      if (whiteboardFlushRef.current === fn) {
        whiteboardFlushRef.current = null
      }
    }
  }, [])

  const flushWhiteboard = useCallback(() => {
    whiteboardFlushRef.current?.()
  }, [])

  const notifyDraft = useCallback(() => {
    for (const listener of draftListenersRef.current) listener()
  }, [])

  const subscribeDraft = useCallback((listener) => {
    draftListenersRef.current.add(listener)
    return () => {
      draftListenersRef.current.delete(listener)
    }
  }, [])

  const getDraft = useCallback(() => draftRef.current, [])

  const setDraft = useCallback(
    (nextOrUpdater) => {
      const next =
        typeof nextOrUpdater === 'function' ? nextOrUpdater(draftRef.current) : nextOrUpdater
      if (Object.is(next, draftRef.current)) return
      draftRef.current = next
      notifyDraft()
    },
    [notifyDraft]
  )

  const notifyCopilotDraft = useCallback(() => {
    for (const listener of copilotDraftListenersRef.current) listener()
  }, [])

  const subscribeCopilotDraft = useCallback((listener) => {
    copilotDraftListenersRef.current.add(listener)
    return () => {
      copilotDraftListenersRef.current.delete(listener)
    }
  }, [])

  const getCopilotDraft = useCallback(() => copilotDraftRef.current, [])

  const setCopilotDraft = useCallback(
    (nextOrUpdater) => {
      const next =
        typeof nextOrUpdater === 'function'
          ? nextOrUpdater(copilotDraftRef.current)
          : nextOrUpdater
      if (Object.is(next, copilotDraftRef.current)) return
      copilotDraftRef.current = next
      notifyCopilotDraft()
    },
    [notifyCopilotDraft]
  )

  const updateSaveStatus = useCallback((next) => {
    if (saveStatusRef.current === next) return
    saveStatusRef.current = next
    setSaveStatus(next)
  }, [])

  const clearDraftWriteTimer = useCallback(() => {
    if (draftWriteTimerRef.current != null) {
      clearTimeout(draftWriteTimerRef.current)
      draftWriteTimerRef.current = null
    }
  }, [])

  const flushLocalDraft = useCallback(() => {
    clearDraftWriteTimer()
    const pending = pendingDraftRef.current
    if (!pending) return
    pendingDraftRef.current = null
    writeLiveSessionDraft(pending.sessionId, pending.payload)
  }, [clearDraftWriteTimer])

  const scheduleLocalDraft = useCallback(
    (sessionId, payload) => {
      if (!sessionId) return
      pendingDraftRef.current = { sessionId, payload }
      clearDraftWriteTimer()
      draftWriteTimerRef.current = setTimeout(() => {
        draftWriteTimerRef.current = null
        const pending = pendingDraftRef.current
        if (!pending) return
        pendingDraftRef.current = null
        writeLiveSessionDraft(pending.sessionId, pending.payload)
      }, DRAFT_DEBOUNCE_MS)
    },
    [clearDraftWriteTimer]
  )

  const setClockRemaining = useCallback(
    (sec, anchorDeadline = true) => {
      const next = Math.max(0, Math.round(sec))
      remainingRef.current = next
      deadlineMsRef.current = anchorDeadline ? Date.now() + next * 1000 : null
      notifyClock()
    },
    [notifyClock]
  )

  const clearSnapshotTimer = useCallback(() => {
    if (snapshotTimerRef.current != null) {
      clearTimeout(snapshotTimerRef.current)
      snapshotTimerRef.current = null
    }
  }, [])

  const stopVoiceCapture = useCallback(() => {
    sttRef.current?.abort()
    groqRecorderRef.current?.clearRecorder()
    setListening(false)
    setMicOn(false)
    setInterim('')
  }, [])

  const buildLocalDraftPayload = useCallback(() => {
    const payload = {
      code: codeRef.current,
      language: languageRef.current,
      updatedAt: Date.now(),
    }
    if (modeRef.current === 'discussion') {
      payload.whiteboardScene = whiteboardSceneRef.current
      payload.whiteboardSummary = whiteboardSummaryRef.current
      payload.whiteboardElementCount = whiteboardElementCountRef.current
    }
    return payload
  }, [])

  const persistLocalDraft = useCallback(
    (sid) => {
      if (!sid) return
      scheduleLocalDraft(sid, buildLocalDraftPayload())
    },
    [buildLocalDraftPayload, scheduleLocalDraft]
  )


  const flushSnapshot = useCallback(async () => {
    flushWhiteboard()
    clearSnapshotTimer()
    const sid = sessionRef.current
    const sendCode = dirtyRef.current
    const sendWhiteboard = whiteboardDirtyRef.current && modeRef.current === 'discussion'
    if (!sid || endedRef.current || pausedRef.current || (!sendCode && !sendWhiteboard)) return false
    const code = codeRef.current
    const lang = languageRef.current
    const wbScene = whiteboardSceneRef.current
    const wbSummary = whiteboardSummaryRef.current
    const wbCount = whiteboardElementCountRef.current
    const events = []
    if (sendCode) {
      const summary = diffSummary(lastSnapshotRef.current, code)
      events.push({ type: 'CODE_SNAPSHOT', code, language: lang, diff_summary: summary })
    }
    if (sendWhiteboard) {
      events.push({
        type: 'WHITEBOARD_SNAPSHOT',
        scene_json: wbScene,
        summary: wbSummary,
        element_count: wbCount,
      })
    }
    updateSaveStatus('saving')
    try {
      await api.post(`${LIVE_BASE}/${sid}/events`, { events })
      if (sendCode) {
        lastSnapshotRef.current = code
        if (codeRef.current === code && languageRef.current === lang) {
          dirtyRef.current = false
        }
      }
      if (sendWhiteboard) {
        lastWhiteboardSnapshotRef.current = wbScene
        if (whiteboardSceneRef.current === wbScene) {
          whiteboardDirtyRef.current = false
        }
      }
      if (!dirtyRef.current && !whiteboardDirtyRef.current) {
        clearDraftWriteTimer()
        pendingDraftRef.current = null
        clearLiveSessionDraft(sid)
        updateSaveStatus('saved')
        setLastSavedAt(Date.now())
      }
      return true
    } catch {
      updateSaveStatus('error')
      if (!endedRef.current && !pausedRef.current && snapshotTimerRef.current == null) {
        snapshotTimerRef.current = setTimeout(() => {
          snapshotTimerRef.current = null
          void flushSnapshotRef.current?.()
        }, SNAPSHOT_DEBOUNCE_MS * 2)
      }
      return false
    }
  }, [clearDraftWriteTimer, clearSnapshotTimer, flushWhiteboard, updateSaveStatus])
  flushSnapshotRef.current = flushSnapshot

  const scheduleSnapshot = useCallback(() => {
    clearSnapshotTimer()
    const sid = sessionRef.current
    if (!sid || endedRef.current || pausedRef.current) return
    snapshotTimerRef.current = setTimeout(() => {
      snapshotTimerRef.current = null
      void flushSnapshotRef.current?.()
    }, SNAPSHOT_DEBOUNCE_MS)
  }, [clearSnapshotTimer])

  const enterWrapUp = useCallback(
    (reason) => {
      if (endedRef.current || wrapUpRef.current) return
      flushWhiteboard()
      wrapUpRef.current = true
      setWrapUp(true)
      setWrapUpReason(reason)
      stopVoiceCapture()
      queuedRef.current = []
      setQueuedCount(0)
      setAnnouncement(
        reason === 'time_expired'
          ? 'Interview time is up. Review and submit for evaluation.'
          : 'Interview complete. Submit for evaluation.'
      )
      if (!pausedRef.current && (dirtyRef.current || whiteboardDirtyRef.current)) {
        void flushSnapshotRef.current?.()
      }
    },
    [flushWhiteboard, stopVoiceCapture]
  )

  const reconcileClock = useCallback(() => {
    if (deadlineMsRef.current == null || pausedRef.current) return
    const next = Math.max(0, Math.round((deadlineMsRef.current - Date.now()) / 1000))
    if (next !== remainingRef.current) {
      remainingRef.current = next
      notifyClock()
    }
    if (next === 0 && !endedRef.current && !wrapUpRef.current) {
      deadlineMsRef.current = null
      enterWrapUp('time_expired')
    }
  }, [enterWrapUp, notifyClock])

  const subscribeClock = useCallback((listener) => {
    clockListenersRef.current.add(listener)
    return () => {
      clockListenersRef.current.delete(listener)
    }
  }, [])

  const getRemainingSec = useCallback(() => remainingRef.current, [])

  const notifyTurnStream = useCallback(() => {
    for (const listener of turnStreamListenersRef.current) listener()
  }, [])

  const clearTurnStream = useCallback(
    (expectedRunId) => {
      if (expectedRunId !== undefined && turnStreamRunIdRef.current !== expectedRunId) return
      if (expectedRunId === undefined) turnStreamRunIdRef.current += 1
      if (turnStreamRafRef.current != null) {
        cancelAnimationFrame(turnStreamRafRef.current)
        turnStreamRafRef.current = null
      }
      const hadSnapshot = turnStreamSnapshotRef.current !== null
      turnStreamBufferRef.current = null
      turnStreamSnapshotRef.current = null
      if (hadSnapshot) notifyTurnStream()
    },
    [notifyTurnStream]
  )

  const scheduleTurnStreamFlush = useCallback(() => {
    if (turnStreamRafRef.current != null) return
    turnStreamRafRef.current = requestAnimationFrame(() => {
      turnStreamRafRef.current = null
      const buf = turnStreamBufferRef.current
      turnStreamSnapshotRef.current = buf ? { ...buf } : null
      notifyTurnStream()
    })
  }, [notifyTurnStream])

  const subscribeTurnStream = useCallback((listener) => {
    turnStreamListenersRef.current.add(listener)
    return () => {
      turnStreamListenersRef.current.delete(listener)
    }
  }, [])

  const getTurnStreamSnapshot = useCallback(() => turnStreamSnapshotRef.current, [])

  const notifyCopilotStream = useCallback(() => {
    for (const listener of copilotStreamListenersRef.current) listener()
  }, [])

  const clearCopilotStream = useCallback(
    (expectedRunId) => {
      if (expectedRunId !== undefined && copilotStreamRunIdRef.current !== expectedRunId) return
      if (expectedRunId === undefined) copilotStreamRunIdRef.current += 1
      if (copilotStreamRafRef.current != null) {
        cancelAnimationFrame(copilotStreamRafRef.current)
        copilotStreamRafRef.current = null
      }
      const hadSnapshot = copilotStreamSnapshotRef.current !== null
      copilotStreamBufferRef.current = null
      copilotStreamSnapshotRef.current = null
      if (hadSnapshot) notifyCopilotStream()
    },
    [notifyCopilotStream]
  )

  const scheduleCopilotStreamFlush = useCallback(() => {
    if (copilotStreamRafRef.current != null) return
    copilotStreamRafRef.current = requestAnimationFrame(() => {
      copilotStreamRafRef.current = null
      const buf = copilotStreamBufferRef.current
      copilotStreamSnapshotRef.current = buf ? { ...buf } : null
      notifyCopilotStream()
    })
  }, [notifyCopilotStream])

  const subscribeCopilotStream = useCallback((listener) => {
    copilotStreamListenersRef.current.add(listener)
    return () => {
      copilotStreamListenersRef.current.delete(listener)
    }
  }, [])

  const getCopilotStreamSnapshot = useCallback(() => copilotStreamSnapshotRef.current, [])

  const clock = useCallback(() => {
    const remaining =
      deadlineMsRef.current != null
        ? Math.max(0, Math.round((deadlineMsRef.current - Date.now()) / 1000))
        : remainingRef.current
    remainingRef.current = remaining
    return elapsedClock(durationRef.current, remaining)
  }, [])

  const ensureTTS = useCallback(() => {
    if (!ttsRef.current) {
      ttsRef.current = new SpeechSynthesisTTS()
      ttsRef.current.onSpeakingChange = (speaking) => {
        if (!streamingRef.current) setPresence(speaking ? 'speaking' : 'listening')
      }
      ttsRef.current.setMuted(!speakerOnRef.current)
    }
    return ttsRef.current
  }, [])

  const isSpeaking = useCallback(() => ttsRef.current?.isSpeaking() ?? false, [])

  const bargeIn = useCallback(() => {
    const wasSpeaking = isSpeaking()
    const wasStreaming = streamingRef.current
    if (!wasSpeaking && !wasStreaming) return false
    const tts = ensureTTS()
    const heard = tts.heardText()
    tts.stop()
    turnAbortRef.current?.abort()
    turnAbortRef.current = null
    streamingRef.current = false
    // Only annotate when cutting off a *completed* turn's playback — a
    // mid-stream cut has no stored interviewer row to annotate yet.
    if (wasSpeaking && lastCompletedTurnIdRef.current && playingTurnIdRef.current === lastCompletedTurnIdRef.current) {
      pendingBargeInRef.current = { interrupted_turn_id: lastCompletedTurnIdRef.current, heard_text: heard }
    }
    playingTurnIdRef.current = null
    return true
  }, [ensureTTS, isSpeaking])

  const runTurn = useCallback(
    async (trigger, text) => {
      const sid = sessionRef.current
      if (!sid || streamingRef.current || endedRef.current || pausedRef.current || wrapUpRef.current)
        return
      if (isSpeaking()) bargeIn()
      streamingRef.current = true
      setPresence('thinking')
      notify('')
      const tts = ensureTTS()
      tts.resetTurn()
      playingTurnIdRef.current = null
      const ac = new AbortController()
      turnAbortRef.current = ac
      const candidateId = text ? ++idRef.current : null
      if (text) setTranscript((t) => [...t, { id: candidateId, role: 'candidate', text, ts: clock() }])
      clearTurnStream()
      const runId = turnStreamRunIdRef.current
      const runEpoch = resetEpochRef.current
      let iviewId = 0
      let iviewTs = ''
      let acc = ''

      const bargeInPayload = trigger === 'USER_MESSAGE' ? pendingBargeInRef.current : null
      if (bargeInPayload) pendingBargeInRef.current = null

      try {
        await streamNamedSse(
          'liveTurn',
          { sessionId: sid },
          {
            trigger,
            text,
            current_code: codeRef.current,
            client_ts: clock(),
            ...(bargeInPayload ? { barge_in: bargeInPayload } : {}),
          },
          {
            signal: ac.signal,
            onEvent: (event, data) => {
              if (event === 'state_sync') {
                phaseRef.current = data.phase
                setPhase(data.phase)
                setClockRemaining(data.remaining_sec, true)
              } else if (event === 'token') {
                const delta = data.delta || ''
                acc += delta
                if (iviewId === 0) {
                  iviewId = ++idRef.current
                  iviewTs = clock()
                }
                turnStreamBufferRef.current = { id: iviewId, text: acc, ts: iviewTs }
                scheduleTurnStreamFlush()
              } else if (event === 'sentence') {
                tts.speakSentence(data.text || '')
              } else if (event === 'turn_complete') {
                lastCompletedTurnIdRef.current = String(data.turn_id ?? '') || null
                playingTurnIdRef.current = lastCompletedTurnIdRef.current
                if (!speakerOnRef.current) setAnnouncement(acc)
                if (data?.phase_ended) {
                  enterWrapUp('phase_ended')
                }
              } else if (event === 'error') {
                notify(String(data.message ?? 'Connection hiccup — try saying that again.'))
                setPresence('listening')
              }
            },
          }
        )
      } catch (err) {
        if (err?.name !== 'AbortError') {
          // A pacing rejection (429) happens before the server stores the
          // turn, so the optimistic bubble is a phantom: take it back and
          // put the text in the composer rather than pretending it was sent.
          const status = err?.status ?? err?.response?.status
          if (status === 429 && candidateId != null) {
            setTranscript((t) => t.filter((turn) => turn.id !== candidateId))
            setDraft((current) => (current ? current : text))
          }
          notify(getApiError(err, 'Connection hiccup — try saying that again.'))
          setPresence('listening')
        }
      } finally {
        clearTurnStream(runId)
        if (iviewId !== 0 && resetEpochRef.current === runEpoch) {
          const finalTurn = { id: iviewId, role: 'interviewer', text: acc, ts: iviewTs }
          setTranscript((t) => [...t, finalTurn])
        }
        streamingRef.current = false
        if (!isSpeaking()) setPresence('listening')
        turnAbortRef.current = null
        lastActivityRef.current = Date.now()
        const next = queuedRef.current.shift()
        if (next !== undefined && !endedRef.current && !pausedRef.current) {
          setQueuedCount(queuedRef.current.length)
          queueMicrotask(() => {
            void runTurnRef.current('USER_MESSAGE', next)
          })
        }
      }
    },
    [
      bargeIn,
      clearTurnStream,
      clock,
      ensureTTS,
      enterWrapUp,
      isSpeaking,
      notify,
      scheduleTurnStreamFlush,
      setClockRemaining,
      setDraft,
    ]
  )

  const runTurnRef = useRef(runTurn)
  runTurnRef.current = runTurn

  const sendGreeting = useCallback(() => {
    if (greetedRef.current || endedRef.current || pausedRef.current) return
    greetedRef.current = true
    void runTurnRef.current('USER_MESSAGE', '')
  }, [])

  const loadProblems = useCallback(async ({ jobId = null, roleTitle = '', roleSkills = [] } = {}) => {
    try {
      // Role precedence is the server's: a job id wins over the manual role,
      // and with neither the applicant's resume target_role is used. A hidden
      // job answers 404 and lands in the catch below, leaving the previous
      // selection intact.
      const params = new URLSearchParams()
      if (jobId) {
        params.set('job_id', jobId)
      } else if (roleTitle) {
        params.set('role_title', roleTitle)
        if (roleSkills.length) params.set('role_skills', roleSkills.join(','))
      }
      const query = params.toString()
      const { data } = await api.get(`${LIVE_BASE}/problems${query ? `?${query}` : ''}`)
      setProblems(data.problems || [])
      setRanked(data.ranked || [])
      setRoles(data.roles || [])
      setRole(data.role || null)
      setRecommendedMode(data.recommended_mode || 'coding')
      setExecutionEnabled(!!data.execution_enabled)
      setSuggestedSlug(data.suggested_slug || null)
      setSuggestionSource(data.suggested_for_job ? 'job' : 'resume')
      setNeedsProfile(false)
      setProblemsError('')
      return data
    } catch (err) {
      // Only the "no Applicants row yet" 404 is a setup state; a hidden job
      // is also a 404 and must not be reported as a missing profile.
      const detail = getApiError(err, '')
      const missingProfile =
        err?.response?.status === 404 && /applicant profile not found/i.test(detail)
      setNeedsProfile(missingProfile)
      setProblemsError(
        missingProfile
          ? ''
          : getApiError(err, 'Could not load interview problems. Please try again.')
      )
      return null
    }
  }, [])

  const refreshHistory = useCallback(async () => {
    try {
      const { data } = await api.get(`${LIVE_BASE}/history`)
      setHistory(Array.isArray(data) ? data : [])
      setHistoryError('')
      return data
    } catch (err) {
      setHistory([])
      setHistoryError(getApiError(err, 'Could not load recent interviews. Please try again.'))
      return []
    }
  }, [])

  const refreshActive = useCallback(async () => {
    const { data } = await api.get(`${LIVE_BASE}/active`)
    return data
  }, [])

  const fetchSession = useCallback(async (sessionId) => {
    const { data } = await api.get(`${LIVE_BASE}/${encodeURIComponent(sessionId)}`)
    return data
  }, [])

  /** Lobby join: create (flat-credit charge server-side) + start, then the
   *  workspace page resumes from /active. Errors propagate with a readable
   *  message (402 insufficient credits etc.) for the lobby to render.
   *
   *  The role and the mode are decided by the chosen bank item: `mode` is a
   *  property of the problem/scenario, so the client cannot claim a discussion
   *  session for a coding problem. */
  const join = useCallback(
    async ({
      problemSlug = 'rate-limiter',
      language = 'python',
      jobId = null,
      roleTitle = '',
      roleSkills = [],
    } = {}) => {
      const payload = { problem_slug: problemSlug, language }
      if (jobId) {
        payload.job_id = jobId
      } else if (roleTitle) {
        payload.role_title = roleTitle
        if (roleSkills.length) payload.role_skills = roleSkills
      }
      const { data: created } = await api.post(`${LIVE_BASE}/sessions`, payload)
      // The flat 10-credit charge happens at create; the wallet reads a cached
      // entry, so it must be told before the workspace swaps the layout away.
      invalidate(CACHE_KEYS.credits)
      invalidate(CACHE_KEYS.liveInterviewHistory)
      const sessionMode = created.mode || 'coding'
      modeRef.current = sessionMode
      setMode(sessionMode)
      setRole(created.role || null)
      setExecutionEnabled(!!created.execution_enabled && sessionMode === 'coding')
      languageRef.current = sessionMode !== 'coding' ? 'notes' : language
      sessionRef.current = created.session_id
      // /sessions reuses a CREATED/ACTIVE/PAUSED session; only a newly CREATED
      // session needs /start (a paused session would 409 and must open paused).
      if ((created.status || 'created') === 'created') {
        await api.post(`${LIVE_BASE}/${created.session_id}/start`)
      }
      return created
    },
    []
  )

  const resumeFrom = useCallback(
    async (state) => {
      // CREATED-session resume guard: an unstarted paid session returned by
      // GET /active must be started before any turn, or the first turn 409s.
      if (state.status === 'created') {
        await api.post(`${LIVE_BASE}/${state.session_id}/start`)
      }
      const isPaused = state.status === 'paused'
      const sessionMode = state.mode || 'coding'
      const isNonCoding = sessionMode !== 'coding'
      const serverLang = isNonCoding ? 'notes' : state.language
      modeRef.current = sessionMode
      setMode(sessionMode)
      setRole(state.role || null)
      greetedRef.current = false
      pausedRef.current = isPaused
      setPaused(isPaused)
      setPauseError('')
      wrapUpRef.current = false
      setWrapUp(false)
      setWrapUpReason(null)
      sessionRef.current = state.session_id
      durationRef.current = state.duration_sec
      setClockRemaining(state.remaining_sec, !isPaused && state.remaining_sec > 0)
      // The Notepad's current_code is '' until the first snapshot lands;
      // falling back to '' would blank the starter code on every fresh
      // join/resume (found by real run). Only a non-empty snapshot wins.
      const serverCode = state.code || (state.initial_code || {})[serverLang] || ''
      const serverWhiteboardScene =
        sessionMode === 'discussion' && typeof state.whiteboard?.scene_json === 'string'
          ? state.whiteboard.scene_json
          : ''
      const serverWhiteboardSummary =
        sessionMode === 'discussion' && typeof state.whiteboard?.summary === 'string'
          ? state.whiteboard.summary
          : ''
      const serverWhiteboardCount =
        sessionMode === 'discussion' && typeof state.whiteboard?.element_count === 'number'
          ? state.whiteboard.element_count
          : 0
      const localDraft = readLiveSessionDraft(state.session_id)
      const draftLang =
        isNonCoding
          ? 'notes'
          : typeof localDraft?.language === 'string' && localDraft.language
            ? localDraft.language
            : serverLang
      const draftMatchesServer =
        localDraft !== null &&
        typeof localDraft.code === 'string' &&
        draftLang === serverLang &&
        localDraft.code === serverCode
      const hasLocalDraft =
        localDraft !== null &&
        typeof localDraft.code === 'string' &&
        !draftMatchesServer &&
        (isNonCoding || draftLang !== serverLang || localDraft.code !== serverCode)
      const hasLocalWhiteboardDraft =
        sessionMode === 'discussion' &&
        localDraft !== null &&
        typeof localDraft.whiteboardScene === 'string' &&
        localDraft.whiteboardScene !== serverWhiteboardScene
      if (localDraft && !hasLocalDraft && !hasLocalWhiteboardDraft) {
        clearLiveSessionDraft(state.session_id)
      }
      const resolvedLang = hasLocalDraft ? draftLang : serverLang
      const resumedCode = hasLocalDraft ? localDraft.code : serverCode
      const resumedWhiteboardScene = hasLocalWhiteboardDraft
        ? localDraft.whiteboardScene
        : serverWhiteboardScene
      const resumedWhiteboardSummary = hasLocalWhiteboardDraft
        ? localDraft.whiteboardSummary || ''
        : serverWhiteboardSummary
      const resumedWhiteboardCount = hasLocalWhiteboardDraft
        ? Number(localDraft.whiteboardElementCount) || 0
        : serverWhiteboardCount
      clearDraftWriteTimer()
      pendingDraftRef.current = null
      languageRef.current = resolvedLang
      codeRef.current = resumedCode
      lastSnapshotRef.current = serverCode
      dirtyRef.current = hasLocalDraft
      whiteboardSceneRef.current = resumedWhiteboardScene
      whiteboardSummaryRef.current = resumedWhiteboardSummary
      whiteboardElementCountRef.current = resumedWhiteboardCount
      lastWhiteboardSnapshotRef.current = serverWhiteboardScene
      whiteboardDirtyRef.current = hasLocalWhiteboardDraft
      const hasAnyLocalDraft = hasLocalDraft || hasLocalWhiteboardDraft
      updateSaveStatus(hasAnyLocalDraft ? 'idle' : 'saved')
      setLastSavedAt(hasAnyLocalDraft ? null : Date.now())
      phaseRef.current = state.phase
      lastActivityRef.current = Date.now()
      setSession({
        session_id: state.session_id,
        status: isPaused ? 'paused' : 'active',
        duration_sec: state.duration_sec,
        language: resolvedLang,
        problem: state.problem,
        initial_code: state.initial_code,
        mode: sessionMode,
        role: state.role || null,
      })
      setExecutionEnabled(!!state.execution_enabled && sessionMode === 'coding')
      setLanguage(resolvedLang)
      const nextCodeByLang =
        isNonCoding
          ? { notes: resumedCode }
          : { ...(state.initial_code || {}), [resolvedLang]: resumedCode }
      codeByLangRef.current = nextCodeByLang
      notifyCode()
      setPhase(state.phase)
      setPresence('listening')
      setNotice('')
      setCopilotNotice('')
      setAnnouncement('')
      clearTurnStream()
      clearCopilotStream()
      const restoredTranscript = (state.transcript || []).map((t) => ({
        id: ++idRef.current,
        role: t.role,
        text: t.text,
        ts: t.ts,
      }))
      transcriptRef.current = restoredTranscript
      setTranscript(restoredTranscript)
      const restoredCopilot = []
      for (const entry of state.copilot_log || []) {
        if (entry.prompt) {
          restoredCopilot.push({
            id: ++idRef.current,
            role: 'user',
            text: entry.prompt,
            ts: entry.ts || '',
          })
        }
        if (entry.response) {
          restoredCopilot.push({
            id: ++idRef.current,
            role: 'assistant',
            text: entry.response,
            prompt: entry.prompt || '',
            ts: entry.ts || '',
          })
        }
      }
      setCopilot(restoredCopilot)
      if (!isPaused && state.remaining_sec <= 0) {
        enterWrapUp('time_expired')
      } else if (hasAnyLocalDraft && !isPaused) {
        scheduleSnapshot()
      }
    },
    [
      clearCopilotStream,
      clearDraftWriteTimer,
      clearTurnStream,
      enterWrapUp,
      notifyCode,
      scheduleSnapshot,
      setClockRemaining,
      updateSaveStatus,
    ]
  )

  const pauseSession = useCallback(async () => {
    const sid = sessionRef.current
    if (!sid || pausedRef.current || endedRef.current || pauseBusyRef.current) return false
    // Drain any debounced whiteboard stroke / local draft BEFORE locking edits for
    // the pause request. Once pauseBusy is set, the workspace is read-only and
    // onChange guards reject late strokes, so nothing can be dropped between the
    // flush and the paused state transition.
    flushWhiteboard()
    flushLocalDraft()
    pauseBusyRef.current = true
    setPauseBusy(true)
    setPauseError('')
    try {
      if (dirtyRef.current || whiteboardDirtyRef.current) {
        await flushSnapshotRef.current?.()
      }
      const { data } = await api.post(`${LIVE_BASE}/${sid}/pause`)
      clearSnapshotTimer()
      turnAbortRef.current?.abort()
      copilotAbortRef.current?.abort()
      streamingRef.current = false
      copilotBusyRef.current = false
      setCopilotBusy(false)
      queuedRef.current = []
      setQueuedCount(0)
      stopVoiceCapture()
      ensureTTS().stop()
      setPresence('listening')
      pausedRef.current = true
      setPaused(true)
      if (transcriptRef.current.length === 0) {
        greetedRef.current = false
      }
      const remaining =
        typeof data?.remaining_sec === 'number' ? data.remaining_sec : remainingRef.current
      setClockRemaining(remaining, false)
      setSession((prev) => (prev ? { ...prev, status: 'paused' } : prev))
      setAnnouncement('Interview paused.')
      return true
    } catch (err) {
      const message = getApiError(err, 'Could not pause the interview. Please try again.')
      setPauseError(message)
      setAnnouncement(message)
      return false
    } finally {
      pauseBusyRef.current = false
      setPauseBusy(false)
    }
  }, [clearSnapshotTimer, ensureTTS, flushLocalDraft, flushWhiteboard, setClockRemaining, stopVoiceCapture])

  const resumeSession = useCallback(async () => {
    const sid = sessionRef.current
    if (!sid || !pausedRef.current || endedRef.current || pauseBusyRef.current) return false
    pauseBusyRef.current = true
    setPauseBusy(true)
    setPauseError('')
    try {
      const { data } = await api.post(`${LIVE_BASE}/${sid}/resume`)
      pausedRef.current = false
      setPaused(false)
      const remaining =
        typeof data?.remaining_sec === 'number' ? data.remaining_sec : remainingRef.current
      setClockRemaining(remaining, remaining > 0)
      setSession((prev) => (prev ? { ...prev, status: 'active' } : prev))
      lastActivityRef.current = Date.now()
      if (remaining <= 0) {
        enterWrapUp('time_expired')
      } else {
        if (dirtyRef.current || whiteboardDirtyRef.current) {
          scheduleSnapshot()
        }
        if (transcriptRef.current.length === 0) {
          sendGreeting()
        }
      }
      setAnnouncement('Interview resumed.')
      return true
    } catch (err) {
      const message = getApiError(err, 'Could not resume the interview. Please try again.')
      setPauseError(message)
      setAnnouncement(message)
      return false
    } finally {
      pauseBusyRef.current = false
      setPauseBusy(false)
    }
  }, [enterWrapUp, scheduleSnapshot, sendGreeting, setClockRemaining])

  const send = useCallback(
    (text) => {
      const trimmed = (text || '').trim()
      if (!trimmed || endedRef.current || pausedRef.current || wrapUpRef.current) return false
      activity()
      if (streamingRef.current) {
        queuedRef.current.push(trimmed)
        setQueuedCount(queuedRef.current.length)
        notify('Queued - your reply will send when the interviewer finishes.')
        return true
      }
      void runTurn('USER_MESSAGE', trimmed)
      return true
    },
    [activity, notify, runTurn]
  )

  const autoSendFinal = useCallback(
    (text) => {
      const trimmed = (text || '').trim()
      if (!trimmed || endedRef.current || pausedRef.current || wrapUpRef.current) return
      activity()
      if (streamingRef.current) {
        queuedRef.current.push(trimmed)
        setQueuedCount(queuedRef.current.length)
        return
      }
      void runTurnRef.current('USER_MESSAGE', trimmed)
    },
    [activity]
  )

  const voiceStatus = sttSupported ? (listening ? 'recording' : 'idle') : groqRecorder.status

  useEffect(() => {
    if (sttSupported) return
    if (groqRecorder.status !== 'recording') {
      setListening(false)
      setMicOn(false)
    }
  }, [sttSupported, groqRecorder.status])

  const startListening = useCallback(() => {
    if (!sttRef.current) sttRef.current = new BrowserSTT()
    sttRef.current.start({
      onInterim: setInterim,
      onFinal: autoSendFinal,
      onError: notify,
      onListeningChange: (listeningNow) => {
        setListening(listeningNow)
        setMicOn(listeningNow)
        if (!listeningNow) setInterim('')
      },
    })
    activity()
  }, [activity, autoSendFinal, notify])

  const stopListening = useCallback(() => {
    sttRef.current?.stop()
  }, [])

  const startGroqListening = useCallback(async () => {
    const recorder = groqRecorderRef.current
    if (!recorder || recorder.status === 'starting' || recorder.status === 'transcribing') {
      return false
    }
    const started = await recorder.startRecording(
      () => {},
      (result) => {
        setListening(false)
        setMicOn(false)
        if (result?.success && result.text?.trim()) {
          autoSendFinal(result.text)
          notify('55-second recording limit reached. Sending your transcribed answer.')
        } else if (result?.error) {
          notify(result.error)
        } else {
          notify('55-second recording limit reached.')
        }
      }
    )
    if (!started) {
      setListening(false)
      setMicOn(false)
      const errMsg = groqRecorderRef.current?.errorRef?.current || groqRecorderRef.current?.error
      if (errMsg) notify(errMsg)
      return false
    }
    setListening(true)
    setMicOn(true)
    notify('')
    activity()
    return true
  }, [activity, autoSendFinal, notify])

  const stopGroqListening = useCallback(async () => {
    const recorder = groqRecorderRef.current
    setListening(false)
    setMicOn(false)
    const result = await recorder.stopRecording()
    if (result?.success && result.text) autoSendFinal(result.text)
    else if (result?.error) notify(result.error)
  }, [autoSendFinal, notify])

  const startVoiceInput = useCallback(() => {
    if (pausedRef.current || wrapUpRef.current || endedRef.current) return
    if (sttSupported) {
      startListening()
    } else {
      void startGroqListening()
    }
  }, [startGroqListening, startListening, sttSupported])
  startVoiceInputRef.current = startVoiceInput

  const interrupt = useCallback(() => {
    if (pausedRef.current || endedRef.current) return
    const had = bargeIn()
    setPresence('listening')
    lastActivityRef.current = Date.now()
    const next = queuedRef.current.shift()
    if (next !== undefined && !endedRef.current && !pausedRef.current) {
      setQueuedCount(queuedRef.current.length)
      queueMicrotask(() => {
        void runTurnRef.current('USER_MESSAGE', next)
      })
    } else if (had && !wrapUpRef.current) {
      startVoiceInputRef.current?.()
    }
  }, [bargeIn])

  const toggleMic = useCallback(() => {
    if (pausedRef.current || wrapUpRef.current || endedRef.current) return
    const recorderStatus = groqRecorderRef.current?.status
    if (!sttSupported && (recorderStatus === 'starting' || recorderStatus === 'transcribing')) {
      return
    }
    if (streamingRef.current || isSpeaking()) {
      interrupt()
      return
    }
    const browserListening = sttRef.current?.isListening
    const groqListening = recorderStatus === 'recording'
    if (browserListening) {
      stopListening()
      return
    }
    if (groqListening) {
      void stopGroqListening()
      return
    }
    startVoiceInput()
  }, [interrupt, isSpeaking, startVoiceInput, stopGroqListening, stopListening, sttSupported])

  const toggleSpeaker = useCallback(() => {
    setSpeakerOn((s) => {
      const next = !s
      speakerOnRef.current = next
      ensureTTS().setMuted(!next)
      return next
    })
  }, [ensureTTS])

  const testVoice = useCallback(() => {
    const tts = ensureTTS()
    tts.resetTurn()
    tts.speakSentence('Hello — this is how I will sound during your interview.')
  }, [ensureTTS])

  const runCode = useCallback(async () => {
    const sid = sessionRef.current
    if (
      !sid ||
      runningRef.current ||
      pausedRef.current ||
      endedRef.current ||
      wrapUpRef.current ||
      modeRef.current !== 'coding'
    )
      return
    runningRef.current = true
    setRunning(true)
    activity()
    try {
      const { data } = await api.post(`${LIVE_BASE}/${sid}/execute`, {
        language: languageRef.current,
        code: codeRef.current,
      })
      setRunResult(data)
      if (data.should_trigger_interviewer && !streamingRef.current) {
        void runTurnRef.current('FAILURE_TRIGGER', '')
      }
    } catch (err) {
      setRunResult({
        passed: 0,
        failed: 1,
        exec_time_ms: 0,
        cases: [{ name: 'execution', passed: false, error: 'Code runner unavailable.' }],
        console_output: getApiError(err, String(err)),
        should_trigger_interviewer: false,
      })
    } finally {
      runningRef.current = false
      setRunning(false)
    }
  }, [activity])

  const askCopilot = useCallback(async (prompt) => {
    const sid = sessionRef.current
    const trimmed = (prompt || '').trim()
    // Non-coding sessions have no assistant server-side; never open the stream.
    if (
      !sid ||
      !trimmed ||
      copilotBusyRef.current ||
      pausedRef.current ||
      endedRef.current ||
      wrapUpRef.current ||
      modeRef.current !== 'coding'
    )
      return false
    copilotBusyRef.current = true
    setCopilotBusy(true)
    setCopilotNotice('')
    const userMsgId = ++idRef.current
    setCopilot((t) => [...t, { id: userMsgId, role: 'user', text: trimmed }])
    const ac = new AbortController()
    copilotAbortRef.current = ac
    clearCopilotStream()
    const runId = copilotStreamRunIdRef.current
    const runEpoch = resetEpochRef.current
    let acc = ''
    let msgId = 0
    let rolledBack = false
    const rollbackIfPreStream = () => {
      if (msgId !== 0 || rolledBack) return
      rolledBack = true
      setCopilot((t) => t.filter((m) => m.id !== userMsgId))
      setCopilotDraft((current) => (current ? current : trimmed))
    }
    try {
      await streamNamedSse(
        'liveCopilot',
        { sessionId: sid },
        { prompt: trimmed, current_code: codeRef.current },
        {
          signal: ac.signal,
          onEvent: (event, data) => {
            if (event === 'token') {
              acc += data.delta || ''
              if (msgId === 0) {
                msgId = ++idRef.current
              }
              copilotStreamBufferRef.current = { id: msgId, text: acc, prompt: trimmed }
              scheduleCopilotStreamFlush()
            } else if (event === 'error') {
              rollbackIfPreStream()
              notifyCopilot(String(data.message ?? 'The AI assistant is unreachable right now.'))
            }
          },
        }
      )
    } catch (err) {
      if (err?.name !== 'AbortError') {
        rollbackIfPreStream()
        notifyCopilot(getApiError(err, 'The AI assistant is unreachable right now.'))
      }
    } finally {
      clearCopilotStream(runId)
      if (msgId !== 0 && resetEpochRef.current === runEpoch) {
        const finalMsg = { id: msgId, role: 'assistant', text: acc, prompt: trimmed }
        setCopilot((t) => [...t, finalMsg])
      }
      copilotBusyRef.current = false
      copilotAbortRef.current = null
      setCopilotBusy(false)
      lastActivityRef.current = Date.now()
    }
    return !rolledBack
  }, [clearCopilotStream, notifyCopilot, scheduleCopilotStreamFlush, setCopilotDraft])

  const copySnippet = useCallback(
    async (prompt, text) => {
      await copyTextToClipboard(text)
      const sid = sessionRef.current
      if (sid) {
        void api
          .post(`${LIVE_BASE}/${sid}/events`, {
            events: [
              {
                type: 'AI_ASSIST_USED',
                prompt,
                response_summary: text.slice(0, 120),
                pasted: true,
                ts: clock(),
              },
            ],
          })
          .catch(() => {})
      }
    },
    [clock]
  )

  const onCodeChange = useCallback(
    (code) => {
      if (pausedRef.current || pauseBusyRef.current || endedRef.current || wrapUpRef.current) return
      const lang = languageRef.current
      codeRef.current = code
      codeByLangRef.current = { ...codeByLangRef.current, [lang]: code }
      notifyCode()
      dirtyRef.current = true
      updateSaveStatus('idle')
      persistLocalDraft(sessionRef.current)
      scheduleSnapshot()
      activity()
    },
    [activity, notifyCode, persistLocalDraft, scheduleSnapshot, updateSaveStatus]
  )

  const onWhiteboardChange = useCallback(
    (sceneJson, summary = '', elementCount = 0) => {
      if (
        pausedRef.current ||
        pauseBusyRef.current ||
        endedRef.current ||
        wrapUpRef.current ||
        modeRef.current !== 'discussion'
      ) {
        return
      }
      if (sceneJson === whiteboardSceneRef.current) return
      whiteboardSceneRef.current = sceneJson
      whiteboardSummaryRef.current = summary
      whiteboardElementCountRef.current = elementCount
      whiteboardDirtyRef.current = true
      updateSaveStatus('idle')
      persistLocalDraft(sessionRef.current)
      scheduleSnapshot()
      activity()
    },
    [
      activity,
      persistLocalDraft,
      scheduleSnapshot,
      updateSaveStatus,
    ]
  )

  const selectLanguage = useCallback(
    (lang) => {
      if (
        pausedRef.current ||
        endedRef.current ||
        wrapUpRef.current ||
        modeRef.current !== 'coding'
      ) {
        return
      }
      if (!lang || lang === languageRef.current) return
      const hadPendingDraft = pendingDraftRef.current !== null
      flushLocalDraft()
      const nextCode = codeByLangRef.current[lang] ?? ''
      languageRef.current = lang
      codeRef.current = nextCode
      setLanguage(lang)
      notifyCode()
      dirtyRef.current = true
      updateSaveStatus('idle')
      if (!hadPendingDraft) {
        scheduleLocalDraft(sessionRef.current, {
          code: nextCode,
          language: lang,
          updatedAt: Date.now(),
        })
        flushLocalDraft()
      }
      scheduleSnapshot()
      activity()
    },
    [activity, flushLocalDraft, notifyCode, scheduleLocalDraft, scheduleSnapshot, updateSaveStatus]
  )

  const endInterview = useCallback(async () => {
    if (endedRef.current) return
    flushWhiteboard()
    endedRef.current = true
    setEnded(true)
    flushLocalDraft()
    clearSnapshotTimer()
    turnAbortRef.current?.abort()
    copilotAbortRef.current?.abort()
    streamingRef.current = false
    queuedRef.current = []
    setQueuedCount(0)
    copilotBusyRef.current = false
    stopVoiceCapture()
    ensureTTS().stop()
    setPresence('listening')
    const sid = sessionRef.current
    if (sid) {
      try {
        const endPayload = { final_code: codeRef.current }
        if (modeRef.current === 'discussion') {
          endPayload.final_whiteboard = {
            scene_json: whiteboardSceneRef.current,
            summary: whiteboardSummaryRef.current,
            element_count: whiteboardElementCountRef.current,
          }
        }
        await api.post(`${LIVE_BASE}/${sid}/end`, endPayload)
        invalidate(CACHE_KEYS.liveInterviewHistory)
        clearDraftWriteTimer()
        pendingDraftRef.current = null
        clearLiveSessionDraft(sid)
        pausedRef.current = false
        setPaused(false)
      } catch (err) {
        endedRef.current = false
        setEnded(false)
        throw err
      }
    }
    return sid
  }, [clearDraftWriteTimer, clearSnapshotTimer, ensureTTS, flushLocalDraft, flushWhiteboard, stopVoiceCapture])

  const reset = useCallback(() => {
    resetEpochRef.current += 1
    clearDraftWriteTimer()
    pendingDraftRef.current = null
    clearSnapshotTimer()
    turnAbortRef.current?.abort()
    copilotAbortRef.current?.abort()
    clearTurnStream()
    clearCopilotStream()
    sessionRef.current = null
    endedRef.current = false
    pausedRef.current = false
    pauseBusyRef.current = false
    wrapUpRef.current = false
    greetedRef.current = false
    dirtyRef.current = false
    lastSnapshotRef.current = ''
    codeRef.current = ''
    codeByLangRef.current = { python: '', javascript: '', cpp: '' }
    notifyCode()
    whiteboardSceneRef.current = ''
    whiteboardSummaryRef.current = ''
    whiteboardElementCountRef.current = 0
    whiteboardDirtyRef.current = false
    lastWhiteboardSnapshotRef.current = ''
    phaseRef.current = 'INTRO'
    modeRef.current = 'coding'
    stopVoiceCapture()
    ensureTTS().stop()
    setSession(null)
    setMode('coding')
    setRole(null)
    setEnded(false)
    setPaused(false)
    setPauseBusy(false)
    setPauseError('')
    setWrapUp(false)
    setWrapUpReason(null)
    updateSaveStatus('idle')
    setLastSavedAt(null)
    transcriptRef.current = []
    setTranscript([])
    setCopilot([])
    setRunResult(null)
    setNotice('')
    setCopilotNotice('')
    setDraft('')
    setCopilotDraft('')
    setPhase('INTRO')
    setPresence('listening')
    durationRef.current = 2700
    setClockRemaining(2700, false)
    queuedRef.current = []
    setQueuedCount(0)
  }, [
    clearCopilotStream,
    clearDraftWriteTimer,
    clearSnapshotTimer,
    clearTurnStream,
    ensureTTS,
    notifyCode,
    setClockRemaining,
    setCopilotDraft,
    setDraft,
    stopVoiceCapture,
    updateSaveStatus,
  ])

  useEffect(() => {
    return () => {
      if (turnStreamRafRef.current != null) {
        cancelAnimationFrame(turnStreamRafRef.current)
        turnStreamRafRef.current = null
      }
      if (copilotStreamRafRef.current != null) {
        cancelAnimationFrame(copilotStreamRafRef.current)
        copilotStreamRafRef.current = null
      }
    }
  }, [])

  // Clock tick + 90s IDLE_TRIGGER (paused while any stream is active, while
  // paused or wrapped up, in INTRO/WRAP_UP, or while hidden) + unload guards
  // (beforeunload warning + pagehide keepalive CODE_SNAPSHOT flush).
  useEffect(() => {
    if (!session) return
    if (deadlineMsRef.current == null && !pausedRef.current && remainingRef.current > 0) {
      deadlineMsRef.current = Date.now() + remainingRef.current * 1000
    }

    const checkIdle = () => {
      const sid = sessionRef.current
      if (
        !sid ||
        endedRef.current ||
        pausedRef.current ||
        wrapUpRef.current ||
        streamingRef.current ||
        copilotBusyRef.current
      ) {
        return
      }
      if (IDLE_DISABLED_PHASES.includes(phaseRef.current)) return
      if (Date.now() - lastActivityRef.current < IDLE_MS) return
      void runTurnRef.current('IDLE_TRIGGER', '')
    }

    let tick = null
    let idle = null

    const stopVisibleTimers = () => {
      if (tick != null) {
        clearInterval(tick)
        tick = null
      }
      if (idle != null) {
        clearInterval(idle)
        idle = null
      }
    }

    const startVisibleTimers = () => {
      if (tick == null) tick = setInterval(reconcileClock, 1000)
      if (idle == null) idle = setInterval(checkIdle, 5000)
    }

    if (document.visibilityState !== 'hidden') {
      startVisibleTimers()
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopVisibleTimers()
        return
      }
      reconcileClock()
      startVisibleTimers()
      checkIdle()
    }

    const onBeforeUnload = (e) => {
      if (endedRef.current) return
      if (dirtyRef.current || whiteboardDirtyRef.current || sessionRef.current) {
        e.preventDefault()
        e.returnValue = ''
      }
    }

    const onPageHide = () => {
      flushWhiteboard()
      flushLocalDraft()
      const sid = sessionRef.current
      const sendCode = dirtyRef.current
      const sendWhiteboard = whiteboardDirtyRef.current && modeRef.current === 'discussion'
      if (!sid || endedRef.current || pausedRef.current || (!sendCode && !sendWhiteboard)) return
      const events = []
      if (sendCode) {
        const code = codeRef.current
        const lang = languageRef.current
        const summary = diffSummary(lastSnapshotRef.current, code)
        events.push({ type: 'CODE_SNAPSHOT', code, language: lang, diff_summary: summary })
      }
      if (sendWhiteboard) {
        events.push({
          type: 'WHITEBOARD_SNAPSHOT',
          scene_json: whiteboardSceneRef.current,
          summary: whiteboardSummaryRef.current,
          element_count: whiteboardElementCountRef.current,
        })
      }
      try {
        void fetch(endpointUrl('liveEvents', { sessionId: sid }), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ events }),
          keepalive: true,
        }).catch(() => {})
      } catch {
        /* ignore unload errors */
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('beforeunload', onBeforeUnload)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      stopVisibleTimers()
      flushWhiteboard()
      flushLocalDraft()
      clearSnapshotTimer()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [session, reconcileClock, clearSnapshotTimer, flushLocalDraft, flushWhiteboard])

  const lockReason = paused ? 'paused' : wrapUp ? 'wrap_up' : null
  const interactionLocked = Boolean(paused || pauseBusy || wrapUp || ended)

  return {
    session,
    phase,
    remainingSec: remainingRef.current,
    subscribeClock,
    getRemainingSec,
    subscribeTurnStream,
    getTurnStreamSnapshot,
    subscribeCopilotStream,
    getCopilotStreamSnapshot,
    presence,
    transcript,
    copilot,
    copilotBusy,
    get codeByLang() {
      return codeByLangRef.current
    },
    subscribeCode,
    getCode,
    get whiteboardScene() {
      return whiteboardSceneRef.current
    },
    getWhiteboardScene,
    registerWhiteboardFlush,
    language,
    runResult,
    running,
    micOn,
    speakerOn,
    notice,
    copilotNotice,
    setCopilotNotice,
    announcement,
    ended,
    paused,
    pauseBusy,
    pauseError,
    setPauseError,
    wrapUp,
    wrapUpReason,
    interactionLocked,
    lockReason,
    saveStatus,
    lastSavedAt,
    queuedCount,
    listening,
    voiceStatus,
    interim,
    sttSupported,
    get draft() {
      return draftRef.current
    },
    subscribeDraft,
    getDraft,
    setDraft,
    get copilotDraft() {
      return copilotDraftRef.current
    },
    subscribeCopilotDraft,
    getCopilotDraft,
    setCopilotDraft,
    executionEnabled,
    problems,
    ranked,
    roles,
    role,
    needsProfile,
    recommendedMode,
    mode,
    suggestedSlug,
    suggestionSource,
    history,
    problemsError,
    historyError,
    activity,
    notify,
    notifyCopilot,
    clock,
    join,
    resumeFrom,
    pauseSession,
    resumeSession,
    flushSnapshot,
    refreshActive,
    fetchSession,
    loadProblems,
    refreshHistory,
    sendGreeting,
    send,
    toggleMic,
    toggleSpeaker,
    testVoice,
    runCode,
    askCopilot,
    copySnippet,
    onCodeChange,
    onWhiteboardChange,
    selectLanguage,
    endInterview,
    reset,
  }
}
