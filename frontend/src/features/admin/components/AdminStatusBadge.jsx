import StatusBadge from '../../../shared/components/StatusBadge'

// The admin status vocabulary and its labels are a domain concern: other
// features pass their own label into StatusBadge rather than importing this.
const STATUS = {
  active: { tone: 'success', label: 'Active' },
  inactive: { tone: 'danger', label: 'Inactive' },
  verified: { tone: 'success', label: 'Verified' },
  unverified: { tone: 'warning', label: 'Unverified' },
  pending: { tone: 'warning', label: 'Pending' },
  approved: { tone: 'success', label: 'Approved' },
  rejected: { tone: 'danger', label: 'Rejected' },
  expired: { tone: 'neutral', label: 'Expired' },
  bonus: { tone: 'success', label: 'Bonus' },
  spend: { tone: 'danger', label: 'Spend' },
  refill: { tone: 'info', label: 'Refill' },
  refund: { tone: 'info', label: 'Refund' },
}

export default function AdminStatusBadge({ status, label }) {
  const key = String(status || '').toLowerCase()
  const entry = STATUS[key]
  return (
    <StatusBadge
      size="md"
      tone={entry?.tone || 'neutral'}
      label={label || entry?.label || status || '—'}
    />
  )
}
