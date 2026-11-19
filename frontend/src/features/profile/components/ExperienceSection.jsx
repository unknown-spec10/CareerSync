import { Briefcase, Plus } from 'lucide-react'

/**
 * Experience records, read straight from the parsed resume. Editing is not
 * implemented, so the Add control stays visibly disabled while the page is in
 * edit mode (it used to be a silent no-op).
 */
export default function ExperienceSection({ experience, editing }) {
  return (
    <section id="experience" className="surface-card p-8">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 bg-blue-100 dark:bg-blue-500/15 rounded-pill flex items-center justify-center">
            <Briefcase className="w-5 h-5 text-blue-600 dark:text-blue-400" />
          </div>
          <h3 className="app-section-title">Experience</h3>
        </div>
        {editing && (
          <button type="button" disabled aria-disabled="true" title="Experience editing is coming soon" className="app-btn-primary app-btn-sm flex items-center gap-2 opacity-60 cursor-not-allowed">
            <Plus className="w-4 h-4" />
            Add Experience
          </button>
        )}
      </div>

      {experience && experience.length > 0 ? (
        <div className="space-y-4">
          {experience.map((exp, idx) => (
            <div key={exp.id || `exp-${exp.company}-${exp.title}-${idx}`} className="rounded-card border border-hairline bg-surface-sunken p-4">
              <h4 className="font-bold text-ink">{exp.title}</h4>
              <p className="text-caption text-ink">{exp.company}</p>
              <p className="text-caption text-ink-muted">{[exp.start_date, exp.end_date].filter(Boolean).join(' - ')}</p>
              <p className="text-caption text-ink-muted mt-2">{exp.description}</p>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-body text-ink-muted text-center py-8">No experience records yet</p>
      )}
    </section>
  )
}
