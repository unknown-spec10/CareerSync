import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import Disclosure, { DisclosurePanel, DisclosureTrigger } from '../../../shared/components/Disclosure'
import LiveRegion from '../../../shared/components/LiveRegion'
import Modal from '../../../shared/components/Modal'
import RadioCardGroup, { RadioCard } from '../../../shared/components/RadioCardGroup'
import Tabs, { Tab, TabList, TabPanel } from '../../../shared/components/Tabs'
import { useBusyAction } from '../../../shared/hooks/useBusyAction'
import { PDF_TEMPLATES, RESUME_SECTION_META, isStarterTemplateSummary } from '../utils/resumeTemplates'
import {
  buildResumePayload,
  createInitialTailoringState,
  getTemplateDefaultOrder,
  moveArrayItem,
} from '../utils/resumeTailoring'

const EMPTY_LIST = []

function formatExperienceTitle(item) {
  const title = String(item?.title || '').trim()
  const company = String(item?.company || '').trim()
  return [title, company].filter(Boolean).join(' - ') || 'Untitled Experience'
}

function formatProjectTitle(item) {
  return String(item?.name || item?.title || '').trim() || 'Untitled Project'
}

function formatEducationTitle(item) {
  const institution = String(item?.institution || '').trim()
  const degree = [item?.degree, item?.field].filter(Boolean).join(' in ').trim()
  return [institution, degree].filter(Boolean).join(' - ') || 'Education Entry'
}

async function defaultPreviewRequest(payload) {
  try {
    const response = await api.post('/api/student/resumes/preview', payload, {
      responseType: 'blob',
      invalidateCache: false,
    })
    const rawCount =
      response?.headers?.['x-resume-page-count'] ??
      response?.headers?.['X-Resume-Page-Count'] ??
      null
    const parsedCount = rawCount != null ? Number.parseInt(String(rawCount), 10) : NaN
    const pageCount = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : null
    const blob =
      response?.data instanceof Blob
        ? response.data
        : new Blob([response?.data || ''], { type: 'application/pdf' })
    return { ok: true, blob, pageCount }
  } catch (err) {
    return { ok: false, error: getApiError(err, 'Could not render PDF preview.') }
  }
}

export default function ResumeBuilderModal({
  isOpen,
  onClose,
  profileSummary = '',
  profileSkills = EMPTY_LIST,
  profileExperience = EMPTY_LIST,
  profileProjects = EMPTY_LIST,
  profileEducation = EMPTY_LIST,
  profileCertifications = EMPTY_LIST,
  defaultLabel = '',
  generating = false,
  atCap = false,
  maxResumes = 10,
  onPreview,
  onGenerate,
}) {
  const labelInputId = useId()
  const summaryInputId = useId()
  const skillsInputId = useId()

  const [activeTab, setActiveTab] = useState('tailor')
  const [template, setTemplate] = useState('classic')
  const [label, setLabel] = useState('')
  const [setAsPrimary, setSetAsPrimary] = useState(true)
  const [tailoring, setTailoring] = useState(() =>
    createInitialTailoringState({
      profileSummary,
      profileSkills,
      profileExperience,
      profileProjects,
      profileEducation,
      profileCertifications,
      template: 'classic',
    })
  )
  const [expandedSections, setExpandedSections] = useState({})
  const [submitError, setSubmitError] = useState('')

  const [previewUrl, setPreviewUrl] = useState('')
  const [previewPageCount, setPreviewPageCount] = useState(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [previewDirty, setPreviewDirty] = useState(false)
  const [liveStatusMessage, setLiveStatusMessage] = useState('')

  const initialTailoringRef = useRef(tailoring)
  const previewUrlRef = useRef('')
  const previewDirtyRef = useRef(false)
  const previewRequestSeqRef = useRef(0)
  const prevOpenRef = useRef(false)
  const bulletInputRefs = useRef(new Map())
  const addBulletButtonRefs = useRef(new Map())
  const pendingBulletFocusRef = useRef(null)

  const setBulletInputRef = useCallback((entryKey, bulletIdx) => (el) => {
    const key = `${entryKey}:${bulletIdx}`
    if (el) {
      bulletInputRefs.current.set(key, el)
    } else {
      bulletInputRefs.current.delete(key)
    }
  }, [])

  const setAddBulletButtonRef = useCallback((entryKey) => (el) => {
    if (el) {
      addBulletButtonRefs.current.set(entryKey, el)
    } else {
      addBulletButtonRefs.current.delete(entryKey)
    }
  }, [])

  useEffect(() => {
    const target = pendingBulletFocusRef.current
    if (!target) return
    pendingBulletFocusRef.current = null
    if (target.type === 'bullet') {
      bulletInputRefs.current.get(`${target.entryKey}:${target.bulletIdx}`)?.focus()
    } else if (target.type === 'add') {
      addBulletButtonRefs.current.get(target.entryKey)?.focus()
    }
  }, [tailoring])

  const revokePreviewUrl = useCallback(() => {
    if (previewUrlRef.current) {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(previewUrlRef.current)
      }
      previewUrlRef.current = ''
    }
    setPreviewUrl('')
  }, [])

  useEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = Boolean(isOpen)

    if (!isOpen) {
      if (wasOpen) {
        previewRequestSeqRef.current += 1
        pendingBulletFocusRef.current = null
        revokePreviewUrl()
        setPreviewPageCount(null)
        setPreviewError('')
        setPreviewLoading(false)
        previewDirtyRef.current = false
        setPreviewDirty(false)
        setLiveStatusMessage('')
      }
      return
    }

    if (!wasOpen) {
      const initial = createInitialTailoringState({
        profileSummary,
        profileSkills,
        profileExperience,
        profileProjects,
        profileEducation,
        profileCertifications,
        template: 'classic',
      })
      initialTailoringRef.current = initial
      pendingBulletFocusRef.current = null
      setActiveTab('tailor')
      setTemplate('classic')
      setLabel(defaultLabel || 'Classic ATS Resume')
      setSetAsPrimary(true)
      setTailoring(initial)
      const hasStarterSummary =
        !String(profileSummary || '').trim() || isStarterTemplateSummary(profileSummary)
      setExpandedSections({
        summary: hasStarterSummary,
        experience: initial.experienceItems.length > 0,
      })
      setSubmitError('')
      revokePreviewUrl()
      setPreviewPageCount(null)
      setPreviewError('')
      setPreviewLoading(false)
      previewDirtyRef.current = false
      setPreviewDirty(false)
      setLiveStatusMessage('')
    }
  }, [
    isOpen,
    defaultLabel,
    profileSummary,
    profileSkills,
    profileExperience,
    profileProjects,
    profileEducation,
    profileCertifications,
    revokePreviewUrl,
  ])

  useEffect(() => () => revokePreviewUrl(), [revokePreviewUrl])

  const currentPayload = useMemo(
    () =>
      buildResumePayload({
        template,
        label,
        setAsPrimary,
        state: tailoring,
        initialState: initialTailoringRef.current,
      }),
    [template, label, setAsPrimary, tailoring]
  )

  // Latest payload identity, updated on every render. Used to detect edits made
  // while an in-flight preview was rendering so its result cannot clear the
  // "changes since preview" hint.
  const latestPayloadRef = useRef(currentPayload)
  latestPayloadRef.current = currentPayload

  const markPreviewDirty = useCallback((announce = true) => {
    if (previewUrlRef.current && !previewDirtyRef.current) {
      previewDirtyRef.current = true
      setPreviewDirty(true)
      if (announce) {
        setLiveStatusMessage('Changes made since last preview. Refresh preview to update.')
      }
      return true
    }
    return false
  }, [])

  const updateTailoring = useCallback(
    (updater, { statusMessage = '' } = {}) => {
      setTailoring((prev) => (typeof updater === 'function' ? updater(prev) : updater))
      const becameDirty = markPreviewDirty(!statusMessage)
      if (statusMessage) {
        setLiveStatusMessage(
          becameDirty ? `${statusMessage} Changes made since last preview.` : statusMessage
        )
      }
    },
    [markPreviewDirty]
  )

  const handleTemplateSelect = (nextTemplateId) => {
    setTemplate(nextTemplateId)
    const found = PDF_TEMPLATES.find((t) => t.id === nextTemplateId)
    if (found && (!label || PDF_TEMPLATES.some((t) => `${t.name} Resume` === label))) {
      setLabel(`${found.name} Resume`)
    }
    setTailoring((prev) =>
      prev.sectionOrderCustomized
        ? prev
        : { ...prev, sectionOrder: getTemplateDefaultOrder(nextTemplateId) }
    )
    markPreviewDirty()
  }

  const runPreview = useCallback(async () => {
    if (generating) return
    const reqId = ++previewRequestSeqRef.current
    const requestedPayload = currentPayload
    setPreviewLoading(true)
    setPreviewError('')
    setLiveStatusMessage('Rendering dry-run PDF preview…')

    try {
      const previewFn = onPreview || defaultPreviewRequest
      const result = await previewFn(requestedPayload)

      if (reqId !== previewRequestSeqRef.current) return

      if (result?.ok && result.blob) {
        if (previewUrlRef.current) {
          URL.revokeObjectURL(previewUrlRef.current)
        }
        const nextUrl = URL.createObjectURL(result.blob)
        const nextPageCount = result.pageCount ?? null
        const nextPageCountLabel =
          nextPageCount != null
            ? `${nextPageCount} ${nextPageCount === 1 ? 'page' : 'pages'}`
            : null
        const isStale = requestedPayload !== latestPayloadRef.current
        previewUrlRef.current = nextUrl
        setPreviewUrl(nextUrl)
        setPreviewPageCount(nextPageCount)
        // If the user edited while this preview was rendering, the URL is
        // already stale: keep the dirty marker instead of clearing it.
        previewDirtyRef.current = isStale
        setPreviewDirty(isStale)
        setPreviewError('')
        if (isStale) {
          setLiveStatusMessage(
            nextPageCountLabel
              ? `PDF preview ready: ${nextPageCountLabel}. Changes made since last preview.`
              : 'PDF preview ready. Changes made since last preview.'
          )
        } else {
          setLiveStatusMessage(
            nextPageCountLabel ? `PDF preview ready: ${nextPageCountLabel}.` : 'PDF preview ready.'
          )
        }
      } else {
        setPreviewError(result?.error || 'Could not render PDF preview.')
        setLiveStatusMessage('')
      }
    } catch (err) {
      if (reqId !== previewRequestSeqRef.current) return
      setPreviewError(getApiError(err, 'Could not render PDF preview.'))
      setLiveStatusMessage('')
    } finally {
      if (reqId === previewRequestSeqRef.current) {
        setPreviewLoading(false)
      }
    }
  }, [currentPayload, generating, onPreview])

  const previewAction = useBusyAction(previewLoading, { disabled: generating })

  const handlePreviewAction = () => {
    setActiveTab('preview')
    void runPreview()
  }

  const handleTabChange = (nextTab) => {
    setActiveTab(nextTab)
    if (nextTab === 'preview' && !previewUrlRef.current && !previewLoading) {
      void runPreview()
    }
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (generating || atCap) return
    setSubmitError('')

    const result = await onGenerate?.(currentPayload)
    if (result?.ok) {
      onClose?.()
    } else if (result?.error) {
      setSubmitError(result.error)
    }
  }

  const moveSection = (index, delta, sectionLabel) => {
    const nextIdx = index + delta
    if (generating || nextIdx < 0 || nextIdx >= tailoring.sectionOrder.length) return
    const total = tailoring.sectionOrder.length
    updateTailoring(
      (prev) => ({
        ...prev,
        sectionOrder: moveArrayItem(prev.sectionOrder, index, delta),
        sectionOrderCustomized: true,
      }),
      {
        statusMessage: `Moved ${sectionLabel} section to position ${nextIdx + 1} of ${total}.`,
      }
    )
  }

  const moveListItem = (stateKey, index, delta, total, itemLabel) => {
    const nextIdx = index + delta
    if (generating || nextIdx < 0 || nextIdx >= total) return
    updateTailoring(
      (prev) => ({
        ...prev,
        [stateKey]: moveArrayItem(prev[stateKey], index, delta),
      }),
      {
        statusMessage: `Moved ${itemLabel} to position ${nextIdx + 1} of ${total}.`,
      }
    )
  }

  const toggleSectionExpanded = (sectionKey, nextOpen) => {
    setExpandedSections((prev) => ({ ...prev, [sectionKey]: nextOpen }))
  }

  const getSectionBadge = (sectionKey) => {
    if (sectionKey === 'summary') {
      return tailoring.summaryEnabled ? null : 'Excluded'
    }
    if (sectionKey === 'skills') {
      return tailoring.skillsEnabled ? null : 'Excluded'
    }
    const listMap = {
      experience: tailoring.experienceItems,
      projects: tailoring.projectItems,
      education: tailoring.educationItems,
      certifications: tailoring.certificationItems,
    }
    const items = listMap[sectionKey] || []
    if (items.length === 0) return null
    const includedCount = items.filter((item) => item.included).length
    return `${includedCount} of ${items.length} included`
  }

  const renderSectionBody = (sectionKey) => {
    if (sectionKey === 'summary') {
      return (
        <div className="space-y-3 p-4">
          <label className="flex items-center gap-2.5 text-caption font-medium text-ink cursor-pointer">
            <input
              type="checkbox"
              checked={tailoring.summaryEnabled}
              onChange={(e) =>
                updateTailoring((prev) => ({ ...prev, summaryEnabled: e.target.checked }))
              }
              disabled={generating}
              className="h-4 w-4 rounded border-hairline text-primary-600 focus:ring-primary-500"
            />
            <span>Include Summary section in this PDF</span>
          </label>
          <div>
            <label htmlFor={summaryInputId} className="app-label mb-1 block">
              Tailored Summary
            </label>
            <textarea
              id={summaryInputId}
              rows={3}
              value={tailoring.summaryDraft}
              onChange={(e) =>
                updateTailoring((prev) => ({ ...prev, summaryDraft: e.target.value }))
              }
              disabled={generating || !tailoring.summaryEnabled}
              placeholder="Highlight keywords and achievements for your target role..."
              className="app-textarea w-full text-caption disabled:opacity-60"
            />
          </div>
        </div>
      )
    }

    if (sectionKey === 'skills') {
      return (
        <div className="space-y-3 p-4">
          <label className="flex items-center gap-2.5 text-caption font-medium text-ink cursor-pointer">
            <input
              type="checkbox"
              checked={tailoring.skillsEnabled}
              onChange={(e) =>
                updateTailoring((prev) => ({ ...prev, skillsEnabled: e.target.checked }))
              }
              disabled={generating}
              className="h-4 w-4 rounded border-hairline text-primary-600 focus:ring-primary-500"
            />
            <span>Include Skills section in this PDF</span>
          </label>
          <div>
            <label htmlFor={skillsInputId} className="app-label mb-1 block">
              Highlighted Skills (comma-separated)
            </label>
            <input
              id={skillsInputId}
              type="text"
              value={tailoring.skillsDraft}
              onChange={(e) =>
                updateTailoring((prev) => ({ ...prev, skillsDraft: e.target.value }))
              }
              disabled={generating || !tailoring.skillsEnabled}
              placeholder="Python, FastAPI, React, PostgreSQL, Docker"
              className="app-input w-full text-caption disabled:opacity-60"
            />
          </div>
        </div>
      )
    }

    if (sectionKey === 'experience' || sectionKey === 'projects') {
      const stateKey = sectionKey === 'experience' ? 'experienceItems' : 'projectItems'
      const items = tailoring[stateKey]
      const titleFn = sectionKey === 'experience' ? formatExperienceTitle : formatProjectTitle
      const emptyLabel =
        sectionKey === 'experience'
          ? 'No experience entries in your master profile yet.'
          : 'No projects in your master profile yet.'

      if (items.length === 0) {
        return <p className="p-4 text-caption text-ink-muted">{emptyLabel}</p>
      }

      return (
        <div className="divide-y divide-hairline">
          {items.map((item, idx) => {
            const titleText = titleFn(item.raw)
            const entryKey = `${stateKey}:${item._id}`
            const moveUpDisabled = generating || idx === 0
            const moveDownDisabled = generating || idx === items.length - 1
            return (
              <div
                key={item._id}
                className={`p-3.5 transition-colors ${
                  item.included ? 'bg-surface-raised' : 'bg-surface-sunken/40'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <label className="flex min-w-0 flex-1 items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={item.included}
                      onChange={(e) => {
                        const checked = e.target.checked
                        updateTailoring((prev) => ({
                          ...prev,
                          [stateKey]: prev[stateKey].map((entry, i) =>
                            i === idx ? { ...entry, included: checked } : entry
                          ),
                        }))
                      }}
                      disabled={generating}
                      className="h-4 w-4 shrink-0 rounded border-hairline text-primary-600 focus:ring-primary-500"
                    />
                    <span
                      className={`truncate text-caption ${
                        item.included ? 'font-semibold text-ink' : 'text-ink-muted line-through'
                      }`}
                    >
                      {titleText}
                    </span>
                  </label>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={(event) => {
                        if (moveUpDisabled) {
                          event.preventDefault()
                          return
                        }
                        moveListItem(stateKey, idx, -1, items.length, titleText)
                      }}
                      aria-disabled={moveUpDisabled ? 'true' : undefined}
                      aria-label={`Move ${titleText} up`}
                      className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-35"
                    >
                      <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={(event) => {
                        if (moveDownDisabled) {
                          event.preventDefault()
                          return
                        }
                        moveListItem(stateKey, idx, 1, items.length, titleText)
                      }}
                      aria-disabled={moveDownDisabled ? 'true' : undefined}
                      aria-label={`Move ${titleText} down`}
                      className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-35"
                    >
                      <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {item.included && (
                  <div className="mt-2.5 ml-7 border-l-2 border-hairline pl-3 space-y-2">
                    {item.bullets.map((bullet, bulletIdx) => (
                      <div key={bulletIdx} className="flex items-center gap-1.5">
                        <input
                          ref={setBulletInputRef(entryKey, bulletIdx)}
                          type="text"
                          value={bullet}
                          aria-label={`${titleText} bullet ${bulletIdx + 1}`}
                          onChange={(e) => {
                            const nextVal = e.target.value
                            updateTailoring((prev) => ({
                              ...prev,
                              [stateKey]: prev[stateKey].map((entry, i) =>
                                i === idx
                                  ? {
                                      ...entry,
                                      bullets: entry.bullets.map((b, bi) =>
                                        bi === bulletIdx ? nextVal : b
                                      ),
                                    }
                                  : entry
                              ),
                            }))
                          }}
                          disabled={generating}
                          placeholder="Describe your impact with measurable outcomes..."
                          className="app-input w-full py-1.5 text-caption"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (generating) return
                            const remainingLength = item.bullets.length - 1
                            pendingBulletFocusRef.current =
                              remainingLength > 0
                                ? {
                                    type: 'bullet',
                                    entryKey,
                                    bulletIdx: Math.min(bulletIdx, remainingLength - 1),
                                  }
                                : { type: 'add', entryKey }
                            const remainingLabel =
                              remainingLength === 0
                                ? 'No bullets remaining.'
                                : `${remainingLength} ${remainingLength === 1 ? 'bullet' : 'bullets'} remaining.`
                            updateTailoring(
                              (prev) => ({
                                ...prev,
                                [stateKey]: prev[stateKey].map((entry, i) =>
                                  i === idx
                                    ? {
                                        ...entry,
                                        bullets: entry.bullets.filter((_, bi) => bi !== bulletIdx),
                                      }
                                    : entry
                                ),
                              }),
                              {
                                statusMessage: `Removed bullet ${bulletIdx + 1} from ${titleText}. ${remainingLabel}`,
                              }
                            )
                          }}
                          disabled={generating}
                          aria-label={`Remove bullet ${bulletIdx + 1} from ${titleText}`}
                          className="rounded p-1.5 text-ink-muted transition-colors hover:bg-error/10 hover:text-error-ink disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                    <button
                      ref={setAddBulletButtonRef(entryKey)}
                      type="button"
                      onClick={() => {
                        if (generating) return
                        const nextBulletIdx = item.bullets.length
                        pendingBulletFocusRef.current = {
                          type: 'bullet',
                          entryKey,
                          bulletIdx: nextBulletIdx,
                        }
                        updateTailoring(
                          (prev) => ({
                            ...prev,
                            [stateKey]: prev[stateKey].map((entry, i) =>
                              i === idx ? { ...entry, bullets: [...entry.bullets, ''] } : entry
                            ),
                          }),
                          {
                            statusMessage: `Added bullet ${nextBulletIdx + 1} to ${titleText}.`,
                          }
                        )
                      }}
                      disabled={generating}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-primary-600 hover:underline dark:text-primary-400 disabled:opacity-40"
                    >
                      <Plus className="h-3 w-3" aria-hidden="true" />
                      <span>Add bullet</span>
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )
    }

    if (sectionKey === 'education') {
      const items = tailoring.educationItems
      if (items.length === 0) {
        return (
          <p className="p-4 text-caption text-ink-muted">
            No education entries in your master profile yet.
          </p>
        )
      }

      return (
        <div className="divide-y divide-hairline">
          {items.map((item, idx) => {
            const titleText = formatEducationTitle(item.raw)
            return (
              <div
                key={item._id}
                className={`p-3.5 transition-colors ${
                  item.included ? 'bg-surface-raised' : 'bg-surface-sunken/40'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <label className="flex min-w-0 flex-1 items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={item.included}
                      onChange={(e) => {
                        const checked = e.target.checked
                        updateTailoring((prev) => ({
                          ...prev,
                          educationItems: prev.educationItems.map((entry, i) =>
                            i === idx ? { ...entry, included: checked } : entry
                          ),
                        }))
                      }}
                      disabled={generating}
                      className="h-4 w-4 shrink-0 rounded border-hairline text-primary-600 focus:ring-primary-500"
                    />
                    <span
                      className={`truncate text-caption ${
                        item.included ? 'font-semibold text-ink' : 'text-ink-muted line-through'
                      }`}
                    >
                      {titleText}
                    </span>
                  </label>
                  <div className="flex shrink-0 items-center gap-1">
                    {(() => {
                      const moveUpDisabled = generating || idx === 0
                      const moveDownDisabled = generating || idx === items.length - 1
                      return (
                        <>
                          <button
                            type="button"
                            onClick={(event) => {
                              if (moveUpDisabled) {
                                event.preventDefault()
                                return
                              }
                              moveListItem('educationItems', idx, -1, items.length, titleText)
                            }}
                            aria-disabled={moveUpDisabled ? 'true' : undefined}
                            aria-label={`Move ${titleText} up`}
                            className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-35"
                          >
                            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              if (moveDownDisabled) {
                                event.preventDefault()
                                return
                              }
                              moveListItem('educationItems', idx, 1, items.length, titleText)
                            }}
                            aria-disabled={moveDownDisabled ? 'true' : undefined}
                            aria-label={`Move ${titleText} down`}
                            className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-35"
                          >
                            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </>
                      )
                    })()}
                  </div>
                </div>
                {item.included && (
                  <div className="mt-2.5 ml-7 border-l-2 border-hairline pl-3">
                    <input
                      type="text"
                      value={item.description}
                      aria-label={`${titleText} notes`}
                      onChange={(e) => {
                        const nextVal = e.target.value
                        updateTailoring((prev) => ({
                          ...prev,
                          educationItems: prev.educationItems.map((entry, i) =>
                            i === idx ? { ...entry, description: nextVal } : entry
                          ),
                        }))
                      }}
                      disabled={generating}
                      placeholder="Optional coursework, honors, or activities..."
                      className="app-input w-full py-1.5 text-caption"
                    />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )
    }

    if (sectionKey === 'certifications') {
      const items = tailoring.certificationItems
      if (items.length === 0) {
        return (
          <p className="p-4 text-caption text-ink-muted">
            No certifications in your master profile yet.
          </p>
        )
      }

      return (
        <div className="divide-y divide-hairline">
          {items.map((item, idx) => (
            <div
              key={item._id}
              className={`flex items-center justify-between gap-2 p-3.5 transition-colors ${
                item.included ? 'bg-surface-raised' : 'bg-surface-sunken/40'
              }`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <input
                  type="checkbox"
                  checked={item.included}
                  aria-label={`Include certification ${item.text || idx + 1}`}
                  onChange={(e) => {
                    const checked = e.target.checked
                    updateTailoring((prev) => ({
                      ...prev,
                      certificationItems: prev.certificationItems.map((entry, i) =>
                        i === idx ? { ...entry, included: checked } : entry
                      ),
                    }))
                  }}
                  disabled={generating}
                  className="h-4 w-4 shrink-0 rounded border-hairline text-primary-600 focus:ring-primary-500"
                />
                <input
                  type="text"
                  value={item.text}
                  aria-label={`Certification ${idx + 1}`}
                  onChange={(e) => {
                    const nextVal = e.target.value
                    updateTailoring((prev) => ({
                      ...prev,
                      certificationItems: prev.certificationItems.map((entry, i) =>
                        i === idx ? { ...entry, text: nextVal } : entry
                      ),
                    }))
                  }}
                  disabled={generating || !item.included}
                  className="app-input w-full py-1.5 text-caption disabled:opacity-60"
                />
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {(() => {
                  const moveUpDisabled = generating || idx === 0
                  const moveDownDisabled = generating || idx === items.length - 1
                  const certLabel = String(item.text || '').trim() || `Certification ${idx + 1}`
                  return (
                    <>
                      <button
                        type="button"
                        onClick={(event) => {
                          if (moveUpDisabled) {
                            event.preventDefault()
                            return
                          }
                          moveListItem('certificationItems', idx, -1, items.length, certLabel)
                        }}
                        aria-disabled={moveUpDisabled ? 'true' : undefined}
                        aria-label={`Move certification ${idx + 1} up`}
                        className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-35"
                      >
                        <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={(event) => {
                          if (moveDownDisabled) {
                            event.preventDefault()
                            return
                          }
                          moveListItem('certificationItems', idx, 1, items.length, certLabel)
                        }}
                        aria-disabled={moveDownDisabled ? 'true' : undefined}
                        aria-label={`Move certification ${idx + 1} down`}
                        className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-35"
                      >
                        <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </>
                  )
                })()}
              </div>
            </div>
          ))}
        </div>
      )
    }

    return null
  }

  const pageCountLabel =
    previewPageCount != null
      ? `${previewPageCount} ${previewPageCount === 1 ? 'page' : 'pages'}`
      : null

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!generating) onClose?.()
      }}
      title="Build & Export ATS PDF Resume"
      size="xl"
      className="!max-w-[880px]"
      showCloseButton={!generating}
      closeOnOverlayClick={!generating}
      closeOnEscape={!generating}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={generating}
            className="app-btn-secondary disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              {...previewAction.getButtonProps({ onClick: handlePreviewAction })}
              className="app-btn-secondary inline-flex items-center gap-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {previewLoading ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{previewLoading ? 'Rendering Preview…' : 'Preview PDF'}</span>
            </button>
            <button
              type="submit"
              form="resume-builder-form"
              disabled={generating || atCap}
              aria-busy={generating}
              className="app-btn-primary inline-flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {generating ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <FileText className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{generating ? 'Generating PDF…' : 'Generate & Save PDF'}</span>
            </button>
          </div>
        </div>
      }
    >
      <LiveRegion message={liveStatusMessage} />

      <p className="mb-4 text-caption text-ink-muted">
        Tailor sections for this export without changing your master profile.
      </p>

      {atCap && (
        <div
          role="alert"
          className="mb-4 flex items-start gap-2 rounded-card border border-warning/25 bg-warning/10 p-3 text-caption text-warning-ink"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            Your library has reached the {maxResumes}-resume limit. You can still preview layouts
            here, then remove an older resume before saving a new PDF.
          </span>
        </div>
      )}

      {submitError && (
        <div
          role="alert"
          className="mb-4 flex items-start gap-2 rounded-card border border-error/25 bg-error/10 p-3 text-caption text-error-ink"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{submitError}</span>
        </div>
      )}

      <form id="resume-builder-form" onSubmit={handleSubmit}>
        <Tabs value={activeTab} onChange={handleTabChange}>
          <TabList
            label="Resume builder steps"
            className="mb-5 flex items-center gap-6 border-b border-hairline"
          >
            <Tab
              value="tailor"
              className={`-mb-px border-b-2 pb-2.5 text-caption font-semibold transition-colors ${
                activeTab === 'tailor'
                  ? 'border-primary-600 text-primary-600 dark:border-primary-400 dark:text-primary-400'
                  : 'border-transparent text-ink-muted hover:text-ink'
              }`}
            >
              1. Tailor Sections
            </Tab>
            <Tab
              value="preview"
              className={`-mb-px inline-flex items-center gap-2 border-b-2 pb-2.5 text-caption font-semibold transition-colors ${
                activeTab === 'preview'
                  ? 'border-primary-600 text-primary-600 dark:border-primary-400 dark:text-primary-400'
                  : 'border-transparent text-ink-muted hover:text-ink'
              }`}
            >
              <span>2. Preview PDF</span>
              {pageCountLabel && (
                <span className="rounded-pill bg-surface-sunken px-2 py-0.5 text-[11px] font-medium text-ink-muted">
                  {pageCountLabel}
                </span>
              )}
            </Tab>
          </TabList>

          <TabPanel value="tailor" className="space-y-5">
            {/* Template Picker */}
            <div>
              <RadioCardGroup
                label="ATS Resume Template"
                value={template}
                onChange={handleTemplateSelect}
                disabled={generating}
                className="grid grid-cols-1 gap-3 sm:grid-cols-3"
              >
                {PDF_TEMPLATES.map((item) => {
                  const selected = template === item.id
                  return (
                    <RadioCard
                      key={item.id}
                      value={item.id}
                      className={`rounded-card border p-3.5 text-left transition-colors ${
                        generating ? 'opacity-60 ' : ''
                      }${
                        selected
                          ? 'border-2 border-primary-600 bg-primary-500/[0.06] dark:border-primary-400'
                          : 'border-hairline bg-surface-raised hover:border-primary-500/40'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`text-caption font-semibold ${
                            selected ? 'text-primary-700 dark:text-primary-300' : 'text-ink'
                          }`}
                        >
                          {item.name}
                        </span>
                        {selected && (
                          <CheckCircle2
                            className="h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400"
                            aria-hidden="true"
                          />
                        )}
                      </div>
                      <p className="mt-1 text-[11px] leading-snug text-ink-muted">
                        {item.description}
                      </p>
                    </RadioCard>
                  )
                })}
              </RadioCardGroup>
            </div>

            {/* Compact Row: Resume Version Label + Primary Toggle */}
            <div className="flex flex-col gap-3 rounded-card border border-hairline bg-surface-sunken/50 p-3.5 sm:flex-row sm:items-end sm:gap-5">
              <div className="flex-1">
                <label htmlFor={labelInputId} className="app-label mb-1 block">
                  Resume Version Label
                </label>
                <input
                  id={labelInputId}
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  maxLength={120}
                  disabled={generating}
                  placeholder="e.g. Backend Engineer Intern - Tailored"
                  className="app-input w-full"
                />
              </div>
              <label className="flex shrink-0 items-center gap-2.5 pb-1.5 text-caption text-ink cursor-pointer">
                <input
                  type="checkbox"
                  checked={setAsPrimary}
                  onChange={(e) => setSetAsPrimary(e.target.checked)}
                  disabled={generating}
                  className="h-4 w-4 rounded border-hairline text-primary-600 focus:ring-primary-500"
                />
                <span>Set as Primary resume for job applications</span>
              </label>
            </div>

            {/* Collapsible Sections & Items */}
            <div>
              <div className="mb-2.5 flex items-center justify-between">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
                  Sections &amp; Items
                </h3>
                <span className="text-[11px] text-ink-muted">
                  Use arrows to reorder sections or items
                </span>
              </div>

              <div className="space-y-2.5">
                {tailoring.sectionOrder.map((sectionKey, sectionIdx) => {
                  const meta = RESUME_SECTION_META[sectionKey]
                  if (!meta) return null
                  const isExpanded = Boolean(expandedSections[sectionKey])
                  const badge = getSectionBadge(sectionKey)

                  return (
                    <div
                      key={sectionKey}
                      className="overflow-hidden rounded-card border border-hairline bg-surface-raised"
                    >
                      <Disclosure
                        open={isExpanded}
                        onOpenChange={(nextOpen) => toggleSectionExpanded(sectionKey, nextOpen)}
                      >
                        <div
                          className={`flex items-center justify-between gap-2 px-3.5 py-2.5 ${
                            isExpanded ? 'border-b border-hairline bg-surface-sunken/40' : ''
                          }`}
                        >
                          <DisclosureTrigger className="flex min-w-0 flex-1 items-center gap-2 text-left text-caption font-semibold text-ink hover:text-primary-600 dark:hover:text-primary-400">
                            {isExpanded ? (
                              <ChevronDown
                                className="h-4 w-4 shrink-0 text-ink-muted"
                                aria-hidden="true"
                              />
                            ) : (
                              <ChevronRight
                                className="h-4 w-4 shrink-0 text-ink-muted"
                                aria-hidden="true"
                              />
                            )}
                            <span>{meta.label}</span>
                          </DisclosureTrigger>

                          <div className="flex shrink-0 items-center gap-2">
                            {badge && (
                              <span className="rounded-pill bg-surface-sunken px-2.5 py-0.5 text-[11px] font-medium text-ink-muted">
                                {badge}
                              </span>
                            )}
                            <div className="flex items-center gap-0.5">
                              {(() => {
                                const moveUpDisabled = generating || sectionIdx === 0
                                const moveDownDisabled =
                                  generating || sectionIdx === tailoring.sectionOrder.length - 1
                                return (
                                  <>
                                    <button
                                      type="button"
                                      onClick={(event) => {
                                        if (moveUpDisabled) {
                                          event.preventDefault()
                                          return
                                        }
                                        moveSection(sectionIdx, -1, meta.label)
                                      }}
                                      aria-disabled={moveUpDisabled ? 'true' : undefined}
                                      aria-label={`Move ${meta.label} section up`}
                                      className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-35"
                                    >
                                      <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(event) => {
                                        if (moveDownDisabled) {
                                          event.preventDefault()
                                          return
                                        }
                                        moveSection(sectionIdx, 1, meta.label)
                                      }}
                                      aria-disabled={moveDownDisabled ? 'true' : undefined}
                                      aria-label={`Move ${meta.label} section down`}
                                      className="rounded p-1 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-35"
                                    >
                                      <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                                    </button>
                                  </>
                                )
                              })()}
                            </div>
                          </div>
                        </div>

                        {sectionKey === 'summary' && (
                          <div className="flex items-start justify-between gap-2 border-b border-hairline px-3.5 py-2 text-[11px] leading-snug text-ink-muted">
                            <p className="min-w-0 line-clamp-2">
                              <span className="font-semibold text-ink">Summary in PDF: </span>
                              {tailoring.summaryDraft.trim() ||
                                'No summary set - add one below before exporting.'}
                            </p>
                            {isStarterTemplateSummary(tailoring.summaryDraft) && (
                              <span className="shrink-0 rounded-pill border border-warning/30 bg-warning/10 px-2 py-0.5 font-semibold text-warning-ink">
                                Starter draft
                              </span>
                            )}
                          </div>
                        )}

                        <DisclosurePanel>{renderSectionBody(sectionKey)}</DisclosurePanel>
                      </Disclosure>
                    </div>
                  )
                })}
              </div>
            </div>
          </TabPanel>

          <TabPanel value="preview" className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-hairline bg-surface-sunken/50 px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-2.5 text-caption">
                <span className="font-semibold text-ink">
                  {PDF_TEMPLATES.find((t) => t.id === template)?.name || 'Classic ATS'}
                </span>
                {pageCountLabel && (
                  <span
                    data-testid="preview-page-count"
                    className={`rounded-pill px-2.5 py-0.5 text-[11px] font-semibold ${
                      previewPageCount > 1
                        ? 'bg-warning/15 text-warning-ink'
                        : 'bg-success/15 text-success-ink'
                    }`}
                  >
                    {pageCountLabel}
                  </span>
                )}
                {previewDirty && previewUrl && (
                  <span className="text-[11px] text-warning-ink">
                    Changes made since last preview
                  </span>
                )}
              </div>

              <button
                type="button"
                {...previewAction.getButtonProps({ onClick: runPreview })}
                className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${previewLoading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Refresh Preview</span>
              </button>
            </div>

            {previewError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-card border border-error/25 bg-error/10 p-3 text-caption text-error-ink"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{previewError}</span>
              </div>
            )}

            {previewLoading ? (
              <div className="flex h-[460px] flex-col items-center justify-center gap-2 rounded-card border border-hairline bg-surface-sunken text-caption text-ink-muted">
                <Loader2 className="h-6 w-6 animate-spin text-primary-600" aria-hidden="true" />
                <span>Rendering dry-run PDF preview…</span>
              </div>
            ) : previewUrl ? (
              <iframe
                src={previewUrl}
                title="Tailored Resume PDF Preview"
                className="h-[480px] w-full rounded-card border border-hairline bg-surface-sunken"
              />
            ) : (
              <div className="flex h-[360px] flex-col items-center justify-center gap-3 rounded-card border border-dashed border-hairline bg-surface-sunken/40 p-6 text-center">
                <FileText className="h-8 w-8 text-ink-subtle" aria-hidden="true" />
                <p className="text-caption text-ink-muted">
                  Render an in-memory PDF preview without using one of your {maxResumes} library
                  slots.
                </p>
                <button
                  type="button"
                  onClick={runPreview}
                  disabled={generating}
                  className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5"
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Render Preview</span>
                </button>
              </div>
            )}
          </TabPanel>
        </Tabs>
      </form>
    </Modal>
  )
}
