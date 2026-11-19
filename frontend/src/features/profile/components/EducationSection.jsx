import { BookOpen, Plus } from 'lucide-react'

/**
 * Education records, read straight from the parsed resume. Editing is not
 * implemented, so the Add control stays visibly disabled while the page is in
 * edit mode (it used to be a silent no-op).
 */
export default function EducationSection({ education, editing }) {
  return (
    <section id="education" className="surface-card p-8">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 bg-green-100 dark:bg-green-500/15 rounded-pill flex items-center justify-center">
            <BookOpen className="w-5 h-5 text-green-600 dark:text-green-400" />
          </div>
          <h3 className="app-section-title">Education</h3>
        </div>
        {editing && (
          <button type="button" disabled aria-disabled="true" title="Education editing is coming soon" className="app-btn-primary app-btn-sm flex items-center gap-2 opacity-60 cursor-not-allowed">
            <Plus className="w-4 h-4" />
            Add Education
          </button>
        )}
      </div>

      {education && education.length > 0 ? (
        <div className="space-y-4">
          {education.map((edu, idx) => (
            <div key={edu.id || `edu-${edu.institution}-${edu.degree}-${idx}`} className="rounded-card border border-hairline bg-surface-sunken p-4">
              <h4 className="font-bold text-ink">{edu.institution}</h4>
              <p className="text-caption text-ink-muted">{[edu.start_date, edu.end_date].filter(Boolean).join(' - ')}</p>
              <p className="text-caption text-ink-muted">{[edu.degree, edu.field].filter(Boolean).join(' - ')}</p>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-body text-ink-muted text-center py-8">No education records yet</p>
      )}
    </section>
  )
}
