import { useCallback, useEffect, useState } from 'react'
import api from '../api/api'
import { CACHE_KEYS, invalidate, useCachedQuery } from './useCachedQuery'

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

  const { data, error, refetch } = useCachedQuery(
    CACHE_KEYS.studentResumes,
    fetchStudentResumes,
    { enabled }
  )

  const defaultSelectionFor = useCallback((list) => {
    const primary = list.find((r) => r.is_primary) || list[0]
    return primary ? String(primary.id) : ''
  }, [])

  useEffect(() => {
    // Closing the apply modal disables the hook; keep the in-memory list and
    // the user's chosen upload id so reopening does not reset the selection.
    if (!enabled) return
    if (error) {
      // silent-ok: resume picker is optional enrichment; apply defaults to the
      // primary resume and preserve any existing selection on transient failure.
      return
    }
    if (data) {
      const list = Array.isArray(data.resumes) ? data.resumes : []
      setResumes(list)
      setSelectedUploadId((prev) => {
        if (prev && list.some((r) => String(r.id) === prev)) return prev
        return defaultSelectionFor(list)
      })
    }
  }, [enabled, data, error, defaultSelectionFor])

  const refresh = useCallback(async () => {
    if (!enabled) return
    invalidate(CACHE_KEYS.studentResumes)
    await refetch()
  }, [enabled, refetch])

  const addResume = useCallback((created) => {
    if (!created) return
    setResumes((prev) => [
      created,
      ...prev
        .filter((r) => r.id !== created.id)
        .map((r) => ({ ...r, is_primary: false })),
    ])
    setSelectedUploadId(String(created.id))
    invalidate(CACHE_KEYS.studentResumes)
  }, [])

  return { resumes, selectedUploadId, setSelectedUploadId, refresh, addResume }
}
