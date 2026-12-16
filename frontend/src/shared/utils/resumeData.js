/**
 * True when the parsed resume actually carries something to show. A file can be
 * uploaded while nothing has been extracted from it yet, and the page must say
 * exactly that instead of claiming there is no resume.
 */
export const hasParsedResumeData = (data) => {
  if (!data) return false
  const hasSummary = typeof data.summary === 'string' && data.summary.trim().length > 0
  const hasEducation = Array.isArray(data.education) && data.education.length > 0
  const hasExperience = Array.isArray(data.experience) && data.experience.length > 0
  const hasSkills = Array.isArray(data.skills) && data.skills.length > 0
  return hasSummary || hasEducation || hasExperience || hasSkills
}
