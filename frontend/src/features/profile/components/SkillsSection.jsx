import { useState } from 'react'
import { Code, X } from 'lucide-react'
import Heading from '../../../shared/components/Heading'

/**
 * Skills & Tech Stack with inline chip addition and removal in edit mode.
 */
export default function SkillsSection({
  skills = [],
  editing = false,
  onAddSkill,
  onRemoveSkill,
}) {
  const [skillInput, setSkillInput] = useState('')

  const handleAdd = () => {
    const trimmed = skillInput.trim()
    if (!trimmed) return
    onAddSkill?.(trimmed)
    setSkillInput('')
  }

  return (
    <section id="skills" className="surface-card p-8">
      <div className="flex items-center gap-3 mb-2">
        <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center">
          <Code className="w-5 h-5 text-primary-600 dark:text-primary-400" />
        </div>
        <Heading level={2} variant="section">Skills & Tech Stack</Heading>
      </div>
      <p className="text-caption text-ink-muted mb-5">
        {editing
          ? 'Add or remove skills to improve your job matches.'
          : 'Skills extracted from your resume or added manually to improve your job matches.'}
      </p>

      {editing && (
        <div className="flex items-center gap-3 mb-5">
          <input
            type="text"
            aria-label="Add a skill"
            value={skillInput}
            onChange={(e) => setSkillInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                handleAdd()
              }
            }}
            placeholder="Add a skill (e.g. TypeScript, AWS)"
            className="app-input flex-1"
          />
          <button
            type="button"
            onClick={handleAdd}
            className="app-btn-primary app-btn-sm shrink-0"
          >
            Add
          </button>
        </div>
      )}

      <div className="flex flex-wrap gap-2.5">
        {skills.length > 0 ? (
          skills.map((skill) => (
            <span
              key={skill}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-primary-50 text-primary-700 rounded-pill text-caption font-medium border border-primary-200 dark:bg-primary-500/10 dark:text-primary-300 dark:border-primary-500/30"
            >
              <span>{skill}</span>
              {editing && (
                <button
                  type="button"
                  aria-label={`Remove ${skill}`}
                  onClick={() => onRemoveSkill?.(skill)}
                  className="hover:text-primary-900 dark:hover:text-primary-100 focus:outline-none"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </span>
          ))
        ) : (
          <p className="text-ink-muted">
            {editing
              ? 'No skills yet — add your first skill above.'
              : 'No skills yet — edit your profile or upload a resume to add them.'}
          </p>
        )}
      </div>
    </section>
  )
}
