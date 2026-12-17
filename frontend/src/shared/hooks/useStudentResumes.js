import { useCallback, useEffect, useState } from 'react'
import api from '../api/api'

/**
 * Fetch the authenticated student's resume library and normalize the payload.
 */
export async function fetchStudentResumes() {
  const response = await api.get('/api/student/resumes')
  const data = response?.data ?? {}
  const resumes = Array.isArray(data.resumes) ? data.resumes : []
  const maxResumes =
    typeof data.max_resumes === 'number' && data.max_resumes > 0
      ? data.max_resumes
      : null
  return { resumes, maxResumes }
}

/**
 * Load active student resumes for the apply-review resume picker and default
 * selection to the primary resume (falling back to the first item).
 */
export function useStudentResumes({ enabled = true } = {}) {
  const [resumes, setResumes] = useState([])
  const [selectedUploadId, setSelectedUploadId] = useState('')

  const selectDefault = useCallback((list) => {
    const primary = list.find((r) => r.is_primary) || list[0]
    setSelectedUploadId(primary ? String(primary.id) : '')
  }, [])

  useEffect(() => {
    if (!enabled) {
      setResumes([])
      setSelectedUploadId('')
      return
    }
    let cancelled = false
    fetchStudentResumes()
      .then(({ resumes: list }) => {
        if (cancelled) return
        setResumes(list)
        selectDefault(list)
      })
      .catch(() => {
        // silent-ok: resume picker is optional enrichment; apply defaults to primary resume
        if (!cancelled) {
          setResumes([])
          setSelectedUploadId('')
        }
      })
    return () => {
      cancelled = true
    }
  }, [enabled, selectDefault])

  const refresh = useCallback(async () => {
    if (!enabled) return
    try {
      const { resumes: list } = await fetchStudentResumes()
      setResumes(list)
      selectDefault(list)
    } catch {
      // silent-ok: resume picker is optional enrichment; apply defaults to primary resume
    }
  }, [enabled, selectDefault])

  const addResume = useCallback((created) => {
    if (!created) return
    setResumes((prev) => [
      created,
      ...prev
        .filter((r) => r.id !== created.id)
        .map((r) => ({ ...r, is_primary: false })),
    ])
    setSelectedUploadId(String(created.id))
  }, [])

  return { resumes, selectedUploadId, setSelectedUploadId, refresh, addResume }
}
