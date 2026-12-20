import api from '../../../shared/api/api'

export const PENDING_APPLY_KEY = 'pending_apply_check'

function safeExternalApplyUrl(url) {
  const trimmed = String(url || '').trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

/**
 * Popup-safe external apply: open the tab synchronously inside the click
 * handler, persist the return prompt, then fire click tracking in parallel.
 */
export function startExternalApply(job, { onTracked, onTrackedError } = {}) {
  const url = safeExternalApplyUrl(job?.apply_url)
  if (!url) return { started: false, url: null, error: 'This listing does not have a valid application URL.' }

  try {
    window.open(url, '_blank', 'noopener,noreferrer')
  } catch {
    return { started: false, url, error: 'Could not open the company site.' }
  }

  const pending = {
    jobId: job.id,
    title: job.title,
    companyName: job.company || 'this company',
    clickedAt: new Date().toISOString(),
  }
  try {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify(pending))
  } catch {
    // sessionStorage can be unavailable in private modes; tracking still runs.
  }

  api
    .post(`/api/jobs/${job.id}/click`)
    .then((res) => onTracked?.(res?.data?.application))
    .catch((err) => {
      // The redirect already happened; the return prompt still lets the student
      // record their own outcome even if click tracking failed transiently.
      onTrackedError?.(err)
    })

  return { started: true, url, error: null }
}
