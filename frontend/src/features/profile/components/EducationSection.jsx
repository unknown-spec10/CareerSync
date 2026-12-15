import { useEffect, useState } from 'react'
import { BookOpen, Pencil, Plus, Trash2 } from 'lucide-react'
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
  start_date: '',
  end_date: '',
  end_present: false,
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
  const [validationError, setValidationError] = useState('')

  useEffect(() => {
    if (!editing) {
      setFormOpen(false)
      setEditingIndex(null)
      setDraft(EMPTY_EDUCATION)
      setValidationError('')
    }
  }, [editing])

  const openAddForm = () => {
    setEditingIndex(null)
    setDraft(EMPTY_EDUCATION)
    setValidationError('')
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
      start_date: toDateInputValue(item.start_date),
      end_date: endPresent ? '' : toDateInputValue(item.end_date),
      end_present: endPresent,
    })
    setValidationError('')
    setFormOpen(true)
  }

  const closeForm = () => {
    setFormOpen(false)
    setEditingIndex(null)
    setDraft(EMPTY_EDUCATION)
    setValidationError('')
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    const institution = draft.institution.trim()
    if (!institution) {
      setValidationError('Institution is required.')
      return
    }
    const startDate = draft.start_date.trim()
    const endDate = draft.end_present ? 'Present' : draft.end_date.trim()
    if (!draft.end_present && !isValidDateRange(startDate, endDate)) {
      setValidationError('End date cannot be earlier than start date.')
      return
    }
    const existing = editingIndex !== null ? education[editingIndex] || {} : {}
    const entry = {
      ...existing,
      institution,
      degree: draft.degree.trim(),
      field: draft.field.trim(),
      start_date: startDate,
      end_date: endDate,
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
          <h3 className="app-section-title">Education</h3>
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
            return (
              <div
                key={edu.id || `edu-${edu.institution}-${edu.degree}-${idx}`}
                className="rounded-card border border-hairline p-4 flex items-start justify-between gap-4"
              >
                <div className="min-w-0">
                  <h4 className="font-bold text-ink">{edu.institution}</h4>
                  {dates && <p className="text-caption text-ink-muted">{dates}</p>}
                  {degreeLine && <p className="text-caption text-ink-muted">{degreeLine}</p>}
                  {edu.cgpa && <p className="text-caption text-ink-muted">CGPA: {edu.cgpa}</p>}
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
            <div className="md:col-span-2">
              <label htmlFor="edu-institution" className="app-label block mb-1.5">
                Institution
              </label>
              <input
                id="edu-institution"
                type="text"
                value={draft.institution}
                onChange={(e) => {
                  setDraft((prev) => ({ ...prev, institution: e.target.value }))
                  if (validationError) setValidationError('')
                }}
                placeholder="e.g. Stanford University"
                className="app-input"
              />
            </div>
            <div>
              <label htmlFor="edu-degree" className="app-label block mb-1.5">
                Degree
              </label>
              <input
                id="edu-degree"
                type="text"
                value={draft.degree}
                onChange={(e) => setDraft((prev) => ({ ...prev, degree: e.target.value }))}
                placeholder="e.g. Bachelor of Science"
                className="app-input"
              />
            </div>
            <div>
              <label htmlFor="edu-field" className="app-label block mb-1.5">
                Field of Study
              </label>
              <input
                id="edu-field"
                type="text"
                value={draft.field}
                onChange={(e) => setDraft((prev) => ({ ...prev, field: e.target.value }))}
                placeholder="e.g. Computer Science"
                className="app-input"
              />
            </div>
            <DateRangeFields
              idPrefix="edu"
              startDate={draft.start_date}
              endDate={draft.end_date}
              endPresent={draft.end_present}
              presentLabel="I am currently studying here"
              onStartChange={(value) =>
                setDraft((prev) => ({ ...prev, start_date: value }))
              }
              onEndChange={(value) => setDraft((prev) => ({ ...prev, end_date: value }))}
              onEndPresentChange={(checked) =>
                setDraft((prev) => ({ ...prev, end_present: checked }))
              }
            />
          </div>
          {validationError && (
            <p role="alert" className="text-caption text-error-ink font-medium">
              {validationError}
            </p>
          )}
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
