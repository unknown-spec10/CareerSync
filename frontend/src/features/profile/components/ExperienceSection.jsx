import { useEffect, useRef, useState } from 'react'
import { Briefcase, Pencil, Plus, Trash2 } from 'lucide-react'
import FormField from '../../../shared/components/FormField'
import Heading from '../../../shared/components/Heading'
import { focusFirstInvalidField } from '../../../shared/utils/formA11y'
import DateRangeFields from './DateRangeFields'
import {
  formatDateForDisplay,
  isPresentDate,
  isValidDateRange,
  toDateInputValue,
} from '../utils/dates'

const EMPTY_EXPERIENCE = {
  title: '',
  company: '',
  start_date: '',
  end_date: '',
  end_present: false,
  description: '',
}

/**
 * Experience records with inline add, edit, and delete controls when the
 * profile page is in edit mode.
 */
export default function ExperienceSection({
  experience = [],
  editing = false,
  onAdd,
  onUpdate,
  onDelete,
}) {
  const [formOpen, setFormOpen] = useState(false)
  const [editingIndex, setEditingIndex] = useState(null)
  const [draft, setDraft] = useState(EMPTY_EXPERIENCE)
  const [fieldErrors, setFieldErrors] = useState({})

  const titleRef = useRef(null)
  const companyRef = useRef(null)
  const endDateRef = useRef(null)

  useEffect(() => {
    if (!editing) {
      setFormOpen(false)
      setEditingIndex(null)
      setDraft(EMPTY_EXPERIENCE)
      setFieldErrors({})
    }
  }, [editing])

  const openAddForm = () => {
    setEditingIndex(null)
    setDraft(EMPTY_EXPERIENCE)
    setFieldErrors({})
    setFormOpen(true)
  }

  const openEditForm = (idx) => {
    const item = experience[idx] || {}
    setEditingIndex(idx)
    const endPresent = isPresentDate(item.end_date)
    setDraft({
      title: item.title || '',
      company: item.company || '',
      start_date: toDateInputValue(item.start_date),
      end_date: endPresent ? '' : toDateInputValue(item.end_date),
      end_present: endPresent,
      description: item.description || '',
    })
    setFieldErrors({})
    setFormOpen(true)
  }

  const closeForm = () => {
    setFormOpen(false)
    setEditingIndex(null)
    setDraft(EMPTY_EXPERIENCE)
    setFieldErrors({})
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    const title = draft.title.trim()
    const company = draft.company.trim()
    const startDate = draft.start_date.trim()
    const endDate = draft.end_present ? 'Present' : draft.end_date.trim()
    const nextErrors = {}
    if (!title) {
      nextErrors.title = 'Job title is required.'
    }
    if (!company) {
      nextErrors.company = 'Company is required.'
    }
    if (!draft.end_present && !isValidDateRange(startDate, endDate)) {
      nextErrors.end_date = 'End date cannot be earlier than start date.'
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      focusFirstInvalidField(
        {
          title: titleRef,
          company: companyRef,
          end_date: endDateRef,
        },
        nextErrors
      )
      return
    }
    setFieldErrors({})
    const existing = editingIndex !== null ? experience[editingIndex] || {} : {}
    const entry = {
      ...existing,
      title,
      company,
      start_date: startDate,
      end_date: endDate,
      description: draft.description.trim(),
    }
    if (editingIndex !== null) {
      onUpdate?.(editingIndex, entry)
    } else {
      onAdd?.(entry)
    }
    closeForm()
  }

  return (
    <section id="experience" className="surface-card p-8">
      <div className="flex items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center">
            <Briefcase className="w-5 h-5 text-primary-600 dark:text-primary-400" />
          </div>
          <Heading level={2} variant="section">Experience</Heading>
        </div>
        {editing && (
          <button
            type="button"
            onClick={openAddForm}
            className="app-btn-primary app-btn-sm inline-flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            Add Experience
          </button>
        )}
      </div>

      {experience && experience.length > 0 ? (
        <div className="space-y-4">
          {experience.map((exp, idx) => {
            const dates = [exp.start_date, exp.end_date]
              .map(formatDateForDisplay)
              .filter(Boolean)
              .join(' - ')
            return (
              <div
                key={exp.id || `exp-${exp.company}-${exp.title}-${idx}`}
                className="rounded-card border border-hairline p-4 flex items-start justify-between gap-4"
              >
                <div className="min-w-0">
                  <Heading level={3} variant="subsection">{exp.title}</Heading>
                  <p className="text-caption text-ink">{exp.company}</p>
                  {dates && <p className="text-caption text-ink-muted">{dates}</p>}
                  {exp.description && (
                    <p className="text-caption text-ink-muted mt-2">{exp.description}</p>
                  )}
                </div>
                {editing && (
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      aria-label={`Edit ${exp.title || 'experience'}`}
                      onClick={() => openEditForm(idx)}
                      className="p-1.5 rounded-card text-ink-muted hover:text-primary-600 hover:bg-surface-sunken transition-colors"
                    >
                      <Pencil className="w-4 h-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${exp.title || 'experience'}`}
                      onClick={() => {
                        if (editingIndex === idx) closeForm()
                        onDelete?.(idx)
                      }}
                      className="p-1.5 rounded-card text-ink-muted hover:text-error-ink hover:bg-error/10 transition-colors"
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        !formOpen && (
          <p className="text-body text-ink-muted text-center py-8">No experience records yet</p>
        )
      )}

      {editing && formOpen && (
        <form
          onSubmit={handleSubmit}
          noValidate
          className="mt-4 rounded-card border border-hairline bg-surface-raised p-5 space-y-4"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <FormField
              ref={titleRef}
              id="exp-title"
              label="Job Title"
              labelClassName="app-label block mb-1.5"
              type="text"
              value={draft.title}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, title: e.target.value }))
                if (fieldErrors.title) {
                  setFieldErrors((prev) => ({ ...prev, title: '' }))
                }
              }}
              error={fieldErrors.title}
              placeholder="e.g. Software Engineering Intern"
              className="app-input"
            />
            <FormField
              ref={companyRef}
              id="exp-company"
              label="Company"
              labelClassName="app-label block mb-1.5"
              type="text"
              value={draft.company}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, company: e.target.value }))
                if (fieldErrors.company) {
                  setFieldErrors((prev) => ({ ...prev, company: '' }))
                }
              }}
              error={fieldErrors.company}
              placeholder="e.g. FinStack Labs"
              className="app-input"
            />
            <DateRangeFields
              idPrefix="exp"
              startDate={draft.start_date}
              endDate={draft.end_date}
              endPresent={draft.end_present}
              presentLabel="I currently work here"
              endRef={endDateRef}
              endError={fieldErrors.end_date}
              onStartChange={(value) => {
                setDraft((prev) => ({ ...prev, start_date: value }))
                if (fieldErrors.end_date) {
                  setFieldErrors((prev) => ({ ...prev, end_date: '' }))
                }
              }}
              onEndChange={(value) => {
                setDraft((prev) => ({ ...prev, end_date: value }))
                if (fieldErrors.end_date) {
                  setFieldErrors((prev) => ({ ...prev, end_date: '' }))
                }
              }}
              onEndPresentChange={(checked) => {
                setDraft((prev) => ({ ...prev, end_present: checked }))
                if (fieldErrors.end_date) {
                  setFieldErrors((prev) => ({ ...prev, end_date: '' }))
                }
              }}
            />
            <FormField
              id="exp-description"
              label="Description"
              labelClassName="app-label block mb-1.5"
              wrapperClassName="md:col-span-2"
              as="textarea"
              rows={3}
              value={draft.description}
              onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
              placeholder="Highlight your impact, tools, and measurable outcomes"
              className="app-input"
            />
          </div>
          <div className="flex items-center justify-end gap-3">
            <button type="button" onClick={closeForm} className="app-btn-secondary app-btn-sm">
              Cancel
            </button>
            <button type="submit" className="app-btn-primary app-btn-sm">
              {editingIndex !== null ? 'Update' : 'Add'}
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
