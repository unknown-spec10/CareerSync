import { useState, useEffect, useRef, useCallback } from 'react'
import { motion } from 'framer-motion'
import { 
  Sparkles, BookOpen, ArrowRight, Play, CheckCircle, 
  Code, AlertTriangle, Loader2, 
  Activity, Check, ExternalLink, Zap, Lightbulb, Compass, Award as MedalIcon
} from 'lucide-react'
import api, { apiUrl } from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import Modal from '../../../shared/components/Modal'
import { getApiError } from '../../../shared/utils/apiError'

// Helper to remove any markdown tags or leading text if the LLM output was slightly messy
const cleanJsonBuffer = (str) => {
  let clean = str.trim()
  if (clean.startsWith('```')) {
    clean = clean.split('```')[1]
    if (clean.startsWith('json')) {
      clean = clean.substring(4)
    }
  }
  return clean.trim()
}

export default function SkillGapModal({ 
  isOpen, 
  onClose, 
  sessionId, 
  initialSkills, 
  targetRole = 'Software Developer',
  experienceLevel = 'junior',
  learningPathId = null,
  onPathGenerated = null,
  onGapAnalysisCompleted = null
}) {
  const toast = useToast()
  
  // Phase state: 'gap' (Phase 1) or 'roadmap' (Phase 2)
  const [phase, setPhase] = useState('gap')
  
  // Phase 1 (Gap Analysis) States
  const [gapStreamDone, setGapStreamDone] = useState(false)
  const [gapStreamError, setGapStreamError] = useState(null)
  const [gapData, setGapData] = useState(null)
  const [activeConsoleLog, setActiveConsoleLog] = useState('Initializing analysis engine...')

  // Phase 2 (Roadmap) States
  const [roadmapLoading, setRoadmapLoading] = useState(false)
  const [roadmapData, setRoadmapData] = useState(null)
  const [playingVideoId, setPlayingVideoId] = useState(null)
  
  const [currentLearningPathId, setCurrentLearningPathId] = useState(null)

  // One abort controller and one run id per gap-analysis attempt. Closing or
  // reopening the modal, and "Retry analysis", abort the previous run; anything
  // that still resolves from it is ignored so it can never flip gapStreamDone
  // (and therefore the paid "Build learning pathway" button) for a newer run.
  const gapAbortRef = useRef(null)
  const gapStreamingRef = useRef(false)
  const gapRunIdRef = useRef(0)
  const gapLogTimerRef = useRef(null)
  // The parent's completion callback is read through a ref so a callback that
  // is recreated on every parent render does not restart the stream (which
  // would abort and re-issue the paid analysis request).
  const onGapAnalysisCompletedRef = useRef(onGapAnalysisCompleted)
  onGapAnalysisCompletedRef.current = onGapAnalysisCompleted

  useEffect(() => {
    setCurrentLearningPathId(learningPathId)
  }, [learningPathId])

  const clearGapLogTimer = useCallback(() => {
    if (gapLogTimerRef.current) {
      clearInterval(gapLogTimerRef.current)
      gapLogTimerRef.current = null
    }
  }, [])

  const endGapStream = useCallback(() => {
    gapRunIdRef.current += 1
    gapStreamingRef.current = false
    clearGapLogTimer()
    if (gapAbortRef.current) {
      gapAbortRef.current.abort()
      gapAbortRef.current = null
    }
  }, [clearGapLogTimer])

  const startGapAnalysisStream = useCallback(async () => {
    // Re-entry guard: two overlapping SSE readers would each parse a partial
    // buffer and race to set gapData/gapStreamDone.
    if (gapStreamingRef.current) return

    gapStreamingRef.current = true
    gapRunIdRef.current += 1
    const runId = gapRunIdRef.current

    gapAbortRef.current?.abort()
    const controller = new AbortController()
    gapAbortRef.current = controller
    const isStale = () => controller.signal.aborted || runId !== gapRunIdRef.current

    // Run-scoped log ticker: a stale run may only clear its own interval, never
    // a newer run's console log ticker.
    let logTimer = null
    const stopLogTimer = () => {
      if (!logTimer) return
      clearInterval(logTimer)
      if (gapLogTimerRef.current === logTimer) gapLogTimerRef.current = null
      logTimer = null
    }

    try {
      const token = secureStorage.getItem('token') || ''
      const response = await fetch(apiUrl(`/api/interview/skill-gap-analysis/${sessionId}`), {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      })

      if (isStale()) return
      if (!response.ok) {
        throw new Error(`Failed to fetch: ${response.status} ${response.statusText}`)
      }
      if (!response.body) {
        throw new Error('Skill gap analysis returned no stream.')
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let accumulated = ''
      
      // Update logs during streaming to keep user engaged
      const logs = [
        'Synthesizing interview answers...',
        'Cross-referencing resume metadata...',
        'Mapping technical skill scores...',
        'Compiling syntax and architectural gaps...',
        'Evaluating design patterns coverage...',
        'Formulating lightning-fast quick wins...'
      ]
      let logIndex = 0
      logTimer = setInterval(() => {
        if (isStale()) {
          stopLogTimer()
          return
        }
        if (logIndex < logs.length) {
          setActiveConsoleLog(logs[logIndex])
          logIndex++
        } else {
          stopLogTimer()
        }
      }, 1200)
      gapLogTimerRef.current = logTimer

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (isStale()) {
          try {
            await reader.cancel()
          } catch {
            // stream already released
          }
          return
        }
        
        const chunk = decoder.decode(value, { stream: true })
        const lines = chunk.split('\n')
        
        for (const line of lines) {
          if (isStale()) break
          if (line.startsWith('data: ')) {
            const rawJson = line.substring(6).trim()
            if (rawJson === '[DONE]') {
              setGapStreamDone(true)
              stopLogTimer()
              setActiveConsoleLog('Compilation successful.')
              break
            }
            try {
              const data = JSON.parse(rawJson)
              if (data.error) {
                setGapStreamError(data.error)
              } else if (data.token) {
                accumulated += data.token
              }
            } catch (e) {
              // Ignore malformed chunks
            }
          }
        }
      }

      if (isStale()) return
      setGapStreamDone(true)
      stopLogTimer()

      // Try parsing the final accumulated buffer
      try {
        const cleanedBuffer = cleanJsonBuffer(accumulated)
        const parsed = JSON.parse(cleanedBuffer)
        if (isStale()) return
        setGapData(parsed)
        if (isStale()) return
        if (onGapAnalysisCompletedRef.current) {
          onGapAnalysisCompletedRef.current()
        }
      } catch (err) {
        if (isStale()) return
        // A parse failure is a failure, not "no gaps": keep the error visible
        // and never let the UI fall through to a proficiency claim.
        console.error('Failed to parse final JSON:', err)
        setGapData(null)
        setGapStreamError(
          'The skill summary arrived in an unreadable format. Your scores below are still valid — retry the analysis for the written summary.'
        )
      }

    } catch (err) {
      if (isStale() || err?.name === 'AbortError') return
      console.error('Stream error:', err)
      setGapStreamDone(true)
      setGapStreamError(getApiError(err, 'Could not load the skill gap analysis.'))
    } finally {
      stopLogTimer()
      if (runId === gapRunIdRef.current) {
        gapStreamingRef.current = false
        gapAbortRef.current = null
      }
    }
  }, [sessionId])

  // Trigger streaming gap analysis on open
  useEffect(() => {
    if (!isOpen || !sessionId) return undefined

    // Reset state
    setPhase('gap')
    setGapStreamDone(false)
    setGapStreamError(null)
    setGapData(null)
    setRoadmapData(null)
    setPlayingVideoId(null)
    setActiveConsoleLog('Establishing AI feedback channel...')

    startGapAnalysisStream()

    // Abort on close/unmount/session change: a stale stream must not finish
    // into the next open of the modal.
    return () => {
      endGapStream()
    }
    // The stream starts once per (isOpen, sessionId): the two callbacks are
    // stable per session, so they can be honest dependencies.
  }, [isOpen, sessionId, startGapAnalysisStream, endGapStream])

  const retryGapAnalysis = () => {
    // Retry always starts from a clean slate: abort/invalidate the old run
    // before starting a new one, otherwise two streams can race for the state.
    endGapStream()
    setGapStreamError(null)
    setGapData(null)
    setGapStreamDone(false)
    setActiveConsoleLog('Re-running skill gap analysis...')
    startGapAnalysisStream()
  }

  // Handle generating / fetching the learning path (Phase 2)
  const handleGeneratePath = async () => {
    setRoadmapLoading(true)
    setPhase('roadmap')
    
    try {
      // 1. Post to generate learning path
      const response = await api.post(`/api/interview/generate-learning-path/${sessionId}`)
      const pathId = response.data.path_id
      setCurrentLearningPathId(pathId)
      if (onPathGenerated) {
        onPathGenerated(pathId)
      }
      
      // 2. Fetch full learning path data
      const pathDetailResponse = await api.get(`/api/learning-paths/${pathId}`)
      setRoadmapData(pathDetailResponse.data)

      toast.addToast(
        response.data.already_exists
          ? 'Loaded your existing cached study roadmap.'
          : 'Path generated and the learning-path credit cost was charged.',
        'success'
      )
    } catch (err) {
      console.error('Error generating roadmap:', err)
      const msg = getApiError(err, 'Failed to generate pathway.')
      setPhase('gap') // return to gap analysis if failed
      toast.addToast(msg, 'error')
    } finally {
      setRoadmapLoading(false)
    }
  }

  // Find color schemes for scores
  const getScoreColor = (score) => {
    if (score >= 0.8) return { text: 'text-green-600', bg: 'bg-green-50', border: 'border-green-200 dark:border-green-500/30', bar: 'bg-green-500' }
    if (score >= 0.6) return { text: 'text-indigo-600 dark:text-indigo-400', bg: 'bg-indigo-50', border: 'border-indigo-200 dark:border-indigo-500/30', bar: 'bg-indigo-500' }
    if (score >= 0.4) return { text: 'text-amber-600 dark:text-amber-400', bg: 'bg-amber-50', border: 'border-amber-200 dark:border-amber-500/30', bar: 'bg-amber-500' }
    return { text: 'text-red-600 dark:text-red-400', bg: 'bg-red-50', border: 'border-red-200 dark:border-red-500/30', bar: 'bg-red-500' }
  }

  return (
    <>
      {/* Feedback toasts — rendered here because this component owns its own
          toast state; pages mounting this modal cannot display them. */}
      {isOpen && <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />}
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        size="full"
        title={phase === 'gap' ? 'AI Skill Gap Interpretation' : 'Personalized Learning Pathway'}
        footer={(
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-1 text-overline font-bold tracking-wider text-ink-subtle">
              <MedalIcon className="h-3.5 w-3.5" aria-hidden="true" />
              Summary generated from your recorded session
            </span>

            {phase === 'gap' ? (
              currentLearningPathId ? (
                <button
                  type="button"
                  onClick={() => {
                    onClose?.()
                    window.location.href = `/dashboard/learning-path/${currentLearningPathId}`
                  }}
                  className="app-btn-primary app-btn-sm flex items-center gap-2"
                >
                  <BookOpen className="h-4 w-4" aria-hidden="true" />
                  <span>Open your learning path</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleGeneratePath}
                  disabled={!gapStreamDone || !!gapStreamError}
                  title="This charges the configured learning-path credit cost"
                  className="app-btn-primary app-btn-sm flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <BookOpen className="h-4 w-4" aria-hidden="true" />
                  <span>Build learning pathway</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )
            ) : (
              <button
                type="button"
                onClick={() => {
                  onClose()
                  // Navigate to study roadmap dashboard list or path if saved
                  if (roadmapData?.id) {
                    window.location.href = `/dashboard/learning-path/${roadmapData.id}`
                  }
                }}
                disabled={roadmapLoading}
                className="app-btn-secondary app-btn-sm flex items-center gap-2"
              >
                <Check className="h-4 w-4" aria-hidden="true" />
                <span>Save to Dashboard & Close</span>
              </button>
            )}
          </div>
        )}
      >
        <div className="space-y-8">
          {/* The dialog title names the current phase; the target role stays visible. */}
          <div className="flex items-center gap-3">
            <div className="rounded-card border border-indigo-500/20 bg-indigo-500/10 p-2.5 text-indigo-600 dark:text-indigo-400">
              <Sparkles className="h-5 w-5 animate-pulse" aria-hidden="true" />
            </div>
            <p className="text-caption text-ink-muted">
              Target Role:{' '}
              <span className="font-semibold text-indigo-600 dark:text-indigo-400">{targetRole}</span>{' '}
              ({experienceLevel})
            </p>
          </div>

          {phase === 'gap' && (
                <div className="space-y-8">
                  {/* Completion is announced politely; in-flight progress is the
                      visible status line and failures use role="alert". */}
                  {gapStreamDone && (
                    <p className="sr-only" role="status" aria-live="polite">
                      {gapStreamError ? 'Skill summary unavailable.' : 'Skill gap analysis complete.'}
                    </p>
                  )}
                  {/* Analysis failure is shown explicitly: it must never read as
                      "no gaps found", which would tell the candidate they are
                      proficient based on missing data. */}
                  {gapStreamError && (
                    <div
                      role="alert"
                      className="flex flex-col gap-3 rounded-card border border-red-200 bg-red-50 p-4 text-caption text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300 sm:flex-row sm:items-start sm:justify-between"
                    >
                      <span className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>
                          <span className="block font-semibold">Skill summary unavailable</span>
                          <span className="mt-1 block">{gapStreamError}</span>
                          <span className="mt-1 block">
                            The scores below come from your recorded mock session. No written gap
                            analysis is available for this skill set.
                          </span>
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={retryGapAnalysis}
                        className="app-btn-secondary app-btn-sm shrink-0"
                      >
                        Retry analysis
                      </button>
                    </div>
                  )}
                  {/* Skill Progress Grid */}
                  <div>
                    <h4 className="app-label mb-4 flex items-center gap-2">
                      <Activity className="w-4 h-4 text-indigo-500" aria-hidden="true" />
                      Mock Performance Scorecard
                    </h4>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {initialSkills.map(({ skill, score, label }) => {
                        const scheme = getScoreColor(score)
                        const parsedGap = gapData?.skills?.find(s => s.skill.toLowerCase() === skill.toLowerCase())
                        
                        return (
                          <div 
                            key={skill} 
                            className="surface-card surface-card-interactive p-5 flex flex-col justify-between space-y-4"
                          >
                            <div>
                              <div className="flex items-center justify-between mb-2">
                                <span className="font-semibold text-ink">{skill}</span>
                                <span className={`text-caption font-bold px-2.5 py-0.5 rounded-pill ${scheme.bg} ${scheme.border} ${scheme.text}`}>
                                  {Math.round(score * 100)}% · {label}
                                </span>
                              </div>
                              <div className="h-2 bg-surface-sunken rounded-pill overflow-hidden mb-4">
                                <motion.div
                                  className={`h-full rounded-pill ${scheme.bar}`}
                                  initial={{ width: 0 }}
                                  animate={{ width: `${Math.round(score * 100)}%` }}
                                  transition={{ duration: 1, ease: 'easeOut' }}
                                />
                              </div>

                              {/* Live/Streaming detailed content mapping */}
                              <div className="text-caption">
                                {parsedGap ? (
                                  <div className="space-y-3.5 mt-2">
                                    <p className="text-ink-muted text-caption leading-relaxed border-l-2 border-indigo-500/20 pl-3">
                                      {parsedGap.why_it_matters}
                                    </p>
                                    
                                    {parsedGap.key_gaps && parsedGap.key_gaps.length > 0 && (
                                      <div>
                                        <span className="text-overline font-bold text-ink-subtle block uppercase mb-1">Key Gaps</span>
                                        <div className="flex flex-wrap gap-1.5">
                                          {parsedGap.key_gaps.map((gap, i) => (
                                            <span 
                                              key={i} 
                                              className="px-2.5 py-0.5 bg-rose-50 border border-rose-100 text-rose-600 text-[11px] font-semibold rounded-pill"
                                            >
                                              {gap}
                                            </span>
                                          ))}
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                ) : gapStreamError ? (
                                  <p className="text-ink-muted text-caption mt-2">
                                    No written analysis for this skill — the summary could not be loaded.
                                  </p>
                                ) : !gapStreamDone ? (
                                  <div className="space-y-2 mt-2">
                                    <div className="h-3.5 bg-surface-sunken rounded animate-pulse w-5/6" />
                                    <div className="h-3.5 bg-surface-sunken rounded animate-pulse w-3/4" />
                                    <div className="h-3.5 bg-surface-sunken rounded animate-pulse w-1/2" />
                                  </div>
                                ) : (
                                  // The analysis returned, but listed no gap for this
                                  // skill. Say exactly that — do not claim proficiency.
                                  <p className="text-ink-muted text-caption mt-2">
                                    No gaps were listed for this skill in the analysis.
                                  </p>
                                )}
                              </div>
                            </div>

                            {/* Quick win block — only when the analysis supplied one */}
                            {parsedGap?.quick_win && (
                              <div className="bg-indigo-50/50 border border-indigo-100 rounded-card p-3.5 flex gap-2.5 items-start mt-4">
                                <Zap className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5 animate-pulse" />
                                <div>
                                  <span className="text-overline font-bold text-indigo-600 dark:text-indigo-400 block uppercase">Quick Win</span>
                                  <p className="text-caption text-ink-muted leading-relaxed mt-0.5">{parsedGap.quick_win}</p>
                                </div>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>

                  {/* Compiling active diagnosis log indicator (raw JSON console hidden) */}
                  {!gapStreamDone && (
                    <motion.div 
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      role="status"
                      aria-live="polite"
                      className="bg-indigo-50/30 border border-indigo-200 dark:border-indigo-500/30 rounded-card p-5 flex items-center justify-between shadow-soft-sm relative overflow-hidden backdrop-blur"
                    >
                      <div className="absolute top-0 left-0 w-1 h-full bg-indigo-600 animate-pulse" aria-hidden="true" />
                      <div className="flex items-center gap-4">
                        <div className="relative flex items-center justify-center flex-shrink-0">
                          <Loader2 className="w-6 h-6 text-indigo-600 animate-spin" aria-hidden="true" />
                          <Sparkles className="w-3.5 h-3.5 text-indigo-500 absolute animate-pulse" aria-hidden="true" />
                        </div>
                        <div>
                          <span className="text-overline font-bold text-indigo-600 uppercase tracking-widest block">Analysing your answers</span>
                          <p className="text-caption font-semibold text-ink mt-0.5 animate-pulse">
                            {activeConsoleLog}
                          </p>
                        </div>
                      </div>
                      <span className="text-overline font-bold text-ink-subtle tracking-wider hidden sm:inline-block">
                        Building the written summary
                      </span>
                    </motion.div>
                  )}

                  {/* Overall Verdict Panel (Visible only when parsed successfully) */}
                  {gapData?.overall_verdict && (
                    <motion.div 
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="bg-surface-raised border border-hairline rounded-card p-6 flex flex-col md:flex-row gap-5 items-start md:items-center justify-between shadow-soft-sm"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <Lightbulb className="w-5 h-5 text-indigo-600" aria-hidden="true" />
                          <h4 className="font-bold text-ink">AI Executive Verdict</h4>
                        </div>
                        <p className="text-ink-muted text-caption leading-relaxed max-w-3xl font-normal">
                          {gapData.overall_verdict}
                        </p>
                      </div>
                      
                      {gapData.priority_order && gapData.priority_order.length > 0 && (
                        <div className="flex-shrink-0 min-w-[200px] border-t md:border-t-0 md:border-l border-hairline pt-4 md:pt-0 md:pl-5 space-y-2">
                          <span className="text-overline font-bold text-ink-subtle block uppercase tracking-wider">Priority Roadmap Order</span>
                          <ol className="space-y-1 text-caption">
                            {gapData.priority_order.map((skill, index) => (
                              <li key={index} className="flex items-center gap-2 text-ink font-medium">
                                <span className="w-5 h-5 rounded-card bg-indigo-50 border border-indigo-100 text-indigo-600 flex items-center justify-center font-bold text-overline">
                                  {index + 1}
                                </span>
                                {skill}
                              </li>
                            ))}
                          </ol>
                        </div>
                      )}
                    </motion.div>
                  )}
                </div>
              )}

              {phase === 'roadmap' && (
                <div className="space-y-10">
                  {roadmapLoading ? (
                    <div
                      role="status"
                      aria-live="polite"
                      className="flex flex-col items-center justify-center py-20 space-y-6"
                    >
                      <div className="relative flex items-center justify-center">
                        <Loader2 className="w-16 h-16 text-indigo-600 animate-spin" aria-hidden="true" />
                        <Compass className="w-6 h-6 text-indigo-500 absolute animate-pulse" aria-hidden="true" />
                      </div>
                      <div className="text-center space-y-2">
                        <h4 className="font-display text-title font-bold text-ink">Constructing Your Interactive Journey</h4>
                        <p className="text-caption text-ink-muted max-w-md leading-relaxed">
                          Performing YouTube API search discovery, fetching video stats, computing quality scoring parameters, and organizing LeetCode practice problem sets. This can take ~10 seconds.
                        </p>
                      </div>
                    </div>
                  ) : (
                    roadmapData && (
                      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
                        {/* Flowchart Timeline (Left Column: 2-span) */}
                        <div className="lg:col-span-2 space-y-8">
                          <h4 className="app-label mb-6 flex items-center gap-2">
                            <Compass className="w-4 h-4 text-indigo-500" aria-hidden="true" />
                            Vertical Flowchart Milestone Roadmap
                          </h4>
                          
                          <div className="relative pl-8 border-l border-hairline space-y-12 ml-4">
                            {roadmapData.topics_outline?.map((stage, idx) => {
                              const isVideoPlaying = playingVideoId === stage.video?.video_id

                              return (
                                <motion.div 
                                  initial={{ opacity: 0, x: -10 }}
                                  animate={{ opacity: 1, x: 0 }}
                                  transition={{ delay: idx * 0.1 }}
                                  key={idx} 
                                  className="relative group"
                                >
                                  {/* Week Node Bubble */}
                                  <div className="absolute -left-[45px] top-0.5 w-8 h-8 rounded-pill bg-surface-raised border-2 border-indigo-600 dark:border-indigo-400 flex items-center justify-center text-caption font-bold text-indigo-600 dark:text-indigo-400 group-hover:bg-indigo-600 group-hover:text-white transition-all shadow-soft-xs">
                                    {idx + 1}
                                  </div>

 <div className="surface-card surface-card-interactive p-6 space-y-4">
                                    {/* Week Badge + Skill focus */}
                                    <div className="flex flex-wrap items-center justify-between gap-3">
                                      <span className="text-caption font-bold px-2.5 py-0.5 rounded-pill bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-100 text-indigo-700 dark:text-indigo-300">
                                        {stage.week}
                                      </span>
                                      <h5 className="font-display text-body-lg font-bold text-ink flex-1 pl-1">
                                        {stage.skill_focus}
                                      </h5>
                                    </div>

                                    {/* Action instructions */}
                                    <p className="text-caption text-ink-muted leading-relaxed border-l-2 border-hairline-strong pl-3.5 font-normal">
                                      {stage.action}
                                    </p>

                                    {/* Why recommended & What it achieves explanations */}
                                    <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4 bg-surface-sunken border border-hairline rounded-card p-4 text-caption">
                                      {stage.why_recommended && (
                                        <div className="space-y-1">
                                          <span className="font-bold text-indigo-700 flex items-center gap-1.5">
                                            <Lightbulb className="w-3.5 h-3.5" aria-hidden="true" />
                                            Why Recommended
                                          </span>
                                          <p className="text-ink-muted leading-relaxed font-normal">
                                            {stage.why_recommended}
                                          </p>
                                        </div>
                                      )}
                                      {stage.what_it_achieves && (
                                        <div className="space-y-1 border-t md:border-t-0 md:border-l border-hairline pt-3 md:pt-0 md:pl-4">
                                          <span className="font-bold text-emerald-700 flex items-center gap-1.5">
                                            <CheckCircle className="w-3.5 h-3.5" aria-hidden="true" />
                                            What It Achieves
                                          </span>
                                          <p className="text-ink-muted leading-relaxed font-normal">
                                            {stage.what_it_achieves}
                                          </p>
                                        </div>
                                      )}
                                    </div>

                                    {/* In-app Autoplay YouTube IFrame Player Pattern */}
                                    {stage.video && (
                                      <div className="mt-4 border border-hairline rounded-card overflow-hidden bg-surface-sunken relative">
                                        {isVideoPlaying ? (
                                          <div className="aspect-video w-full">
                                            <iframe
                                              src={`https://www.youtube.com/embed/${stage.video.video_id}?autoplay=1`}
                                              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                                              allowFullScreen
                                              title={stage.video.title}
                                              className="w-full h-full border-0"
                                            />
                                          </div>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={() => setPlayingVideoId(stage.video.video_id)}
                                            aria-label={`Play ${stage.video.title}`}
                                            className="relative aspect-video w-full overflow-hidden cursor-pointer group/thumb bg-surface-sunken"
                                          >
                                            <img 
                                              src={stage.video.thumbnail_url} 
                                              alt={stage.video.title}
                                              className="w-full h-full object-cover opacity-90 group-hover/thumb:scale-101 transition-transform duration-300"
                                            />
                                            {/* Video Metadata Panel overlay */}
                                            <div className="absolute inset-0 bg-gradient-to-t from-slate-900 via-slate-900/20 to-transparent flex flex-col justify-between p-4">
                                              <div className="flex items-center justify-between">
                                                <span className="text-overline font-bold px-2 py-0.5 bg-surface-overlay rounded-card border border-hairline text-ink backdrop-blur-sm">
                                                  {stage.video.channel_title}
                                                </span>
                                                <span className="text-overline font-bold px-2 py-0.5 bg-surface-overlay rounded-card border border-hairline text-ink backdrop-blur-sm">
                                                  {stage.video.duration_minutes} Mins
                                                </span>
                                              </div>
                                              
                                              <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-pill bg-indigo-600 group-hover/thumb:bg-indigo-700 text-white flex items-center justify-center shadow-soft-lg transition-colors flex-shrink-0">
                                                  <Play className="w-5 h-5 fill-current ml-0.5" aria-hidden="true" />
                                                </div>
                                                <p className="text-caption font-semibold text-white line-clamp-2 pr-1.5 leading-snug drop-shadow pr-2">
                                                  {stage.video.title}
                                                </p>
                                              </div>
                                            </div>
                                          </button>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </motion.div>
                              )
                            })}
                          </div>
                        </div>

                        {/* Projects & Practice (Right Column: 1-span) */}
                        <div className="space-y-6">
                          
                          {/* Recommended Projects */}
                          <div className="bg-surface-raised border border-hairline rounded-card p-5 space-y-4">
                            <h4 className="app-label flex items-center gap-2">
                              <Code className="w-4 h-4 text-indigo-500" aria-hidden="true" />
                              Interactive Projects
                            </h4>
                            
                            <div className="space-y-4">
                              {roadmapData.recommended_projects?.map((proj, idx) => (
                                <div 
                                  key={idx} 
                                  className="bg-surface-sunken border border-hairline rounded-card p-4 hover:border-hairline-strong transition-all space-y-2.5 shadow-soft-xs"
                                >
                                  <h5 className="font-bold text-ink text-caption">{proj.title}</h5>
                                  <p className="text-caption text-ink-muted leading-relaxed font-normal">
                                    {proj.description}
                                  </p>
                                  <div className="flex flex-wrap gap-1 pt-1">
                                    {proj.skills_practiced?.map(skill => (
                                      <span 
                                        key={skill} 
                                        className="px-2 py-0.5 bg-indigo-50 border border-indigo-100 rounded-pill text-overline font-bold text-indigo-600 dark:text-indigo-400"
                                      >
                                        {skill}
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>

                          {/* LeetCode Practice Problems */}
                          <div className="bg-surface-raised border border-hairline rounded-card p-5 space-y-4">
                            <h4 className="app-label flex items-center gap-2">
                              <MedalIcon className="w-4 h-4 text-indigo-500" aria-hidden="true" />
                              Practice Challenges
                            </h4>
                            
                            <div className="space-y-3">
                              {roadmapData.practice_problems?.map((prob, idx) => {
                                const isHard = prob.difficulty?.toLowerCase() === 'hard'
                                const isMed = prob.difficulty?.toLowerCase() === 'medium'
                                const diffColor = isHard 
                                  ? 'bg-red-50 border-red-100 text-red-600 dark:text-red-400' 
                                  : isMed 
                                    ? 'bg-amber-50 border-amber-100 text-amber-600 dark:text-amber-400' 
                                    : 'bg-green-50 border-green-100 text-green-700 dark:text-green-400'

                                return (
                                  <a 
                                    key={idx} 
                                    href={prob.url} 
                                    target="_blank" 
                                    rel="noopener noreferrer" 
 className="flex items-center justify-between p-3.5 bg-surface-sunken hover:bg-surface-overlay border border-hairline rounded-card transition-all hover:border-hairline-strong group shadow-soft-xs"
                                  >
                                    <div className="space-y-1 pr-3">
                                      <span className="text-overline font-bold uppercase tracking-wider text-indigo-500 block">
                                        {prob.platform || 'LeetCode'}
                                      </span>
                                      <h5 className="font-bold text-ink text-caption group-hover:text-indigo-600 line-clamp-1 leading-snug">
                                        {prob.title}
                                      </h5>
                                    </div>
                                    <div className="flex items-center gap-2.5 flex-shrink-0">
                                      <span className={`text-overline font-bold px-2 py-0.5 rounded-pill border ${diffColor}`}>
                                        {prob.difficulty}
                                      </span>
                                      <ExternalLink className="w-3.5 h-3.5 text-ink-subtle group-hover:text-indigo-500 transition-colors" aria-hidden="true" />
                                    </div>
                                  </a>
                                )
                              })}
                            </div>
                          </div>

                        </div>
                      </div>
                    )
                  )}
                </div>
              )}

        </div>
      </Modal>
    </>
  )
}
