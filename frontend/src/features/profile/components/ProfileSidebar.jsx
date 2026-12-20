import { useLocation } from 'react-router-dom'
import { Lock, BookOpen, Briefcase, Code, SlidersHorizontal, Upload, User } from 'lucide-react'
import Heading from '../../../shared/components/Heading'

/**
 * Static section index for the profile page. Purely navigational: the anchors
 * point at the ids each section renders.
 *
 * It is a plain surface card with an ink-and-primary treatment, not a coloured
 * panel: an in-page index should read as part of the page, not as a second
 * navigation product bolted inside it.
 */
const SECTIONS = [
  { id: 'personal', label: 'Personal Information', Icon: User },
  { id: 'job-preferences', label: 'Job Preferences', Icon: SlidersHorizontal },
  { id: 'education', label: 'Education', Icon: BookOpen },
  { id: 'experience', label: 'Experience', Icon: Briefcase },
  { id: 'resume', label: 'Resume', Icon: Upload },
  { id: 'skills', label: 'Skills', Icon: Code },
  { id: 'security', label: 'Security', Icon: Lock },
]

export default function ProfileSidebar() {
  const { hash } = useLocation()
  const activeId = hash ? hash.slice(1) : ''

  return (
    <aside aria-label="Profile sections" className="lg:col-span-1">
      <div className="surface-card sticky top-24 p-4">
        <Heading
          level={2}
          id="profile-sections-heading"
          className="mb-3 border-b border-hairline pb-3 text-overline uppercase tracking-[0.14em] text-ink-subtle"
        >
          Sections
        </Heading>
        <nav aria-labelledby="profile-sections-heading" className="flex flex-col gap-1">
          {SECTIONS.map(({ id, label, Icon }) => {
            const isActive = activeId === id
            return (
              <a
                key={id}
                href={`#${id}`}
                aria-current={isActive ? 'location' : undefined}
                className={`flex items-center gap-2.5 rounded-card px-3 py-2 text-caption transition-colors ${
                  isActive
                    ? 'bg-primary-500/10 font-semibold text-primary-700 dark:text-primary-300'
                    : 'font-medium text-ink-muted hover:bg-surface-sunken hover:text-ink'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                <span>{label}</span>
              </a>
            )
          })}
        </nav>
      </div>
    </aside>
  )
}
