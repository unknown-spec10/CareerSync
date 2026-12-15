import { useEffect, useState } from 'react'
import { Briefcase, Pencil, Plus, Trash2 } from 'lucide-react'

const EMPTY_EXPERIENCE = {
  title: '',
  company: '',
  start_date: '',
  end_date: '',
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
  const [validationError, setValidationError] = useState('')

  useEffect(() => {
    if (!editing) {
      setFormOpen(false)
      setEditingIndex(null)
      setDraft(EMPTY_EXPERIENCE)
      setValidationError('')
    }
  }, [editing])

  const openAddForm = () => {
    setEditingIndex(null)
    setDraft(EMPTY_EXPERIENCE)
    setValidationError('')
    setFormOpen(true)
  }

  const openEditForm = (idx) => {
    const item = experience[idx] || {}
    setEditingIndex(idx)
    setDraft({
      title: item.title || '',
      company: item.company || '',
      start_date: item.start_date || '',
      end_date: item.end_date || '',
      description: item.description || '',
    })
    setValidationError('')
    setFormOpen(true)
  }

  const closeForm = () => {
    setFormOpen(false)
    setEditingIndex(null)
    setDraft(EMPTY_EXPERIENCE)
    setValidationError('')
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    const title = draft.title.trim()
    const company = draft.company.trim()
    if (!title || !company) {
      setValidationError('Role title and company are required.')
      return
    }
    const existing = editingIndex !== null ? experience[editingIndex] || {} : {}
    const entry = {
      ...existing,
      title,
      company,
      start_date: draft.start_date.trim(),
      end_date: draft.end_date.trim(),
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
          <h3 className="app-section-title">Experience</h3>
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
            const dates = [exp.start_date, exp.end_date].filter(Boolean).join(' - ')
            return (
              <div
                key={exp.id || `exp-${exp.company}-${exp.title}-${idx}`}
                className="rounded-card border border-hairline p-4 flex items-start justify-between gap-4"
              >
                <div className="min-w-0">
                  <h4 className="font-bold text-ink">{exp.title}</h4>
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
          className="mt-4 rounded-card border border-hairline bg-surface-raised p-5 space-y-4"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="exp-title" className="app-label block mb-1.5">
                Job Title
              </label>
              <input
                id="exp-title"
                type="text"
                value={draft.title}
                onChange={(e) => {
                  setDraft((prev) => ({ ...prev, title: e.target.value }))
                  if (validationError) setValidationError('')
                }}
                placeholder="e.g. Software Engineering Intern"
                className="app-input"
              />
            </div>
            <div>
              <label htmlFor="exp-company" className="app-label block mb-1.5">
                Company
              </label>
              <input
                id="exp-company"
                type="text"
                value={draft.company}
                onChange={(e) => {
                  setDraft((prev) => ({ ...prev, company: e.target.value }))
                  if (validationError) setValidationError('')
                }}
                placeholder="e.g. FinStack Labs"
                className="app-input"
              />
            </div>
            <div>
              <label htmlFor="exp-start-date" className="app-label block mb-1.5">
                Start Date
              </label>
              <input
                id="exp-start-date"
                type="text"
                value={draft.start_date}
                onChange={(e) => setDraft((prev) => ({ ...prev, start_date: e.target.value }))}
                placeholder="e.g. May 2025"
                className="app-input"
              />
            </div>
            <div>
              <label htmlFor="exp-end-date" className="app-label block mb-1.5">
                End Date
              </label>
              <input
                id="exp-end-date"
                type="text"
                value={draft.end_date}
                onChange={(e) => setDraft((prev) => ({ ...prev, end_date: e.target.value }))}
                placeholder="e.g. Aug 2025 or Present"
                className="app-input"
              />
            </div>
            <div className="md:col-span-2">
              <label htmlFor="exp-description" className="app-label block mb-1.5">
                Description
              </label>
              <textarea
                id="exp-description"
                rows={3}
                value={draft.description}
                onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                placeholder="Highlight your impact, tools, and measurable outcomes"
                className="app-input"
              />
            </div>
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
