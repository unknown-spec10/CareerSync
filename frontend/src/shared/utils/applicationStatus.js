export const APPLICATION_STATUS_LABELS = {
  saved: 'Saved',
  in_progress: 'In Progress',
  clicked: 'In Progress',
  applied: 'Applied',
  under_review: 'Under Review',
  shortlisted: 'Shortlisted',
  interviewing: 'Interviewing',
  offered: 'Offer received',
  accepted: 'Accepted',
  declined: 'Offer declined',
  rejected: 'Not selected',
  withdrawn: 'Withdrawn',
}

const PRE_APPLICATION = new Set(['saved', 'in_progress', 'clicked'])

export function isInProgressStatus(status) {
  return PRE_APPLICATION.has(String(status || '').toLowerCase())
}

export function isSubmittedApplicationStatus(status) {
  const key = String(status || '').toLowerCase()
  return Boolean(key) && !PRE_APPLICATION.has(key)
}
