const PRE_APPLICATION = new Set(['saved', 'in_progress', 'clicked'])

export function isInProgressStatus(status) {
  return PRE_APPLICATION.has(String(status || '').toLowerCase())
}

export function isSubmittedApplicationStatus(status) {
  const key = String(status || '').toLowerCase()
  return Boolean(key) && !PRE_APPLICATION.has(key)
}
