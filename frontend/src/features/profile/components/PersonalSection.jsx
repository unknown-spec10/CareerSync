import { User } from 'lucide-react'
import Heading from '../../../shared/components/Heading'

const fieldClass = 'app-input'

/**
 * Personal information fields. The form state lives in `useProfileOverview`;
 * this component only reports which field changed. Email is the account
 * identity and is never editable here.
 */
export default function PersonalSection({ profile, editing, onChange }) {
  return (
    <section id="personal" className="surface-card p-8">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center">
          <User className="w-5 h-5 text-primary-600 dark:text-primary-400" />
        </div>
        <Heading level={2} variant="section">Personal Information</Heading>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div>
          <label htmlFor="personal-full-name" className="app-label block mb-2">Full Name</label>
          <input
            id="personal-full-name"
            type="text"
            value={profile.full_name}
            onChange={(e) => onChange('full_name', e.target.value)}
            disabled={!editing}
            className={fieldClass}
          />
        </div>
        <div>
          <div className="flex items-center justify-between gap-2 mb-2">
            <label htmlFor="personal-email" className="app-label">Email Address</label>
            <a
              href="#change-email"
              className="text-caption font-semibold text-primary-600 hover:underline dark:text-primary-400"
            >
              Manage in Security
            </a>
          </div>
          <input
            id="personal-email"
            type="email"
            value={profile.email}
            disabled
            className={`${fieldClass} bg-surface-sunken text-ink-muted`}
          />
        </div>
        <div>
          <label htmlFor="personal-phone" className="app-label block mb-2">Phone Number</label>
          <input
            id="personal-phone"
            type="tel"
            value={profile.phone}
            onChange={(e) => onChange('phone', e.target.value)}
            placeholder="+91XXXXXXXXXX"
            disabled={!editing}
            className={fieldClass}
          />
        </div>
        <div>
          <label htmlFor="personal-location" className="app-label block mb-2">Location</label>
          <input
            id="personal-location"
            type="text"
            value={profile.location}
            onChange={(e) => onChange('location', e.target.value)}
            disabled={!editing}
            className={fieldClass}
          />
        </div>
      </div>
    </section>
  )
}
