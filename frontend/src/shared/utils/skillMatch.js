// Shared job/skill matching helpers (single source of truth for
// JobsPage.jsx and JobDetailsPage.jsx — previously copy-pasted in both).

export const normalizeMatchScore = (rawScore) => {
  const numericScore = Number(rawScore)
  if (!Number.isFinite(numericScore)) return null
  if (numericScore <= 1) return numericScore * 100
  if (numericScore > 100) return numericScore / 100
  return numericScore
}

export const formatBreakdownLabel = (key) =>
  String(key)
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())

const MAX_SKILL_REGEX_CACHE_SIZE = 500
const skillRegexCache = new Map()

const getSkillRegex = (skill) => {
  const cached = skillRegexCache.get(skill)
  if (cached) return cached
  const escaped = skill.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
  const regex = new RegExp(`\\b${escaped}\\b`, 'i')
  if (skillRegexCache.size >= MAX_SKILL_REGEX_CACHE_SIZE) {
    const oldestKey = skillRegexCache.keys().next().value
    skillRegexCache.delete(oldestKey)
  }
  skillRegexCache.set(skill, regex)
  return regex
}

export const checkSkillMatch = (candidateSkills, requiredSkillName) => {
  if (!candidateSkills || !requiredSkillName) return false
  const reqName = requiredSkillName.toLowerCase().trim()
  let regexReq = null
  return candidateSkills.some(cand => {
    const candName = String(cand).toLowerCase().trim()
    if (candName === reqName) return true
    if (reqName.length >= 3 || candName.length >= 3) {
      try {
        if (regexReq === null) {
          regexReq = getSkillRegex(reqName)
        }
        const regexCand = getSkillRegex(candName)
        return regexReq.test(candName) || regexCand.test(reqName)
      } catch (e) {
        return candName.includes(reqName) || reqName.includes(candName)
      }
    }
    return false
  })
}
