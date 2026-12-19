import { useEffect, useId, useState } from 'react'
import { AlertTriangle, Check, FileText, Loader2, SlidersHorizontal, Sparkles } from 'lucide-react'
import Disclosure, { DisclosurePanel, DisclosureTrigger } from '../../../shared/components/Disclosure'
import Modal from '../../../shared/components/Modal'
import RadioCardGroup, { RadioCard } from '../../../shared/components/RadioCardGroup'
import { PDF_TEMPLATES, isStarterTemplateSummary } from '../utils/resumeTemplates'

const EMPTY_SKILLS = []

export default function ResumeBuilderModal({
  isOpen,
  onClose,
  profileSummary = '',
  profileSkills = EMPTY_SKILLS,
  defaultLabel = '',
  generating = false,
  atCap = false,
  maxResumes = 10,
  onGenerate,
}) {
  const labelInputId = useId()
  const summaryInputId = useId()
  const skillsInputId = useId()

  const [template, setTemplate] = useState('classic')
  const [label, setLabel] = useState('')
  const [setAsPrimary, setSetAsPrimary] = useState(true)
  const [showTailor, setShowTailor] = useState(false)
  const [summaryDraft, setSummaryDraft] = useState('')
  const [skillsDraft, setSkillsDraft] = useState('')
  const [submitError, setSubmitError] = useState('')

  useEffect(() => {
    if (!isOpen) return
    const nextSummary = profileSummary || ''
    const shouldAutoExpand = !nextSummary.trim() || isStarterTemplateSummary(nextSummary)
    setTemplate('classic')
    setLabel(defaultLabel || 'Classic ATS Resume')
    setSetAsPrimary(true)
    setShowTailor(shouldAutoExpand)
    setSummaryDraft(nextSummary)
    setSkillsDraft(Array.isArray(profileSkills) ? profileSkills.join(', ') : '')
    setSubmitError('')
  }, [isOpen, defaultLabel, profileSummary, profileSkills])

  const trimmedSummaryDraft = summaryDraft.trim()
  const isStarterDraft = isStarterTemplateSummary(summaryDraft)

  const handleTemplateSelect = (nextTemplateId) => {
    setTemplate(nextTemplateId)
    const found = PDF_TEMPLATES.find((t) => t.id === nextTemplateId)
    if (found && (!label || PDF_TEMPLATES.some((t) => `${t.name} Resume` === label))) {
      setLabel(`${found.name} Resume`)
    }
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (generating || atCap) return
    setSubmitError('')

    const payload = {
      template,
      label: label.trim() || undefined,
      set_as_primary: setAsPrimary,
    }

    if (showTailor) {
      const overrides = {}
      const trimmedSummary = summaryDraft.trim()
      if (trimmedSummary) {
        overrides.summary = trimmedSummary
      }
      const parsedSkills = skillsDraft
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      if (parsedSkills.length > 0) {
        overrides.skills = parsedSkills
      }
      if (Object.keys(overrides).length > 0) {
        payload.overrides = overrides
      }
    }

    const result = await onGenerate?.(payload)
    if (result?.ok) {
      onClose?.()
    } else if (result?.error) {
      setSubmitError(result.error)
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!generating) onClose?.()
      }}
      title="Build & Export ATS PDF Resume"
      size="md"
      className="!max-w-[600px]"
      showCloseButton={!generating}
      closeOnOverlayClick={!generating}
      closeOnEscape={!generating}
      footer={
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={generating}
            className="app-btn-secondary disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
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
      }
    >
      <form id="resume-builder-form" onSubmit={handleSubmit} className="space-y-5">
        <p className="text-caption text-ink-muted">
          Render your structured CareerSync profile into a selectable-text, single-column ATS PDF
          and save it directly to your resume library.
        </p>

        {atCap && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-card border border-warning/25 bg-warning/10 p-3 text-caption text-warning-ink"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              Your library has reached the {maxResumes}-resume limit. Remove an older resume before
              generating a new PDF.
            </span>
          </div>
        )}

        {submitError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-card border border-error/25 bg-error/10 p-3 text-caption text-error-ink"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{submitError}</span>
          </div>
        )}

        {/* Template Picker */}
        <div>
          <span className="app-label mb-2 block" aria-hidden="true">Choose ATS Template</span>
          <RadioCardGroup
            label="ATS Resume Template"
            value={template}
            onChange={handleTemplateSelect}
            disabled={generating}
            className="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
          >
            {PDF_TEMPLATES.map((item) => {
              const selected = template === item.id
              return (
                <RadioCard
                  key={item.id}
                  value={item.id}
                  className={`text-left rounded-card border p-3 transition-colors ${
                    generating ? 'opacity-60 ' : ''
                  }${
                    selected
                      ? 'border-primary-500 bg-primary-500/[0.06]'
                      : 'border-hairline bg-surface-raised hover:border-primary-500/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-caption font-semibold text-ink">{item.name}</span>
                    {selected && (
                      <Check className="h-4 w-4 text-primary-600 dark:text-primary-400 shrink-0" aria-hidden="true" />
                    )}
                  </div>
                  <p className="mt-1 text-[11px] leading-snug text-ink-muted">{item.description}</p>
                </RadioCard>
              )
            })}
          </RadioCardGroup>
        </div>

        {/* Version Label */}
        <div>
          <label htmlFor={labelInputId} className="app-label mb-1.5 block">
            Resume Version Label
          </label>
          <input
            id={labelInputId}
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            maxLength={120}
            disabled={generating}
            placeholder="e.g. Backend Engineer Intern — Tailored"
            className="app-input w-full"
          />
        </div>

        {/* Primary Toggle */}
        <label className="flex items-center gap-2.5 text-caption text-ink cursor-pointer">
          <input
            type="checkbox"
            checked={setAsPrimary}
            onChange={(e) => setSetAsPrimary(e.target.checked)}
            disabled={generating}
            className="h-4 w-4 rounded border-hairline text-primary-600 focus:ring-primary-500"
          />
          <span>Set as Primary resume for job applications</span>
        </label>

        {/* Optional per-version tailoring overrides */}
        <div className="rounded-card border border-hairline bg-surface-sunken/60 p-3.5">
          <Disclosure open={showTailor} onOpenChange={setShowTailor}>
            <DisclosureTrigger className="flex w-full items-center justify-between text-caption font-semibold text-ink">
              <span className="inline-flex items-center gap-1.5">
                <SlidersHorizontal className="h-3.5 w-3.5 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                Tailor this PDF version (optional)
              </span>
              <span className="text-[11px] font-medium text-primary-600 dark:text-primary-400">
                {showTailor ? 'Hide overrides' : 'Customize summary & skills'}
              </span>
            </DisclosureTrigger>

            <div className="mt-2.5 flex items-start justify-between gap-2 text-[11px] leading-snug text-ink-muted">
              <p className="min-w-0 line-clamp-2">
                <span className="font-semibold text-ink">Summary in PDF: </span>
                {trimmedSummaryDraft || 'No summary set — add one below before exporting.'}
              </p>
              {isStarterDraft && (
                <span className="shrink-0 rounded-pill border border-warning/30 bg-warning/10 px-2 py-0.5 font-semibold text-warning-ink">
                  Starter draft
                </span>
              )}
            </div>

            <DisclosurePanel className="mt-3 space-y-3 border-t border-hairline pt-3">
              <p className="flex items-center gap-1.5 text-[11px] text-ink-muted">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary-500" aria-hidden="true" />
                Overrides apply only to this generated PDF and keep your master profile untouched.
              </p>
              <div>
                <label htmlFor={summaryInputId} className="app-label mb-1 block">
                  Tailored Summary
                </label>
                <textarea
                  id={summaryInputId}
                  rows={3}
                  value={summaryDraft}
                  onChange={(e) => setSummaryDraft(e.target.value)}
                  disabled={generating}
                  placeholder="Highlight keywords and achievements for your target role..."
                  className="app-textarea w-full text-caption"
                />
              </div>
              <div>
                <label htmlFor={skillsInputId} className="app-label mb-1 block">
                  Highlighted Skills (comma-separated)
                </label>
                <input
                  id={skillsInputId}
                  type="text"
                  value={skillsDraft}
                  onChange={(e) => setSkillsDraft(e.target.value)}
                  disabled={generating}
                  placeholder="Python, FastAPI, React, PostgreSQL, Docker"
                  className="app-input w-full text-caption"
                />
              </div>
            </DisclosurePanel>
          </Disclosure>
        </div>
      </form>
    </Modal>
  )
}
