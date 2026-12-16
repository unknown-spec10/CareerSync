const PERSONAL_INFO_WEIGHT = 25
const EDUCATION_WEIGHT = 25
const SKILLS_WEIGHT = 30
const EXPERIENCE_WEIGHT = 20

const MAX_SKILLS_FOR_FULL_SCORE = 10
const MAX_EXPERIENCE_FOR_FULL_SCORE = 2

const isFilled = (value) => {
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return value.trim().length > 0
  return Boolean(value)
}

const normalizeList = (value) => (Array.isArray(value) ? value : [])

export const extractEducationCgpa = (education) => {
  if (!Array.isArray(education)) return null
  for (const entry of education) {
    if (!entry || typeof entry !== 'object') continue
    const value = isFilled(entry.cgpa) ? entry.cgpa : entry.grade
    if (isFilled(value)) {
      return typeof value === 'string' ? value.trim() : value
    }
  }
  return null
}

const getPersonalInfo = (profileData) => {
  const data = profileData || {}
  const personalInfo =
    data.personal_info && typeof data.personal_info === 'object'
      ? data.personal_info
      : {}

  return {
    name:
      personalInfo.name ||
      data.full_name ||
      data.name ||
      data.display_name ||
      '',
    email: personalInfo.email || data.email || '',
    phone: personalInfo.phone || data.phone || '',
    location:
      personalInfo.location || data.location || data.location_city || '',
  }
}

const scoreFromPresence = (items, weight) => {
  const filledCount = items.filter(isFilled).length
  if (filledCount === 0) return 0
  return Math.min((filledCount / items.length) * weight, weight)
}

const scoreFromCount = (count, weight, maxCount) => {
  if (!count) return 0
  return Math.min((count / maxCount) * weight, weight)
}

const PERSONAL_FIELD_LABELS = [
  ['name', 'Add full name'],
  ['email', 'Add email address'],
  ['phone', 'Add phone number'],
  ['location', 'Add location'],
]

export const getProfileCompletionBreakdown = (profileData) => {
  const data = profileData || {}
  const personalInfo = getPersonalInfo(data)
  const skills = normalizeList(data.skills)
  const education = normalizeList(data.education)
  const experience = normalizeList(data.experience)

  const personalScore = scoreFromPresence(
    [
      personalInfo.name,
      personalInfo.email,
      personalInfo.phone,
      personalInfo.location,
    ],
    PERSONAL_INFO_WEIGHT,
  )

  const resolvedCgpa = isFilled(data.cgpa)
    ? data.cgpa
    : extractEducationCgpa(education)
  const hasEducation = education.length > 0
  const hasCgpa = isFilled(resolvedCgpa)
  const educationScore = scoreFromPresence(
    [hasEducation, hasCgpa],
    EDUCATION_WEIGHT,
  )

  const skillsScore = scoreFromCount(
    Math.min(skills.length, MAX_SKILLS_FOR_FULL_SCORE),
    SKILLS_WEIGHT,
    MAX_SKILLS_FOR_FULL_SCORE,
  )
  const experienceScore = scoreFromCount(
    Math.min(experience.length, MAX_EXPERIENCE_FOR_FULL_SCORE),
    EXPERIENCE_WEIGHT,
    MAX_EXPERIENCE_FOR_FULL_SCORE,
  )

  const total = personalScore + educationScore + skillsScore + experienceScore
  const percentage = Math.max(0, Math.min(100, Math.round(total)))

  const missingItems = []

  const missingPersonal = PERSONAL_FIELD_LABELS.filter(
    ([key]) => !isFilled(personalInfo[key]),
  )
  if (missingPersonal.length === 1) {
    missingItems.push({
      id: `personal-${missingPersonal[0][0]}`,
      label: missingPersonal[0][1],
      section: 'Personal Information',
      anchor: '#personal',
    })
  } else if (missingPersonal.length > 1) {
    missingItems.push({
      id: 'personal-details',
      label: 'Complete personal details',
      section: 'Personal Information',
      anchor: '#personal',
    })
  }

  if (!hasEducation) {
    missingItems.push({
      id: 'education',
      label: 'Add education',
      section: 'Education',
      anchor: '#education',
    })
  }

  if (!hasCgpa) {
    missingItems.push({
      id: 'cgpa',
      label: 'Add CGPA',
      section: 'Education',
      anchor: '#education',
    })
  }

  const remainingSkills = Math.max(0, MAX_SKILLS_FOR_FULL_SCORE - skills.length)
  if (remainingSkills > 0) {
    missingItems.push({
      id: 'skills',
      label:
        skills.length === 0
          ? 'Add skills'
          : `Add ${remainingSkills} more ${remainingSkills === 1 ? 'skill' : 'skills'}`,
      section: 'Skills',
      anchor: '#skills',
    })
  }

  const remainingExperience = Math.max(
    0,
    MAX_EXPERIENCE_FOR_FULL_SCORE - experience.length,
  )
  if (remainingExperience > 0) {
    missingItems.push({
      id: 'experience',
      label:
        experience.length === 0
          ? 'Add experience'
          : `Add ${remainingExperience} more experience`,
      section: 'Experience',
      anchor: '#experience',
    })
  }

  return { percentage, missingItems }
}

export const calculateProfileCompletion = (profileData) =>
  getProfileCompletionBreakdown(profileData).percentage
