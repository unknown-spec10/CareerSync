import { forwardRef, useCallback, useEffect, useId, useRef, useState } from 'react'
import { AlertCircle, CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import {
  MONTH_OPTIONS,
  addDaysToIso,
  daysInMonth,
  formatDateForDisplay,
  monthGrid,
  moveMonth,
  parseIsoDate,
  shiftIsoMonths,
  toDateInputValue,
  toIsoDate,
  todayIso,
  weekdayOfIso,
} from '../utils/dates'

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']

const NAV_BUTTON_CLASS =
  'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-card text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent'

const FOOTER_BUTTON_CLASS =
  'rounded-card px-2 py-1 text-caption font-semibold transition-colors hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent'

const FOCUSABLE_SELECTOR = 'button, select, input, textarea, [href], [tabindex]'

/**
 * App-themed calendar picker for profile dates.
 *
 * The trigger behaves like a form field, while the popup is a compact month
 * grid with month/year selects, arrow-key day navigation, Today/Clear/Close
 * actions, light dismiss and focus return. Values are ISO `YYYY-MM-DD`.
 */
const DatePicker = forwardRef(function DatePicker(
  {
    id,
    label,
    value,
    onChange,
    min,
    disabled = false,
    placeholder = 'Select date',
    error,
  },
  ref
) {
  const reactId = useId()
  const fieldId = id || `${reactId}-date`
  const labelId = `${fieldId}-label`
  const valueId = `${fieldId}-value`
  const panelId = `${fieldId}-panel`
  const hasError = Boolean(error)
  const errorId = hasError ? `${fieldId}-error` : undefined

  const selectedIso = toDateInputValue(value)
  const minIso = toDateInputValue(min)
  const today = todayIso()
  const minParts = parseIsoDate(minIso)
  const initialParts = parseIsoDate(selectedIso || today) || parseIsoDate(today)

  const [open, setOpen] = useState(false)
  const [view, setView] = useState({
    year: initialParts?.year || 2000,
    month: initialParts?.month || 1,
  })
  const [focusedIso, setFocusedIso] = useState(selectedIso || today)

  const wrapperRef = useRef(null)
  const triggerRef = useRef(null)
  const panelRef = useRef(null)
  const dayRefs = useRef(new Map())
  const focusDayOnRenderRef = useRef(false)

  const setTriggerNode = useCallback(
    (node) => {
      triggerRef.current = node
      if (typeof ref === 'function') {
        ref(node)
      } else if (ref) {
        ref.current = node
      }
    },
    [ref]
  )

  useEffect(() => {
    if (!open) return undefined
    const handleOutsideInteraction = (event) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target)) {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', handleOutsideInteraction)
    document.addEventListener('focusin', handleOutsideInteraction)
    return () => {
      document.removeEventListener('pointerdown', handleOutsideInteraction)
      document.removeEventListener('focusin', handleOutsideInteraction)
    }
  }, [open])

  // The calendar is a modal dialog, so make everything outside its ancestor
  // path inert while it is open (native inert removes them from tab order and
  // pointer interaction even where a top-layer <dialog> is not used).
  useEffect(() => {
    if (!open) return undefined
    const panel = panelRef.current
    if (!panel || typeof document === 'undefined') return undefined
    const changed = []
    let node = panel
    while (node && node !== document.body) {
      const parent = node.parentElement
      if (!parent) break
      for (const sibling of parent.children) {
        if (sibling === node || sibling === triggerRef.current) continue
        if (!sibling.inert) {
          sibling.inert = true
          changed.push(sibling)
        }
      }
      node = parent
    }
    return () => {
      for (const element of changed) element.inert = false
    }
  }, [open])

  useEffect(() => {
    if (!open || !focusDayOnRenderRef.current) return
    const target = dayRefs.current.get(focusedIso)
    if (target) {
      if (!target.disabled) target.focus()
      focusDayOnRenderRef.current = false
    }
  }, [open, focusedIso, view.year, view.month])

  const closeCalendar = (returnFocus = false) => {
    setOpen(false)
    if (returnFocus) triggerRef.current?.focus()
  }

  const goToMonth = (year, month) => {
    let nextYear = year
    let nextMonth = month
    if (
      minParts &&
      nextYear * 12 + nextMonth - 1 < minParts.year * 12 + minParts.month - 1
    ) {
      nextYear = minParts.year
      nextMonth = minParts.month
    }
    setView({ year: nextYear, month: nextMonth })
    const currentParts = parseIsoDate(focusedIso) || parseIsoDate(selectedIso || today)
    const day = Math.min(currentParts?.day || 1, daysInMonth(nextYear, nextMonth))
    let candidate = toIsoDate(nextYear, nextMonth, day)
    if (minIso && candidate && candidate < minIso) candidate = minIso
    if (candidate) setFocusedIso(candidate)
  }

  const openCalendar = () => {
    if (disabled) return
    let base = selectedIso || minIso || today
    if (minIso && base < minIso) base = minIso
    const parts = parseIsoDate(base) || parseIsoDate(today)
    if (!parts) return
    setView({ year: parts.year, month: parts.month })
    setFocusedIso(parts.iso)
    focusDayOnRenderRef.current = true
    setOpen(true)
  }

  const toggleCalendar = () => {
    if (open) {
      closeCalendar(false)
    } else {
      openCalendar()
    }
  }

  const selectDate = (iso) => {
    onChange?.(iso)
    closeCalendar(true)
  }

  const changeMonth = (delta) => {
    const next = moveMonth(view.year, view.month, delta)
    goToMonth(next.year, next.month)
  }

  const handleDayKeyDown = (event, iso) => {
    let nextIso = ''
    if (event.key === 'ArrowLeft') nextIso = addDaysToIso(iso, -1)
    else if (event.key === 'ArrowRight') nextIso = addDaysToIso(iso, 1)
    else if (event.key === 'ArrowUp') nextIso = addDaysToIso(iso, -7)
    else if (event.key === 'ArrowDown') nextIso = addDaysToIso(iso, 7)
    else if (event.key === 'Home') nextIso = addDaysToIso(iso, -weekdayOfIso(iso))
    else if (event.key === 'End') nextIso = addDaysToIso(iso, 6 - weekdayOfIso(iso))
    else if (event.key === 'PageUp') nextIso = shiftIsoMonths(iso, -1)
    else if (event.key === 'PageDown') nextIso = shiftIsoMonths(iso, 1)
    else return

    event.preventDefault()
    if (!nextIso || (minIso && nextIso < minIso)) return
    const nextParts = parseIsoDate(nextIso)
    if (!nextParts) return
    setView((prev) =>
      prev.year === nextParts.year && prev.month === nextParts.month
        ? prev
        : { year: nextParts.year, month: nextParts.month }
    )
    setFocusedIso(nextIso)
    focusDayOnRenderRef.current = true
  }

  const handlePanelKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeCalendar(true)
      return
    }

    if (event.key === 'Tab') {
      const panel = panelRef.current
      if (!panel) return
      const focusables = Array.from(panel.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
        (el) => !el.disabled && el.tabIndex >= 0
      )
      if (focusables.length === 0) return

      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement

      if (event.shiftKey) {
        if (active === first || !panel.contains(active) || active === panel) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !panel.contains(active) || active === panel) {
        event.preventDefault()
        first.focus()
      }
    }
  }

  const currentMonthIndex = view.year * 12 + view.month - 1
  const minMonthIndex = minParts ? minParts.year * 12 + minParts.month - 1 : null
  const prevDisabled = minMonthIndex !== null && currentMonthIndex <= minMonthIndex
  const todayDisabled = Boolean(minIso && today < minIso)

  const currentYear = Number(today.slice(0, 4))
  const earliestYear = minParts ? minParts.year : Math.min(1970, view.year)
  const latestYear = Math.max(currentYear + 6, view.year)
  const years = []
  for (let year = latestYear; year >= earliestYear; year -= 1) {
    years.push(year)
  }

  const days = monthGrid(view.year, view.month)
  const displayValue = selectedIso ? formatDateForDisplay(selectedIso) : ''

  return (
    <div ref={wrapperRef} className="relative">
      <label id={labelId} htmlFor={fieldId} className="app-label block mb-1.5">
        {label}
      </label>
      <button
        ref={setTriggerNode}
        id={fieldId}
        type="button"
        disabled={disabled}
        aria-labelledby={`${labelId} ${valueId}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-invalid={hasError}
        aria-describedby={errorId}
        onClick={toggleCalendar}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.preventDefault()
            closeCalendar(false)
          }
        }}
        className={[
          'app-input flex cursor-pointer items-center justify-between gap-2 text-left',
          displayValue ? '' : 'text-ink-subtle',
          hasError ? 'border-error focus:border-error focus:ring-error/20' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <span id={valueId} className="min-w-0 truncate">
          {displayValue || placeholder}
        </span>
        <CalendarDays className="h-4 w-4 shrink-0 text-ink-subtle" aria-hidden="true" />
      </button>
      {hasError && (
        <p
          id={errorId}
          role="alert"
          className="mt-1.5 flex items-center gap-1.5 text-caption font-medium text-error-ink"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}

      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-modal="true"
          aria-label={`${label} calendar`}
          onKeyDown={handlePanelKeyDown}
          className="absolute left-0 top-[calc(100%+0.5rem)] z-50 w-[19rem] max-w-[calc(100vw-4rem)] rounded-card border border-hairline bg-surface-overlay p-4 text-ink shadow-soft-lg"
        >
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-label="Previous month"
              disabled={prevDisabled}
              onClick={() => changeMonth(-1)}
              className={NAV_BUTTON_CLASS}
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <select
                aria-label="Month"
                value={view.month}
                onChange={(event) => goToMonth(view.year, Number(event.target.value))}
                className="app-input-sm min-w-0 flex-1"
              >
                {MONTH_OPTIONS.map((monthName, index) => {
                  const monthValue = index + 1
                  return (
                    <option
                      key={monthName}
                      value={monthValue}
                      disabled={
                        Boolean(minParts) &&
                        view.year === minParts.year &&
                        monthValue < minParts.month
                      }
                    >
                      {monthName}
                    </option>
                  )
                })}
              </select>
              <select
                aria-label="Year"
                value={view.year}
                onChange={(event) => goToMonth(Number(event.target.value), view.month)}
                className="app-input-sm w-[5.25rem] shrink-0"
              >
                {years.map((year) => (
                  <option key={year} value={year}>
                    {year}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              aria-label="Next month"
              onClick={() => changeMonth(1)}
              className={NAV_BUTTON_CLASS}
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          <div className="mt-3 grid grid-cols-7 gap-1 text-center">
            {WEEKDAYS.map((weekday) => (
              <span
                key={weekday}
                aria-hidden="true"
                className="flex h-7 items-center justify-center text-overline text-ink-subtle"
              >
                {weekday}
              </span>
            ))}
          </div>

          <div
            role="group"
            aria-label={`${MONTH_OPTIONS[view.month - 1]} ${view.year}`}
            className="mt-1 grid grid-cols-7 gap-1"
          >
            {days.map(({ iso, day, inMonth }) => {
              const isSelected = iso === selectedIso
              const isToday = iso === today
              const isDisabled = Boolean(minIso && iso < minIso)
              return (
                <button
                  key={iso}
                  ref={(node) => {
                    if (node) dayRefs.current.set(iso, node)
                    else dayRefs.current.delete(iso)
                  }}
                  type="button"
                  disabled={isDisabled}
                  aria-label={formatDateForDisplay(iso)}
                  aria-pressed={isSelected}
                  aria-current={isToday ? 'date' : undefined}
                  tabIndex={iso === focusedIso ? 0 : -1}
                  onClick={() => selectDate(iso)}
                  onKeyDown={(event) => handleDayKeyDown(event, iso)}
                  className={[
                    'flex h-9 w-full items-center justify-center rounded-card text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent',
                    isSelected
                      ? 'bg-primary-600 text-white shadow-soft-xs hover:bg-primary-700 dark:bg-primary-500 dark:text-white dark:hover:bg-primary-600'
                      : isToday
                        ? 'border border-primary-500 text-primary-700 hover:bg-surface-sunken dark:text-primary-300'
                        : inMonth
                          ? 'text-ink hover:bg-surface-sunken'
                          : 'text-ink-subtle hover:bg-surface-sunken',
                  ].join(' ')}
                >
                  {day}
                </button>
              )
            })}
          </div>

          <div className="mt-3 flex items-center justify-between gap-2 border-t border-hairline pt-3">
            <button
              type="button"
              disabled={todayDisabled}
              onClick={() => selectDate(today)}
              className={`${FOOTER_BUTTON_CLASS} text-primary-600 dark:text-primary-300`}
            >
              Today
            </button>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => selectDate('')}
                className={`${FOOTER_BUTTON_CLASS} text-ink-muted hover:text-ink`}
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => closeCalendar(true)}
                className={`${FOOTER_BUTTON_CLASS} text-ink-muted hover:text-ink`}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

DatePicker.displayName = 'DatePicker'

export default DatePicker
