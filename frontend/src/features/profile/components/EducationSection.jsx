import { useEffect, useRef, useState } from 'react'
import { BookOpen, Pencil, Plus, Trash2 } from 'lucide-react'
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

const EMPTY_EDUCATION = {
  institution: '',
  degree: '',
  field: '',
  cgpa: '',
  start_date: '',
  end_date: '',
  end_present: false,
}

const formatCgpaValue = (item) => {
  if (item?.cgpa !== undefined && item?.cgpa !== null && String(item.cgpa).trim() !== '') {
    return String(item.cgpa).trim()
  }
  if (item?.grade !== undefined && item?.grade !== null && String(item.grade).trim() !== '') {
    return String(item.grade).trim()
  }
  return ''
}

/**
 * Education records with inline add, edit, and delete controls when the
 * profile page is in edit mode.
 */
export default function EducationSection({
  education = [],
  editing = false,
  onAdd,
  onUpdate,
  onDelete,
}) {
  const [formOpen, setFormOpen] = useState(false)
  const [editingIndex, setEditingIndex] = useState(null)
  const [draft, setDraft] = useState(EMPTY_EDUCATION)
  const [fieldErrors, setFieldErrors] = useState({})

  const institutionRef = useRef(null)
  const endDateRef = useRef(null)

  useEffect(() => {
    if (!editing) {
      setFormOpen(false)
      setEditingIndex(null)
      setDraft(EMPTY_EDUCATION)
      setFieldErrors({})
    }
  }, [editing])

  const openAddForm = () => {
    setEditingIndex(null)
    setDraft(EMPTY_EDUCATION)
    setFieldErrors({})
    setFormOpen(true)
  }

  const openEditForm = (idx) => {
    const item = education[idx] || {}
    setEditingIndex(idx)
    const endPresent = isPresentDate(item.end_date)
    setDraft({
      institution: item.institution || '',
      degree: item.degree || '',
      field: item.field || '',
      cgpa: formatCgpaValue(item),
      start_date: toDateInputValue(item.start_date),
      end_date: endPresent ? '' : toDateInputValue(item.end_date),
      end_present: endPresent,
    })
    setFieldErrors({})
    setFormOpen(true)
  }

  const closeForm = () => {
    setFormOpen(false)
    setEditingIndex(null)
    setDraft(EMPTY_EDUCATION)
    setFieldErrors({})
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    const institution = draft.institution.trim()
    const startDate = draft.start_date.trim()
    const endDate = draft.end_present ? 'Present' : draft.end_date.trim()
    const nextErrors = {}
    if (!institution) {
      nextErrors.institution = 'Institution is required.'
    }
    if (!draft.end_present && !isValidDateRange(startDate, endDate)) {
      nextErrors.end_date = 'End date cannot be earlier than start date.'
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      focusFirstInvalidField(
        {
          institution: institutionRef,
          end_date: endDateRef,
        },
        nextErrors
      )
      return
    }
    setFieldErrors({})
    const existing = editingIndex !== null ? education[editingIndex] || {} : {}
    const trimmedCgpa = draft.cgpa.trim()
    const entry = {
      ...existing,
      institution,
      degree: draft.degree.trim(),
      field: draft.field.trim(),
      cgpa: trimmedCgpa || null,
      start_date: startDate,
      end_date: endDate,
    }
    if (!trimmedCgpa && 'grade' in entry) {
      entry.grade = null
    }
    if (editingIndex !== null) {
      onUpdate?.(editingIndex, entry)
    } else {
      onAdd?.(entry)
    }
    closeForm()
  }

  return (
    <section id="education" className="surface-card p-8">
      <div className="flex items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center">
            <BookOpen className="w-5 h-5 text-primary-600 dark:text-primary-400" />
          </div>
          <Heading level={2} variant="section">Education</Heading>
        </div>
        {editing && (
          <button
            type="button"
            onClick={openAddForm}
            className="app-btn-primary app-btn-sm inline-flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            Add Education
          </button>
        )}
      </div>

      {education && education.length > 0 ? (
        <div className="space-y-4">
          {education.map((edu, idx) => {
            const dates = [edu.start_date, edu.end_date]
              .map(formatDateForDisplay)
              .filter(Boolean)
              .join(' - ')
            const degreeLine = [edu.degree, edu.field].filter(Boolean).join(' - ')
            const cgpaDisplay = formatCgpaValue(edu)
            return (
              <div
                key={edu.id || `edu-${edu.institution}-${edu.degree}-${idx}`}
                className="rounded-card border border-hairline p-4 flex items-start justify-between gap-4"
              >
                <div className="min-w-0">
                  <Heading level={3} variant="subsection">{edu.institution}</Heading>
                  {dates && <p className="text-caption text-ink-muted">{dates}</p>}
                  {degreeLine && <p className="text-caption text-ink-muted">{degreeLine}</p>}
                  {cgpaDisplay && <p className="text-caption text-ink-muted">CGPA: {cgpaDisplay}</p>}
                </div>
                {editing && (
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      aria-label={`Edit ${edu.institution || 'education'}`}
                      onClick={() => openEditForm(idx)}
                      className="p-1.5 rounded-card text-ink-muted hover:text-primary-600 hover:bg-surface-sunken transition-colors"
                    >
                      <Pencil className="w-4 h-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${edu.institution || 'education'}`}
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
          <p className="text-body text-ink-muted text-center py-8">No education records yet</p>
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
              ref={institutionRef}
              id="edu-institution"
              label="Institution"
              labelClassName="app-label block mb-1.5"
              type="text"
              value={draft.institution}
              onChange={(e) => {
                setDraft((prev) => ({ ...prev, institution: e.target.value }))
                if (fieldErrors.institution) {
                  setFieldErrors((prev) => ({ ...prev, institution: '' }))
                }
              }}
              error={fieldErrors.institution}
              placeholder="e.g. Stanford University"
              className="app-input"
            />
            <FormField
              id="edu-degree"
              label="Degree"
              labelClassName="app-label block mb-1.5"
              type="text"
              value={draft.degree}
              onChange={(e) => setDraft((prev) => ({ ...prev, degree: e.target.value }))}
              placeholder="e.g. Bachelor of Science"
              className="app-input"
            />
            <FormField
              id="edu-field"
              label="Field of Study"
              labelClassName="app-label block mb-1.5"
              type="text"
              value={draft.field}
              onChange={(e) => setDraft((prev) => ({ ...prev, field: e.target.value }))}
              placeholder="e.g. Computer Science"
              className="app-input"
            />
            <FormField
              id="edu-cgpa"
              label="CGPA"
              labelClassName="app-label block mb-1.5"
              type="text"
              value={draft.cgpa}
              onChange={(e) => setDraft((prev) => ({ ...prev, cgpa: e.target.value }))}
              placeholder="e.g. 8.9 / 10 or 3.8 / 4.0"
              className="app-input"
            />
            <DateRangeFields
              idPrefix="edu"
              startDate={draft.start_date}
              endDate={draft.end_date}
              endPresent={draft.end_present}
              presentLabel="I am currently studying here"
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
