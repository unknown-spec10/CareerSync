import { useCallback, useEffect, useState } from 'react'
import api from '../../../shared/api/api'
import { fetchStudentResumes } from '../../../shared/hooks/useStudentResumes'
import { getApiError } from '../../../shared/utils/apiError'

const DEFAULT_MAX_RESUMES = 10

const sortResumes = (list) =>
  [...list].sort((a, b) => {
    if (Boolean(a.is_primary) !== Boolean(b.is_primary)) {
      return a.is_primary ? -1 : 1
    }
    const aTime = a.created_at ? Date.parse(a.created_at) : 0
    const bTime = b.created_at ? Date.parse(b.created_at) : 0
    if (aTime !== bTime) return bTime - aTime
    return (b.id ?? 0) - (a.id ?? 0)
  })

/**
 * useResumeLibrary — reads and mutates the student's multi-resume library
 * (`GET /api/student/resumes`, `PATCH /api/student/resumes/:id`,
 * `DELETE /api/student/resumes/:id`).
 */
export function useResumeLibrary({ enabled = true, onPrimaryChanged = null } = {}) {
  const [resumes, setResumes] = useState([])
  const [maxResumes, setMaxResumes] = useState(DEFAULT_MAX_RESUMES)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [mutatingId, setMutatingId] = useState(null)
  const [generating, setGenerating] = useState(false)

  const refresh = useCallback(
    async ({ silent = false } = {}) => {
      if (!enabled) return []
      if (!silent) setLoading(true)
      try {
        const { resumes: fetchedResumes, maxResumes: fetchedMaxResumes } =
          await fetchStudentResumes()
        const items = sortResumes(fetchedResumes)
        setResumes(items)
        if (fetchedMaxResumes !== null) {
          setMaxResumes(fetchedMaxResumes)
        }
        setError('')
        return items
      } catch (err) {
        if (!silent) {
          setError(getApiError(err, 'Unable to load your resume library.'))
        }
        return []
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [enabled]
  )

  useEffect(() => {
    if (!enabled) return
    refresh({ silent: true })
  }, [enabled, refresh])

  const renameResume = useCallback(async (uploadId, label) => {
    setMutatingId(uploadId)
    try {
      const response = await api.patch(`/api/student/resumes/${uploadId}`, { label })
      const updated = response?.data
      if (updated) {
        setResumes((prev) =>
          sortResumes(prev.map((item) => (item.id === uploadId ? { ...item, ...updated } : item)))
        )
      }
      return { ok: true, data: updated }
    } catch (err) {
      return { ok: false, error: getApiError(err, 'Could not rename this resume.') }
    } finally {
      setMutatingId(null)
    }
  }, [])

  const setPrimaryResume = useCallback(
    async (uploadId) => {
      setMutatingId(uploadId)
      try {
        const response = await api.patch(`/api/student/resumes/${uploadId}`, { is_primary: true })
        const updated = response?.data
        setResumes((prev) =>
          sortResumes(
            prev.map((item) =>
              item.id === uploadId
                ? { ...item, ...updated, is_primary: true }
                : { ...item, is_primary: false }
            )
          )
        )
        await onPrimaryChanged?.()
        return { ok: true, data: updated }
      } catch (err) {
        return { ok: false, error: getApiError(err, 'Could not set primary resume.') }
      } finally {
        setMutatingId(null)
      }
    },
    [onPrimaryChanged]
  )

  const deleteResume = useCallback(
    async (uploadId) => {
      setMutatingId(uploadId)
      try {
        const response = await api.delete(`/api/student/resumes/${uploadId}`)
        const result = response?.data ?? {}
        const newPrimaryId = result.new_primary_id ?? null
        setResumes((prev) =>
          sortResumes(
            prev
              .filter((item) => item.id !== uploadId)
              .map((item) =>
                newPrimaryId !== null
                  ? { ...item, is_primary: item.id === newPrimaryId }
                  : item
              )
          )
        )
        await onPrimaryChanged?.()
        return { ok: true, data: result }
      } catch (err) {
        return { ok: false, error: getApiError(err, 'Could not delete this resume.') }
      } finally {
        setMutatingId(null)
      }
    },
    [onPrimaryChanged]
  )

  const generateResume = useCallback(
    async (payload) => {
      setGenerating(true)
      try {
        const response = await api.post('/api/student/resumes/generate', payload)
        const created = response?.data
        if (created) {
          setResumes((prev) => {
            const withoutDup = prev.filter((item) => item.id !== created.id)
            const normalized = created.is_primary
              ? withoutDup.map((item) => ({ ...item, is_primary: false }))
              : withoutDup
            return sortResumes([created, ...normalized])
          })
          if (created.is_primary) {
            await onPrimaryChanged?.()
          }
        }
        return { ok: true, data: created }
      } catch (err) {
        return { ok: false, error: getApiError(err, 'Could not generate PDF resume.') }
      } finally {
        setGenerating(false)
      }
    },
    [onPrimaryChanged]
  )

  return {
    resumes,
    maxResumes,
    loading,
    error,
    mutatingId,
    generating,
    refresh,
    renameResume,
    setPrimaryResume,
    deleteResume,
    generateResume,
  }
}
