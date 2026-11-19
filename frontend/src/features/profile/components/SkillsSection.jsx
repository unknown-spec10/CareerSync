import { Code } from 'lucide-react'

/**
 * Skills, read from the parsed resume. Manual edits are not stored anywhere, so
 * there are no editing affordances — the copy says where the values come from.
 */
export default function SkillsSection({ skills }) {
  return (
    <section id="skills" className="surface-card p-8">
      <div className="flex items-center gap-3 mb-2">
        <div className="w-8 h-8 bg-purple-100 dark:bg-purple-500/15 rounded-pill flex items-center justify-center">
          <Code className="w-5 h-5 text-purple-600 dark:text-purple-400" />
        </div>
        <h3 className="app-section-title">Skills & Tech Stack</h3>
      </div>
      <p className="text-caption text-ink-muted mb-6">
        Skills are extracted from your parsed resume. Upload a new resume to update them.
      </p>

      <div className="mb-6">
        <div className="flex flex-wrap gap-3">
          {skills.length > 0 ? (
            skills.map((skill) => (
              <div
                key={skill}
                className="flex items-center gap-2 px-4 py-2 bg-primary-50 text-primary-700 rounded-pill font-medium border border-primary-200 dark:bg-primary-500/10 dark:text-primary-300 dark:border-primary-500/30"
              >
                {skill}
              </div>
            ))
          ) : (
            <p className="text-ink-muted">No skills yet — upload a resume to extract them</p>
          )}
        </div>
      </div>
    </section>
  )
}
