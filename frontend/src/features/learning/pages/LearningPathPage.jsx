import { useState, useEffect, useRef, useCallback, useId } from 'react'
import { useParams, useNavigate, Link } from 'react-router-dom'
import api from '../../../shared/api/api'
import {
  BookOpen,
  ExternalLink,
  Video,
  Target,
  Check,
  CheckCircle2,
  BadgeCheck,
  CalendarPlus,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Pencil,
  X,
} from 'lucide-react'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import FormField from '../../../shared/components/FormField'
import LiveRegion from '../../../shared/components/LiveRegion'
import Modal from '../../../shared/components/Modal'
import Heading from '../../../shared/components/Heading'
import { getApiError } from '../../../shared/utils/apiError'
import {
  STUDY_DAY_OPTIONS,
  buildLearningPathItems,
  buildMatchedInterviewMap,
  formatDurationMinutes,
  formatInterviewMode,
  formatIsoDate,
  getLearningPathTitle,
  getPacingStatusMeta,
  getPathStatusMeta,
  normalizeSkillKey,
} from '../utils/learningPathUtils'

const LearningPathPage = () => {
  const { pathId } = useParams()
  const navigate = useNavigate()
  const [learningPath, setLearningPath] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  // A 404 is a missing record, not an unreadable one: it renders its own
  // screen and owns no Retry.
  const [notFound, setNotFound] = useState(false)
  const [completing, setCompleting] = useState(false)
  const [activeLightboxVideo, setActiveLightboxVideo] = useState(null)
  const [pendingItems, setPendingItems] = useState(() => new Set())
  const [isEditingTitle, setIsEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [titleError, setTitleError] = useState('')
  const [savingTitle, setSavingTitle] = useState(false)
  const [targetDateDraft, setTargetDateDraft] = useState('')
  const [targetDateError, setTargetDateError] = useState('')
  const [weeklyHoursDraft, setWeeklyHoursDraft] = useState('')
  const [weeklyHoursError, setWeeklyHoursError] = useState('')
  const [studyDaysDraft, setStudyDaysDraft] = useState([])
  const [savingSchedule, setSavingSchedule] = useState(false)
  const [exportingCalendar, setExportingCalendar] = useState(false)
  const [calendarExported, setCalendarExported] = useState(false)
  const [exportStatusMessage, setExportStatusMessage] = useState('')
  const [showFinishModal, setShowFinishModal] = useState(false)

  const studyDaysLabelId = useId()

  // Refs guard against duplicate in-flight mutations before disabled state renders.
  const completingRef = useRef(false)
  const pendingItemsRef = useRef(new Set())
  const savingTitleRef = useRef(false)
  const savingScheduleRef = useRef(false)
  const exportingCalendarRef = useRef(false)
  const exportTimerRef = useRef(null)
  const titleInputRef = useRef(null)
  const editTitleButtonRef = useRef(null)
  const shouldRestoreEditTitleFocusRef = useRef(false)
  const targetDateInputRef = useRef(null)
  const weeklyHoursInputRef = useRef(null)
  const pendingFocusStepKeyRef = useRef(null)
  const toast = useToast()

  const syncScheduleDrafts = useCallback((data) => {
    setTargetDateDraft(data?.target_completion_date || '')
    setTargetDateError('')
    setWeeklyHoursDraft(
      data?.weekly_study_hours != null ? String(data.weekly_study_hours) : ''
    )
    setWeeklyHoursError('')
    setStudyDaysDraft(
      Array.isArray(data?.preferred_study_days) ? data.preferred_study_days : []
    )
  }, [])

  const fetchLearningPath = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    setNotFound(false)
    try {
      const response = await api.get(`/api/learning-paths/${pathId}`)
      setLearningPath(response.data)
      syncScheduleDrafts(response.data)
    } catch (error) {
      console.error('Error fetching learning path:', error)
      if (error?.response?.status === 404) {
        setNotFound(true)
      } else {
        setLoadError(getApiError(error, 'Unable to load this learning path'))
      }
    } finally {
      setLoading(false)
    }
  }, [pathId, syncScheduleDrafts])

  useEffect(() => {
    fetchLearningPath()
  }, [fetchLearningPath])

  useEffect(() => {
    return () => {
      if (exportTimerRef.current) {
        window.clearTimeout(exportTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!isEditingTitle && shouldRestoreEditTitleFocusRef.current) {
      shouldRestoreEditTitleFocusRef.current = false
      editTitleButtonRef.current?.focus()
    }
  }, [isEditingTitle])

  useEffect(() => {
    if (showFinishModal || !pendingFocusStepKeyRef.current) return
    const stepKey = pendingFocusStepKeyRef.current
    pendingFocusStepKeyRef.current = null
    const stepEl = Array.from(document.querySelectorAll('[data-step-key]')).find(
      (el) => el.getAttribute('data-step-key') === stepKey
    )
    if (!stepEl) return
    if (typeof stepEl.scrollIntoView === 'function') {
      const reduceMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      stepEl.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'center',
      })
    }
    const checkbox = stepEl.querySelector('input[type="checkbox"]')
    if (checkbox && typeof checkbox.focus === 'function') {
      checkbox.focus()
    }
  }, [showFinishModal])

  const handleMarkCompleted = async () => {
    if (completingRef.current) return
    completingRef.current = true
    setCompleting(true)
    try {
      const response = await api.post(`/api/learning-paths/${pathId}/complete`)
      setLearningPath(response.data)
      setShowFinishModal(false)
      toast.success('Congratulations! Learning path marked as completed.')
    } catch (error) {
      console.error('Error completing learning path:', error)
      toast.error('Failed to mark learning path as completed.')
    } finally {
      completingRef.current = false
      setCompleting(false)
    }
  }

  const toggleStudyDay = (dayId) => {
    setStudyDaysDraft((prev) =>
      prev.includes(dayId) ? prev.filter((d) => d !== dayId) : [...prev, dayId]
    )
  }

  const handleSaveSchedule = async (e) => {
    e.preventDefault()
    if (savingScheduleRef.current) return

    let nextDateError = ''
    const todayIso = new Date().toISOString().slice(0, 10)
    if (targetDateDraft && targetDateDraft < todayIso) {
      nextDateError = 'Target completion date cannot be in the past.'
    }

    let nextHoursError = ''
    const hoursTrimmed = weeklyHoursDraft.trim()
    let parsedHours = null
    if (hoursTrimmed) {
      const parsed = Number(hoursTrimmed)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 60) {
        nextHoursError = 'Weekly study hours must be a whole number between 1 and 60.'
      } else {
        parsedHours = parsed
      }
    }

    setTargetDateError(nextDateError)
    setWeeklyHoursError(nextHoursError)

    if (nextDateError) {
      targetDateInputRef.current?.focus()
      return
    }
    if (nextHoursError) {
      weeklyHoursInputRef.current?.focus()
      return
    }

    savingScheduleRef.current = true
    setSavingSchedule(true)
    try {
      const response = await api.patch(`/api/learning-paths/${pathId}/schedule`, {
        target_completion_date: targetDateDraft || null,
        weekly_study_hours: parsedHours,
        preferred_study_days: studyDaysDraft.length > 0 ? studyDaysDraft : null,
      })
      setLearningPath(response.data)
      syncScheduleDrafts(response.data)
      toast.success('Study pace updated.')
    } catch (error) {
      console.error('Error saving learning path schedule:', error)
      toast.error(getApiError(error, 'Failed to save study schedule.'))
    } finally {
      savingScheduleRef.current = false
      setSavingSchedule(false)
    }
  }

  const handleExportCalendar = async () => {
    if (exportingCalendarRef.current) return
    exportingCalendarRef.current = true
    setExportingCalendar(true)
    if (exportTimerRef.current) {
      window.clearTimeout(exportTimerRef.current)
      exportTimerRef.current = null
    }
    setExportStatusMessage('')
    try {
      const response = await api.get(`/api/learning-paths/${pathId}/calendar.ics`, {
        responseType: 'blob',
      })
      const blob =
        response.data instanceof Blob
          ? response.data
          : new Blob([response.data], { type: 'text/calendar;charset=utf-8' })
      const url = window.URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `careersync-learning-path-${pathId}.ics`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.URL.revokeObjectURL(url)
      setCalendarExported(true)
      setExportStatusMessage('Calendar exported as .ics file.')
      exportTimerRef.current = window.setTimeout(() => {
        setCalendarExported(false)
        exportTimerRef.current = null
      }, 2000)
    } catch (error) {
      console.error('Error exporting calendar:', error)
      toast.error(getApiError(error, 'Failed to export calendar file.'))
    } finally {
      exportingCalendarRef.current = false
      setExportingCalendar(false)
    }
  }

  const startEditingTitle = () => {
    const currentTitle = getLearningPathTitle(learningPath, {
      fallback: 'Learning Pathway',
      useSkillGaps: false,
    })
    setTitleDraft(currentTitle)
    setTitleError('')
    setIsEditingTitle(true)
  }

  const cancelEditingTitle = () => {
    if (savingTitleRef.current) return
    shouldRestoreEditTitleFocusRef.current = true
    setIsEditingTitle(false)
    setTitleDraft('')
    setTitleError('')
  }

  const handleSaveTitle = async (e) => {
    e.preventDefault()
    if (savingTitleRef.current) return
    const cleaned = titleDraft.replace(/\s+/g, ' ').trim()
    if (!cleaned) {
      setTitleError('Title cannot be empty.')
      titleInputRef.current?.focus()
      return
    }
    if (cleaned.length > 160) {
      setTitleError('Title must be 160 characters or fewer.')
      titleInputRef.current?.focus()
      return
    }

    setTitleError('')
    savingTitleRef.current = true
    setSavingTitle(true)
    try {
      const response = await api.patch(`/api/learning-paths/${pathId}`, { title: cleaned })
      shouldRestoreEditTitleFocusRef.current = true
      setLearningPath(response.data)
      setIsEditingTitle(false)
      toast.success('Learning path title updated.')
    } catch (error) {
      console.error('Error renaming learning path:', error)
      toast.error(getApiError(error, 'Failed to update learning path title.'))
    } finally {
      savingTitleRef.current = false
      setSavingTitle(false)
    }
  }

  if (loading) {
    return (
      <div role="status" className="flex items-center justify-center min-h-screen">
        <span className="sr-only">Loading learning path...</span>
        <div
          aria-hidden="true"
          className="animate-spin rounded-pill h-16 w-16 border-b-2 border-primary-500"
        ></div>
      </div>
    )
  }

  if (notFound) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center px-4 text-ink font-body">
        <div className="w-full max-w-md rounded-panel border border-hairline bg-surface-raised p-6 shadow-soft-sm">
          <h1 className="font-display text-title text-ink">Learning path not found</h1>
          <p className="mt-2 text-caption text-ink-muted">
            This learning path is no longer available — it may have been deleted.
          </p>
          <button
            type="button"
            onClick={() => navigate('/dashboard/learning-paths')}
            className="app-btn-primary app-btn-sm mt-5"
          >
            Back to learning paths
          </button>
        </div>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center px-4 text-ink font-body">
        <div
          role="alert"
          className="w-full max-w-md rounded-panel border border-error/25 bg-error/10 p-6 text-error-ink shadow-soft-sm"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <h1 className="font-display text-title text-ink">This learning path could not be loaded</h1>
              <p className="mt-2 text-caption">{loadError}</p>
            </div>
          </div>
          <div className="mt-5 flex flex-wrap gap-3">
            <button type="button" onClick={fetchLearningPath} className="app-btn-primary app-btn-sm">
              Retry
            </button>
            <button
              type="button"
              onClick={() => navigate('/dashboard/learning-paths')}
              className="app-btn-secondary app-btn-sm"
            >
              Back to learning paths
            </button>
          </div>
        </div>
      </div>
    )
  }

  const TEMPLATE_FALLBACK_SOURCES = new Set(['template_fallback', 'template'])
  const isTemplateFallback = TEMPLATE_FALLBACK_SOURCES.has(learningPath?.generation_source)

  const { displayItems, skillGapEntries, hasGeneratedStages } = buildLearningPathItems(learningPath)
  const displayTitle = getLearningPathTitle(learningPath, {
    fallback: 'Learning Pathway',
    useSkillGaps: false,
  })

  const completedList = Array.isArray(learningPath?.completed_items)
    ? learningPath.completed_items
    : []
  const completedSet = new Set(completedList)
  const totalItemsCount = displayItems.length
  const completedItemsCount = displayItems.filter((item) => completedSet.has(item.key)).length
  const computedPercent = totalItemsCount > 0
    ? Math.round((completedItemsCount / totalItemsCount) * 100)
    : Math.round(learningPath?.progress_percentage || 0)
  const statusMeta = getPathStatusMeta(learningPath?.status)
  const pacingMeta = getPacingStatusMeta(learningPath?.pacing_status)
  const formattedTargetDate = formatIsoDate(learningPath?.target_completion_date, {
    includeYear: true,
  })
  const milestoneDueDates = learningPath?.milestone_due_dates || {}
  const matchedInterviewMap = buildMatchedInterviewMap(learningPath?.matched_interviews)
  const uncheckedItems = displayItems.filter((item) => !completedSet.has(item.key))
  const firstUncheckedKey = uncheckedItems[0]?.key

  const focusAreaCards = (() => {
    const cards = []
    const seen = new Set()
    for (const [skill, level] of skillGapEntries) {
      const norm = normalizeSkillKey(skill)
      seen.add(norm)
      cards.push({
        skill,
        level,
        match: matchedInterviewMap.get(skill.trim().toLowerCase()) || matchedInterviewMap.get(norm) || null,
      })
    }
    if (Array.isArray(learningPath?.matched_interviews)) {
      for (const match of learningPath.matched_interviews) {
        const norm = normalizeSkillKey(match.skill)
        if (!norm || seen.has(norm)) continue
        seen.add(norm)
        cards.push({
          skill: match.skill,
          level: match.level || null,
          match,
        })
      }
    }
    return cards
  })()

  const handleFinishButtonClick = () => {
    if (uncheckedItems.length > 0) {
      setShowFinishModal(true)
      return
    }
    handleMarkCompleted()
  }

  const handleReturnToNextStep = () => {
    pendingFocusStepKeyRef.current = firstUncheckedKey || null
    setShowFinishModal(false)
  }

  const handleToggleItem = async (item) => {
    if (pendingItemsRef.current.has(item.key)) return
    const previousPath = learningPath
    const prevCompleted = Array.isArray(previousPath?.completed_items)
      ? previousPath.completed_items
      : []
    const wasChecked = prevCompleted.includes(item.key)
    const nextChecked = !wasChecked
    const nextCompleted = nextChecked
      ? [...prevCompleted, item.key]
      : prevCompleted.filter((key) => key !== item.key)

    const validKeys = new Set(displayItems.map((entry) => entry.key))
    const doneCount = nextCompleted.filter((key) => validKeys.has(key)).length
    const nextProgress = totalItemsCount === 0
      ? 0
      : doneCount >= totalItemsCount
        ? 100
        : Math.round((doneCount / totalItemsCount) * 1000) / 10
    const nextStatus = totalItemsCount === 0 || doneCount === 0
      ? 'active'
      : doneCount >= totalItemsCount
        ? 'completed'
        : 'in_progress'

    pendingItemsRef.current.add(item.key)
    setPendingItems(new Set(pendingItemsRef.current))
    setLearningPath((current) => (current ? {
      ...current,
      completed_items: nextCompleted,
      progress_percentage: nextProgress,
      status: nextStatus,
    } : current))

    try {
      const response = await api.patch(`/api/learning-paths/${pathId}/progress`, {
        item_key: item.key,
        completed: nextChecked,
      })
      setLearningPath(response.data)
    } catch (error) {
      console.error('Error updating learning path progress:', error)
      setLearningPath(previousPath)
      toast.error(getApiError(error, 'Failed to save progress. Please try again.'))
    } finally {
      pendingItemsRef.current.delete(item.key)
      setPendingItems(new Set(pendingItemsRef.current))
    }
  }

  return (
    <div className="min-h-screen bg-canvas text-ink font-body py-10 px-4">
      <LiveRegion message={exportStatusMessage} />
      <div className="max-w-4xl mx-auto">
        {/* Header */}
        <section className="mb-8">
          <button
            type="button"
            onClick={() => navigate('/dashboard/learning-paths')}
            className="mb-4 inline-flex items-center gap-1.5 text-caption font-medium text-ink-muted transition-colors hover:text-ink"
          >
            <ArrowLeft size={16} aria-hidden="true" />
            Back to Learning Paths
          </button>
          <p className="eyebrow mb-1.5">Learning</p>

          {isEditingTitle ? (
            <form
              onSubmit={handleSaveTitle}
              noValidate
              className="mb-2 flex flex-wrap items-start gap-2"
            >
              <FormField
                ref={titleInputRef}
                type="text"
                label="Learning path title"
                srOnlyLabel
                value={titleDraft}
                onChange={(e) => {
                  setTitleDraft(e.target.value)
                  if (titleError) setTitleError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    cancelEditingTitle()
                  }
                }}
                maxLength={160}
                disabled={savingTitle}
                autoFocus
                error={titleError}
                wrapperClassName="min-w-[200px] max-w-lg flex-1"
                className="app-input h-10 w-full"
              />
              <button
                type="submit"
                disabled={savingTitle}
                aria-busy={savingTitle}
                className="app-btn-primary app-btn-sm mt-0.5"
              >
                Save
              </button>
              <button
                type="button"
                onClick={cancelEditingTitle}
                disabled={savingTitle}
                className="app-btn-secondary app-btn-sm mt-0.5 inline-flex items-center gap-1"
              >
                <X size={14} aria-hidden="true" />
                Cancel
              </button>
            </form>
          ) : (
            <div className="mb-2 flex items-center gap-2.5">
              <h1 className="app-page-title flex items-center gap-3">
                <BookOpen className="shrink-0 text-primary-600 dark:text-primary-400" size={28} aria-hidden="true" />
                <span>{displayTitle}</span>
              </h1>
              <button
                ref={editTitleButtonRef}
                type="button"
                onClick={startEditingTitle}
                aria-label="Edit learning path title"
                title="Edit learning path title"
                className="rounded-lg p-1.5 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-primary-600 dark:hover:text-primary-400"
              >
                <Pencil size={18} aria-hidden="true" />
              </button>
            </div>
          )}

          <p className="app-page-subtitle">
            Follow this structured learning path to build skills and close knowledge gaps
          </p>

          {/* Progress and Study Pace Card */}
          {totalItemsCount > 0 && (
            <div className="mt-6 rounded-card border border-hairline bg-surface-raised px-5 py-4 shadow-soft-xs">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-pill border px-3 py-1 text-caption font-semibold ${statusMeta.badgeClass}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-pill ${statusMeta.dotClass}`} aria-hidden="true" />
                    {statusMeta.label}
                  </span>
                  {pacingMeta && formattedTargetDate && (
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-pill border px-3 py-1 text-caption font-semibold tabular-nums ${pacingMeta.badgeClass}`}
                    >
                      <CheckCircle2 size={14} aria-hidden="true" />
                      {pacingMeta.label} · Target {formattedTargetDate}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-3 text-caption font-medium tabular-nums">
                  <span className="text-ink-muted">
                    {completedItemsCount} of {totalItemsCount} items completed
                  </span>
                  <span className="font-semibold text-success-ink">{computedPercent}%</span>
                </div>
              </div>
              <div
                role="progressbar"
                aria-label="Learning path progress"
                aria-valuenow={computedPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-2 w-full overflow-hidden rounded-pill bg-surface-sunken"
              >
                <div
                  className="h-full rounded-pill bg-success transition-all duration-300"
                  style={{ width: `${computedPercent}%` }}
                />
              </div>

              {/* Compact Study Pacing Toolbar */}
              <form
                onSubmit={handleSaveSchedule}
                noValidate
                className="mt-4 flex flex-col gap-3 border-t border-hairline pt-4"
              >
                <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                  <div className="flex flex-wrap items-start gap-4">
                    <FormField
                      ref={targetDateInputRef}
                      type="date"
                      label="Target Date"
                      value={targetDateDraft}
                      onChange={(e) => {
                        setTargetDateDraft(e.target.value)
                        if (targetDateError) setTargetDateError('')
                      }}
                      min={new Date().toISOString().slice(0, 10)}
                      disabled={savingSchedule}
                      error={targetDateError}
                      labelClassName="mb-1 block whitespace-nowrap text-caption font-medium text-ink-muted"
                      className="app-input h-9 w-40 px-2.5 py-1 text-caption tabular-nums"
                    />
                    <FormField
                      ref={weeklyHoursInputRef}
                      type="number"
                      label="Weekly Study"
                      min={1}
                      max={60}
                      step={1}
                      placeholder="4"
                      value={weeklyHoursDraft}
                      onChange={(e) => {
                        setWeeklyHoursDraft(e.target.value)
                        if (weeklyHoursError) setWeeklyHoursError('')
                      }}
                      disabled={savingSchedule}
                      hint="hrs/wk"
                      hintClassName="mt-1 text-caption text-ink-subtle"
                      error={weeklyHoursError}
                      labelClassName="mb-1 block whitespace-nowrap text-caption font-medium text-ink-muted"
                      className="app-input h-9 w-24 px-2.5 py-1 text-caption tabular-nums"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-2 md:pt-5">
                    <button
                      type="submit"
                      disabled={savingSchedule}
                      aria-busy={savingSchedule}
                      className="app-btn-primary app-btn-sm"
                    >
                      {savingSchedule ? 'Saving…' : 'Save Pace'}
                    </button>
                    <button
                      type="button"
                      onClick={handleExportCalendar}
                      disabled={exportingCalendar}
                      aria-busy={exportingCalendar}
                      className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5"
                    >
                      <CalendarPlus size={15} aria-hidden="true" />
                      <span>{calendarExported ? 'Calendar Exported' : 'Export Calendar (.ics)'}</span>
                    </button>
                  </div>
                </div>

                <div
                  role="group"
                  aria-labelledby={studyDaysLabelId}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <span
                    id={studyDaysLabelId}
                    className="mr-1 text-caption font-medium text-ink-muted"
                  >
                    Study Days
                  </span>
                  {STUDY_DAY_OPTIONS.map((day) => {
                    const selected = studyDaysDraft.includes(day.id)
                    return (
                      <button
                        key={day.id}
                        type="button"
                        aria-pressed={selected}
                        disabled={savingSchedule}
                        onClick={() => toggleStudyDay(day.id)}
                        className={`rounded-pill border px-2.5 py-0.5 text-caption font-medium transition-colors ${
                          selected
                            ? 'border-primary-500/40 bg-primary-500/15 text-primary-700 dark:text-primary-300'
                            : 'border-hairline bg-surface-sunken text-ink-muted hover:text-ink'
                        }`}
                      >
                        {day.label}
                      </button>
                    )
                  })}
                </div>
              </form>
            </div>
          )}
        </section>

        {/* Provenance: a paid path can still be a template. */}
        {isTemplateFallback && (
          <div
            role="status"
            className="mb-8 rounded-card border border-warning/30 bg-warning/10 px-5 py-4 text-caption text-ink"
          >
            <p className="font-semibold text-ink">
              Template used — AI generation unavailable.
            </p>
            <p className="mt-1 text-ink-muted">
              This path follows a generic template. The stages below are the ones saved with your
              path.
            </p>
          </div>
        )}

        {/* Main Learning Pathway */}
        <section className="surface-card p-6 md:p-8 mb-8">
          <div className="mb-6 flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-4">
            <h2 className="app-section-title">
              {isTemplateFallback ? 'Learning Journey' : 'Your Personalized Learning Journey'}
            </h2>
            {totalItemsCount > 0 && (
              <span className="text-caption font-medium text-ink-muted tabular-nums">
                {totalItemsCount} {totalItemsCount === 1 ? 'step' : 'steps'}
              </span>
            )}
          </div>

          {Array.isArray(learningPath?.recommended_courses) &&
            learningPath.recommended_courses.length === 0 && (
              <p
                role="status"
                className="mb-6 rounded-card border border-hairline bg-surface-sunken px-4 py-3 text-center text-caption text-ink-muted"
              >
                No videos available for this path.
              </p>
            )}

          {displayItems.length > 0 ? (
            <ol className="flex flex-col">
              {displayItems.map((item, idx) => {
                const isLast = idx === displayItems.length - 1
                const isCompleted = completedSet.has(item.key)
                const isUpNext = !isCompleted && item.key === firstUncheckedKey
                const stepNum = String(idx + 1).padStart(2, '0')
                const kindLabel = item.type === 'milestone'
                  ? (item.week || 'Milestone')
                  : item.type === 'course'
                    ? 'Learn'
                    : item.type === 'project'
                      ? 'Build'
                      : item.type === 'practice'
                        ? 'Practice'
                        : 'Review'

                const badgeClasses = isCompleted
                  ? 'bg-success/15 text-success-ink border border-success/25'
                  : isUpNext
                    ? 'bg-primary-600 text-white shadow-soft-xs dark:bg-primary-500'
                    : 'bg-surface-sunken border border-hairline text-ink-muted'

                const dueDateLabel = formatIsoDate(milestoneDueDates[item.key])

                return (
                  <li
                    key={item.key}
                    data-step-key={item.key}
                    className="relative flex items-start gap-3 md:gap-4"
                  >
                    {!isLast && (
                      <span
                        aria-hidden="true"
                        className="absolute bottom-0 left-[47px] top-10 w-px bg-hairline md:left-[51px]"
                      />
                    )}

                    <div className="relative z-10 pt-2">
                      <input
                        type="checkbox"
                        checked={isCompleted}
                        disabled={pendingItems.has(item.key)}
                        onChange={() => handleToggleItem(item)}
                        aria-label={`Mark Step ${stepNum} ${item.title} as completed`}
                        className="h-5 w-5 shrink-0 cursor-pointer rounded border border-hairline-strong bg-surface-raised accent-primary-600 focus:outline-none focus:ring-2 focus:ring-primary-500/25 disabled:cursor-not-allowed disabled:opacity-60"
                      />
                    </div>

                    <span
                      className={`relative z-10 mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-pill text-caption font-bold tabular-nums transition-colors ${badgeClasses}`}
                    >
                      {stepNum}
                    </span>

                    <div className={`min-w-0 flex-1 pt-0.5 ${isLast ? '' : 'pb-8'}`}>
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-pill bg-surface-sunken px-2.5 py-0.5 text-caption font-medium text-ink-muted tabular-nums">
                          <span>{kindLabel}</span>
                          {dueDateLabel && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>Due {dueDateLabel}</span>
                            </>
                          )}
                        </span>
                        {isUpNext && (
                          <span className="rounded-pill bg-primary-500/10 px-2.5 py-0.5 text-caption font-semibold text-primary-600 dark:text-primary-400">
                            Up Next
                          </span>
                        )}
                      </div>

                      <Heading
                        level={3}
                        className={`text-title transition-colors ${
                          isCompleted
                            ? 'text-ink-muted line-through decoration-hairline-strong'
                            : 'text-ink'
                        }`}
                      >
                        {item.title}
                      </Heading>

                      {item.description && (
                        <p className="mt-1 text-caption leading-relaxed text-ink-muted">
                          {item.description}
                        </p>
                      )}
                      {item.whyRecommended && (
                        <p className="mt-3 rounded-card border border-hairline bg-surface-sunken px-3.5 py-2.5 text-caption text-ink-muted">
                          <span className="font-semibold text-ink">Why recommended: </span>
                          {item.whyRecommended}
                        </p>
                      )}
                      {item.whatItAchieves && (
                        <p className="mt-2 rounded-card border border-hairline bg-surface-sunken px-3.5 py-2.5 text-caption text-ink-muted">
                          <span className="font-semibold text-ink">What it achieves: </span>
                          {item.whatItAchieves}
                        </p>
                      )}

                      {/* YouTube Player or Thumbnail Preview */}
                      {item.type === 'course' && item.video_id && (
                        <div className="mt-4 max-w-md">
                          <button
                            type="button"
                            aria-label={`Play ${item.title}`}
                            className="relative group/thumb block w-full cursor-pointer overflow-hidden rounded-card border border-hairline shadow-soft-xs"
                            onClick={() => setActiveLightboxVideo(item)}
                          >
                            {(item.thumbnail_url || item.thumbnail) ? (
                              <img
                                src={item.thumbnail_url || item.thumbnail}
                                alt={item.title}
                                loading="lazy"
                                decoding="async"
                                width="480"
                                height="360"
                                className="h-40 w-full object-cover transition-transform duration-300 group-hover/thumb:scale-105"
                              />
                            ) : (
                              <div
                                aria-hidden="true"
                                className="flex h-40 w-full items-center justify-center bg-gradient-to-br from-surface-sunken via-surface-raised to-surface-sunken text-ink-subtle"
                              >
                                <Video size={40} />
                              </div>
                            )}
                            <div className="absolute inset-0 flex items-center justify-center bg-black/40 transition-colors group-hover/thumb:bg-black/50">
                              <div className="rounded-pill bg-surface-overlay p-3 text-primary-600 shadow-soft transition-transform group-hover/thumb:scale-110 dark:text-primary-400">
                                <Video size={24} className="fill-current" aria-hidden="true" />
                              </div>
                            </div>
                          </button>
                        </div>
                      )}

                      {item.type === 'milestone' ? null : item.type === 'course' ? (
                        item.video_id ? (
                          <button
                            type="button"
                            onClick={() => setActiveLightboxVideo(item)}
                            className="app-btn-secondary app-btn-sm mt-4 inline-flex items-center gap-2"
                          >
                            Play Video
                            <Video size={14} aria-hidden="true" />
                          </button>
                        ) : item.url ? (
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="app-btn-secondary app-btn-sm mt-4 inline-flex items-center gap-2"
                          >
                            Open Course
                            <ExternalLink size={14} aria-hidden="true" />
                          </a>
                        ) : null
                      ) : item.url ? (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="app-btn-secondary app-btn-sm mt-4 inline-flex items-center gap-2"
                        >
                          {item.type === 'project' ? 'View Project' : 'Solve Problem'}
                          <ExternalLink size={14} aria-hidden="true" />
                        </a>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ol>
          ) : (
            <div className="rounded-panel border border-dashed border-hairline-strong bg-surface-sunken px-6 py-16 text-center">
              <BookOpen className="mx-auto mb-4 text-ink-subtle" size={32} />
              <h3 className="text-title text-ink mb-2">Your learning path is ready</h3>
              <p className="mx-auto max-w-2xl text-body text-ink-muted">
                The path was generated, but no course, project, or practice items were returned yet.
                Use the focus areas below to continue manually.
              </p>
            </div>
          )}
        </section>

        {/* Focus Areas */}
        {focusAreaCards.length > 0 && (
          <section className="surface-card p-6 md:p-8 mb-8">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
              <h2 className="app-section-title flex items-center gap-3">
                <Target size={24} className="text-warning-ink" aria-hidden="true" />
                Key Focus Areas
              </h2>
              {matchedInterviewMap.size > 0 && (
                <span className="text-caption text-ink-muted">
                  Matched to live interview bank
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {focusAreaCards.map(({ skill, level, match }) => {
                const isWeak = typeof level === 'string' && ['weak', 'high'].includes(level.toLowerCase())
                const modeLabel = match ? formatInterviewMode(match.mode) : ''
                const durationLabel = match ? formatDurationMinutes(match.duration_sec) : ''
                const interviewUrl = match
                  ? `/dashboard/interview?problem=${encodeURIComponent(match.problem_slug)}&mode=${encodeURIComponent(match.mode)}`
                  : null

                return (
                  <div
                    key={skill}
                    className="flex flex-col justify-between rounded-card border border-hairline bg-surface-raised p-4 shadow-soft-xs"
                  >
                    <div>
                      <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-pill px-2.5 py-0.5 text-caption font-semibold ${
                            isWeak
                              ? 'bg-warning/15 text-warning-ink'
                              : 'bg-surface-sunken text-ink-muted'
                          }`}
                        >
                          <span className="capitalize">{skill}</span>
                          {level && <span className="capitalize">({level})</span>}
                        </span>
                      </div>

                      {match ? (
                        <>
                          <Heading level={3} className="text-title text-ink">
                            {match.problem_title}
                          </Heading>
                          {(modeLabel || durationLabel) && (
                            <p className="mt-1 text-caption text-ink-muted tabular-nums">
                              {[modeLabel, durationLabel].filter(Boolean).join(' · ')}
                            </p>
                          )}
                        </>
                      ) : (
                        <p className="text-caption text-ink-muted">
                          Focus skill in your study plan
                        </p>
                      )}
                    </div>

                    {match && interviewUrl && (
                      <div className="mt-4 flex flex-col gap-2">
                        {match.verified && (
                          <div className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-success/30 bg-success/15 px-3 py-1.5 text-caption font-semibold text-success-ink">
                            <BadgeCheck size={16} aria-hidden="true" />
                            <span>Verified Practice</span>
                          </div>
                        )}
                        <Link
                          to={interviewUrl}
                          className={`${
                            match.verified ? 'app-btn-secondary' : 'app-btn-primary'
                          } app-btn-sm w-full justify-center`}
                        >
                          Practice Mock Interview
                        </Link>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {/* Progress Tips */}
        <div className="rounded-panel border border-success/20 bg-success/10 p-6 md:p-8">
          <Heading level={2} className="mb-4 flex items-center gap-2 text-title text-ink">
            <BookOpen size={20} className="text-success-ink" aria-hidden="true" />
            Learning Tips
          </Heading>
          <ul className="space-y-3 text-body text-ink-muted">
            <li className="flex items-start">
              <ArrowRight size={16} className="mr-3 mt-1 shrink-0 text-success-ink" aria-hidden="true" />
              <span>Follow the pathway in order. Each step builds on the previous one</span>
            </li>
            <li className="flex items-start">
              <ArrowRight size={16} className="mr-3 mt-1 shrink-0 text-success-ink" aria-hidden="true" />
              <span>Complete courses first, then build projects to apply what you&apos;ve learned</span>
            </li>
            <li className="flex items-start">
              <ArrowRight size={16} className="mr-3 mt-1 shrink-0 text-success-ink" aria-hidden="true" />
              <span>Use practice problems to test your knowledge and identify weak areas</span>
            </li>
            {!hasGeneratedStages && (
              <li className="flex items-start">
                <ArrowRight size={16} className="mr-3 mt-1 shrink-0 text-success-ink" aria-hidden="true" />
                <span>Spend 2-4 weeks on each module before moving to the next</span>
              </li>
            )}
          </ul>
        </div>

        {/* Action Buttons */}
        <footer className="mt-10 flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => navigate('/dashboard/learning-paths')}
              className="app-btn-primary"
            >
              Back to Learning Paths
            </button>
            {learningPath?.status !== 'completed' && (
              <button
                type="button"
                onClick={handleFinishButtonClick}
                disabled={completing}
                aria-busy={completing}
                className="app-btn-secondary flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Check size={18} className="shrink-0 text-success-ink" aria-hidden="true" />
                <span>Mark Finished</span>
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => navigate('/jobs')}
            className="app-btn-secondary"
          >
            Explore More Opportunities
          </button>
        </footer>

        {/* Finish Confirmation Modal when unchecked items remain */}
        <Modal
          isOpen={showFinishModal}
          onClose={() => {
            if (!completing) setShowFinishModal(false)
          }}
          size="md"
          title="Finish learning path early?"
          footer={
            <div className="flex flex-wrap items-center justify-end gap-3">
              <button
                type="button"
                onClick={handleReturnToNextStep}
                disabled={completing}
                className="app-btn-secondary app-btn-sm"
              >
                Return to Next Step
              </button>
              <button
                type="button"
                onClick={handleMarkCompleted}
                disabled={completing}
                aria-busy={completing}
                className="app-btn-primary app-btn-sm"
              >
                {completing ? 'Finishing…' : 'Finish Now'}
              </button>
            </div>
          }
        >
          <p className="text-body text-ink-muted">
            You still have{' '}
            <span className="font-semibold text-ink">
              {uncheckedItems.length} unchecked {uncheckedItems.length === 1 ? 'item' : 'items'}
            </span>{' '}
            remaining. Marking this path finished will check off all remaining steps.
          </p>
          <ul className="mt-4 space-y-2">
            {uncheckedItems.map((item) => (
              <li
                key={item.key}
                className="flex items-center justify-between gap-3 rounded-card border border-hairline bg-surface-sunken px-3.5 py-2.5 text-caption"
              >
                <span className="font-medium text-ink">{item.title}</span>
                {item.week && (
                  <span className="shrink-0 text-ink-muted">{item.week}</span>
                )}
              </li>
            ))}
          </ul>
        </Modal>

        {/* Full Screen Theater Lightbox — native <dialog> via the shared Modal. */}
        <Modal
          isOpen={Boolean(activeLightboxVideo)}
          onClose={() => setActiveLightboxVideo(null)}
          size="xl"
          title={activeLightboxVideo?.title}
        >
          {activeLightboxVideo && (
            <div className="aspect-video w-full overflow-hidden rounded-card border border-hairline bg-black">
              <iframe
                src={`https://www.youtube.com/embed/${activeLightboxVideo.video_id}?autoplay=1`}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                allowFullScreen
                title={activeLightboxVideo.title}
                className="w-full h-full border-0"
              />
            </div>
          )}
        </Modal>
        <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
      </div>
    </div>
  )
}

export default LearningPathPage
