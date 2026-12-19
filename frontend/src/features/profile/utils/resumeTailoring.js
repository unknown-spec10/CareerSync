import { PDF_TEMPLATES } from './resumeTemplates'

const BULLET_PREFIX_RE = /^\s*[-•*·▪◦►»]+\s*/

export function getTemplateDefaultOrder(templateId) {
  const found = PDF_TEMPLATES.find((t) => t.id === templateId)
  return found
    ? [...found.defaultSectionOrder]
    : ['summary', 'education', 'experience', 'projects', 'skills', 'certifications']
}

export function extractBullets(entry) {
  if (!entry || typeof entry !== 'object') return []
  const bullets = []
  const rawResp = entry.responsibilities
  if (Array.isArray(rawResp)) {
    for (const item of rawResp) {
      const cleaned = String(item ?? '').replace(BULLET_PREFIX_RE, '').trim()
      if (cleaned) bullets.push(cleaned)
    }
  } else if (typeof rawResp === 'string' && rawResp.trim()) {
    for (const line of rawResp.split(/\r?\n/)) {
      const cleaned = line.replace(BULLET_PREFIX_RE, '').trim()
      if (cleaned) bullets.push(cleaned)
    }
  }

  if (bullets.length === 0 && typeof entry.description === 'string' && entry.description.trim()) {
    for (const line of entry.description.split(/\r?\n/)) {
      const cleaned = line.replace(BULLET_PREFIX_RE, '').trim()
      if (cleaned) bullets.push(cleaned)
    }
  }
  return bullets
}

export function formatCertificationText(item) {
  if (item && typeof item === 'object') {
    const title = String(item.name || item.title || '').trim()
    const issuer = String(item.issuer || item.organization || '').trim()
    const year = String(item.date || item.year || '').trim()
    return [title, issuer, year].filter(Boolean).join(' — ')
  }
  return String(item ?? '').trim()
}

export function parseSkillsDraft(skillsDraft) {
  return String(skillsDraft || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export function moveArrayItem(list, index, delta) {
  const target = index + delta
  if (target < 0 || target >= list.length) return list
  const next = [...list]
  const [moved] = next.splice(index, 1)
  next.splice(target, 0, moved)
  return next
}

export function createInitialTailoringState({
  profileSummary = '',
  profileSkills = [],
  profileExperience = [],
  profileProjects = [],
  profileEducation = [],
  profileCertifications = [],
  template = 'classic',
}) {
  const normalizedSkills = Array.isArray(profileSkills)
    ? profileSkills
        .map((skill) => (typeof skill === 'string' ? skill : skill?.name))
        .filter(Boolean)
    : []

  return {
    sectionOrder: getTemplateDefaultOrder(template),
    sectionOrderCustomized: false,
    summaryEnabled: true,
    summaryDraft: profileSummary || '',
    skillsEnabled: true,
    skillsDraft: normalizedSkills.join(', '),
    experienceItems: (Array.isArray(profileExperience) ? profileExperience : []).map((raw, idx) => ({
      _id: `exp-${idx}`,
      included: true,
      raw,
      bullets: extractBullets(raw),
    })),
    projectItems: (Array.isArray(profileProjects) ? profileProjects : []).map((raw, idx) => ({
      _id: `proj-${idx}`,
      included: true,
      raw,
      bullets: extractBullets(raw),
    })),
    educationItems: (Array.isArray(profileEducation) ? profileEducation : []).map((raw, idx) => ({
      _id: `edu-${idx}`,
      included: true,
      raw,
      description: String(raw?.description || ''),
    })),
    certificationItems: (Array.isArray(profileCertifications) ? profileCertifications : [])
      .map((raw, idx) => ({
        _id: `cert-${idx}`,
        included: true,
        raw,
        text: formatCertificationText(raw),
      }))
      .filter((item) => item.text),
  }
}

function sameStringArray(a, b) {
  return a.length === b.length && a.every((val, i) => val === b[i])
}

function listChanged(currentItems, initialItems, compareItem) {
  if (currentItems.length !== initialItems.length) return true
  for (let i = 0; i < currentItems.length; i += 1) {
    const cur = currentItems[i]
    const init = initialItems[i]
    if (cur._id !== init._id || cur.included !== init.included) return true
    if (!compareItem(cur, init)) return true
  }
  return false
}

export function buildResumePayload({ template, label, setAsPrimary, state, initialState }) {
  const payload = {
    template,
    label: label.trim() || undefined,
    set_as_primary: setAsPrimary,
  }

  if (!state || !initialState) return payload

  const overrides = {}

  if (!state.summaryEnabled) {
    overrides.summary = ''
  } else if (state.summaryDraft.trim() !== initialState.summaryDraft.trim()) {
    overrides.summary = state.summaryDraft.trim()
  }

  const currentSkills = parseSkillsDraft(state.skillsDraft)
  const initialSkills = parseSkillsDraft(initialState.skillsDraft)
  if (!state.skillsEnabled) {
    overrides.skills = []
  } else if (!sameStringArray(currentSkills, initialSkills)) {
    overrides.skills = currentSkills
  }

  if (
    listChanged(state.experienceItems, initialState.experienceItems, (a, b) =>
      sameStringArray(
        a.bullets.map((s) => s.trim()).filter(Boolean),
        b.bullets.map((s) => s.trim()).filter(Boolean)
      )
    )
  ) {
    overrides.experience = state.experienceItems
      .filter((item) => item.included)
      .map((item) => {
        const cleanedBullets = item.bullets.map((b) => b.trim()).filter(Boolean)
        const next = { ...(item.raw || {}) }
        delete next.description
        next.responsibilities = cleanedBullets
        return next
      })
  }

  if (
    listChanged(state.projectItems, initialState.projectItems, (a, b) =>
      sameStringArray(
        a.bullets.map((s) => s.trim()).filter(Boolean),
        b.bullets.map((s) => s.trim()).filter(Boolean)
      )
    )
  ) {
    overrides.projects = state.projectItems
      .filter((item) => item.included)
      .map((item) => {
        const cleanedBullets = item.bullets.map((b) => b.trim()).filter(Boolean)
        const next = { ...(item.raw || {}) }
        next.responsibilities = cleanedBullets
        next.description = cleanedBullets.join('\n')
        return next
      })
  }

  if (
    listChanged(
      state.educationItems,
      initialState.educationItems,
      (a, b) => a.description.trim() === b.description.trim()
    )
  ) {
    overrides.education = state.educationItems
      .filter((item) => item.included)
      .map((item) => {
        const next = { ...(item.raw || {}) }
        const trimmedDesc = item.description.trim()
        if (trimmedDesc) {
          next.description = trimmedDesc
        } else {
          delete next.description
        }
        return next
      })
  }

  if (
    listChanged(
      state.certificationItems,
      initialState.certificationItems,
      (a, b) => a.text.trim() === b.text.trim()
    )
  ) {
    overrides.certifications = state.certificationItems
      .filter((item) => item.included)
      .map((item) => item.text.trim())
      .filter(Boolean)
  }

  const templateDefaultOrder = getTemplateDefaultOrder(template)
  if (!sameStringArray(state.sectionOrder, templateDefaultOrder)) {
    overrides.section_order = state.sectionOrder
  }

  if (Object.keys(overrides).length > 0) {
    payload.overrides = overrides
  }

  return payload
}
