const normalizeString = (value) => (value == null ? '' : String(value))

const normalizeSkillList = (skills) =>
  Array.isArray(skills) ? skills.map((item) => normalizeString(item)) : []

const normalizeRecordList = (records) =>
  Array.isArray(records) ? records.map((item) => (item && typeof item === 'object' ? { ...item } : {})) : []

const areSkillListsEqual = (left, right) => {
  const a = normalizeSkillList(left)
  const b = normalizeSkillList(right)
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

const areRecordsEqual = (left, right) => {
  const a = left && typeof left === 'object' ? left : {}
  const b = right && typeof right === 'object' ? right : {}
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    if (normalizeString(a[key]) !== normalizeString(b[key])) {
      return false
    }
  }
  return true
}

const areRecordListsEqual = (left, right) => {
  const a = Array.isArray(left) ? left : []
  const b = Array.isArray(right) ? right : []
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!areRecordsEqual(a[i], b[i])) return false
  }
  return true
}

/**
 * Capture an immutable snapshot of all editable profile sections when edit mode
 * begins so dirty-state detection and Cancel restoration share one baseline.
 */
export function buildProfileEditSnapshot(profile, { skills, education, experience, summary }) {
  return {
    personal: {
      full_name: normalizeString(profile?.full_name),
      phone: normalizeString(profile?.phone),
      location: normalizeString(profile?.location),
    },
    skills: normalizeSkillList(skills),
    education: normalizeRecordList(education),
    experience: normalizeRecordList(experience),
    summary: normalizeString(summary),
  }
}

/**
 * Compare active draft values against the edit-entry snapshot and return the
 * deterministic list of modified section names.
 */
export function getModifiedProfileSections(snapshot, current) {
  if (!snapshot || !current) return []

  const modified = []
  const snapPersonal = snapshot.personal || {}
  const currPersonal = current.personal || {}

  if (
    normalizeString(snapPersonal.full_name) !== normalizeString(currPersonal.full_name) ||
    normalizeString(snapPersonal.phone) !== normalizeString(currPersonal.phone) ||
    normalizeString(snapPersonal.location) !== normalizeString(currPersonal.location)
  ) {
    modified.push('Personal Information')
  }

  if (!areRecordListsEqual(snapshot.education, current.education)) {
    modified.push('Education')
  }

  if (!areRecordListsEqual(snapshot.experience, current.experience)) {
    modified.push('Experience')
  }

  if (normalizeString(snapshot.summary) !== normalizeString(current.summary)) {
    modified.push('Summary')
  }

  if (!areSkillListsEqual(snapshot.skills, current.skills)) {
    modified.push('Skills')
  }

  return modified
}

/**
 * Return which of the four starter-template target sections currently contain
 * non-empty content so the overwrite confirmation can name them specifically.
 */
export function getPopulatedTemplateSections({ skills, education, experience, summary }) {
  const populated = []
  if (Array.isArray(skills) && skills.some((skill) => normalizeString(skill).trim().length > 0)) {
    populated.push('Skills')
  }
  if (Array.isArray(education) && education.length > 0) {
    populated.push('Education')
  }
  if (Array.isArray(experience) && experience.length > 0) {
    populated.push('Experience')
  }
  if (normalizeString(summary).trim().length > 0) {
    populated.push('Summary')
  }
  return populated
}

/**
 * Join a list of section names into natural English with an Oxford comma.
 */
export function formatSectionList(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return ''
  if (sections.length === 1) return sections[0]
  if (sections.length === 2) return `${sections[0]} and ${sections[1]}`
  return `${sections.slice(0, -1).join(', ')}, and ${sections[sections.length - 1]}`
}
