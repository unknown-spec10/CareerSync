export const LEGACY_BOOKKEEPING_KEYS = new Set(['is_deleted', 'deleted_at', 'session_id'])

const MAX_TITLE_LENGTH = 160

function truncateLabel(text, maxLen = 48) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxLen) return cleaned
  const slice = cleaned.slice(0, maxLen)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace > 0 ? slice.slice(0, lastSpace).trim() : slice.trim()
  return cut.replace(/[,;:-]+$/, '')
}

function titleCaseIfLower(text) {
  return text === text.toLowerCase()
    ? text.replace(/\b\w/g, (ch) => ch.toUpperCase())
    : text
}

export function getLearningPathTitle(path, { fallback = null, useSkillGaps = true } = {}) {
  const explicit = typeof path?.title === 'string' ? path.title.trim() : ''
  if (explicit) return explicit

  const candidates = []
  if (Array.isArray(path?.priority_skills)) {
    for (const raw of path.priority_skills) {
      if (typeof raw !== 'string') continue
      const label = truncateLabel(raw)
      if (label && !candidates.includes(label)) candidates.push(label)
      if (candidates.length >= 2) break
    }
  }

  if (candidates.length === 0 && useSkillGaps && path?.skill_gaps && typeof path.skill_gaps === 'object') {
    for (const rawKey of Object.keys(path.skill_gaps)) {
      if (LEGACY_BOOKKEEPING_KEYS.has(rawKey)) continue
      const cleaned = rawKey.replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
      if (!cleaned) continue
      const label = truncateLabel(titleCaseIfLower(cleaned))
      if (label && !candidates.includes(label)) candidates.push(label)
      if (candidates.length >= 2) break
    }
  }

  if (candidates.length > 0) {
    const base = candidates.slice(0, 2).join(' & ')
    const suffix = ' Learning Path'
    return base.length + suffix.length <= MAX_TITLE_LENGTH
      ? `${base}${suffix}`
      : base.slice(0, MAX_TITLE_LENGTH).trim()
  }

  if (fallback !== null) return fallback
  return path?.id != null ? `Learning Path #${path.id}` : 'Personalized Learning Path'
}

export function getPathStatusMeta(status) {
  if (status === 'completed') {
    return {
      label: 'Completed',
      badgeClass: 'bg-success/10 border-success/25 text-success-ink',
      dotClass: 'bg-success',
    }
  }
  if (status === 'in_progress') {
    return {
      label: 'In Progress',
      badgeClass: 'bg-primary-500/10 border-primary-500/25 text-primary-700 dark:text-primary-300',
      dotClass: 'bg-primary-600 dark:bg-primary-400',
    }
  }
  return {
    label: 'Active',
    badgeClass: 'bg-surface-sunken border-hairline-strong text-ink-muted',
    dotClass: 'bg-ink-subtle',
  }
}

export function isRoadmapStage(entry) {
  return Boolean(
    entry && (entry.week || entry.skill_focus || entry.action || entry.why_recommended)
  )
}

export function buildLearningPathItems(learningPath) {
  const roadmapSource =
    Array.isArray(learningPath?.roadmap_stages) && learningPath.roadmap_stages.length > 0
      ? learningPath.roadmap_stages
      : (Array.isArray(learningPath?.topics_outline) ? learningPath.topics_outline : [])

  const hasGeneratedStages = roadmapSource.some(isRoadmapStage)

  let milestoneIdx = 0
  let topicIdx = 0
  const roadmapItems = roadmapSource.flatMap((entry, index) => {
    if (!entry) return []

    if (isRoadmapStage(entry)) {
      const key = `milestone:${milestoneIdx}`
      milestoneIdx += 1
      return [{
        key,
        type: 'milestone',
        week: entry.week || `Week ${index + 1}`,
        title: entry.title || entry.skill_focus || entry.action || `Week ${index + 1}`,
        description: entry.action || '',
        whyRecommended: entry.why_recommended || '',
        whatItAchieves: entry.what_it_achieves || '',
      }]
    }

    const topicItems = []
    if (entry.topic) {
      topicItems.push({
        key: `topic:${topicIdx}`,
        type: 'topic',
        title: entry.topic,
        description: entry.why_it_matters || 'Core area to strengthen',
      })
      topicIdx += 1
    }

    ;(entry.subtopics || []).forEach((subtopic) => {
      if (!subtopic?.title) return
      topicItems.push({
        key: `topic:${topicIdx}`,
        type: 'topic',
        title: subtopic.title,
        description: subtopic.details || entry.topic || 'Subtopic to review',
      })
      topicIdx += 1
    })

    return topicItems
  })

  const allItems = [
    ...roadmapItems,
    ...(learningPath?.recommended_courses || []).map((course, idx) => ({
      ...course,
      key: `course:${idx}`,
      type: 'course',
      title: course.title,
      description: course.focus_skills?.join(', ') || '',
    })),
    ...(learningPath?.recommended_projects || []).map((project, idx) => ({
      ...project,
      key: `project:${idx}`,
      type: 'project',
      title: project.title,
      description: project.description || '',
    })),
    ...(learningPath?.practice_problems || []).map((problem, idx) => ({
      ...problem,
      key: `practice:${idx}`,
      type: 'practice',
      title: problem.title,
      description: problem.practice_focus
        ? `${problem.platform} - ${problem.difficulty}. ${problem.practice_focus}`
        : `${problem.platform} - ${problem.difficulty}`,
    })),
  ]

  const skillGapEntries = Object.entries(learningPath?.skill_gaps || {}).filter(
    ([skill]) => !LEGACY_BOOKKEEPING_KEYS.has(skill)
  )

  const fallbackItems = skillGapEntries.slice(0, 6).map(([skill, level], idx) => ({
    key: `topic:${idx}`,
    type: 'topic',
    title: skill,
    description: `${level} priority area`,
  }))

  const displayItems = allItems.length > 0 ? allItems : fallbackItems

  return { displayItems, skillGapEntries, hasGeneratedStages }
}

export const STUDY_DAY_OPTIONS = [
  { id: 'mon', label: 'Mon' },
  { id: 'tue', label: 'Tue' },
  { id: 'wed', label: 'Wed' },
  { id: 'thu', label: 'Thu' },
  { id: 'fri', label: 'Fri' },
  { id: 'sat', label: 'Sat' },
  { id: 'sun', label: 'Sun' },
]

const SHORT_MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
]

export function formatIsoDate(isoDate, { includeYear = false } = {}) {
  if (typeof isoDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return ''
  const [yearStr, monthStr, dayStr] = isoDate.split('-')
  const monthIdx = Number(monthStr) - 1
  const day = Number(dayStr)
  if (monthIdx < 0 || monthIdx > 11 || !day) return ''
  const month = SHORT_MONTHS[monthIdx]
  return includeYear ? `${month} ${day}, ${yearStr}` : `${month} ${day}`
}

export function getPacingStatusMeta(pacingStatus) {
  if (pacingStatus === 'on_track') {
    return {
      label: 'On Track',
      badgeClass: 'bg-success/15 border-success/30 text-success-ink',
    }
  }
  if (pacingStatus === 'ahead') {
    return {
      label: 'Ahead',
      badgeClass: 'bg-primary-500/10 border-primary-500/25 text-primary-700 dark:text-primary-300',
    }
  }
  if (pacingStatus === 'behind') {
    return {
      label: 'Behind',
      badgeClass: 'bg-warning/15 border-warning/30 text-warning-ink',
    }
  }
  return null
}

export function formatInterviewMode(mode) {
  if (mode === 'coding') return 'Coding'
  if (mode === 'discussion') return 'Discussion'
  if (mode === 'behavioral') return 'Behavioral'
  return mode ? String(mode) : ''
}

export function formatDurationMinutes(durationSec) {
  const secs = Number(durationSec)
  if (!Number.isFinite(secs) || secs <= 0) return ''
  return `${Math.round(secs / 60)}m`
}

export function normalizeSkillKey(skill) {
  return String(skill || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

export function buildMatchedInterviewMap(matchedInterviews) {
  const map = new Map()
  if (!Array.isArray(matchedInterviews)) return map
  for (const entry of matchedInterviews) {
    if (!entry?.skill || !entry?.problem_slug) continue
    const rawKey = String(entry.skill).trim().toLowerCase()
    const normKey = normalizeSkillKey(entry.skill)
    if (rawKey && !map.has(rawKey)) map.set(rawKey, entry)
    if (normKey && !map.has(normKey)) map.set(normKey, entry)
  }
  return map
}
