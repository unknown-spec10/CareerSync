import { useCallback, useEffect, useState } from 'react'
import api from '../../../shared/api/api'
import {
  CACHE_KEYS,
  fetchCachedQuery,
  invalidate,
  useCachedQuery,
} from '../../../shared/hooks/useCachedQuery'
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

  const { data: cachedData, error: cachedError } = useCachedQuery(
    CACHE_KEYS.studentResumes,
    fetchStudentResumes,
    { enabled }
  )

  useEffect(() => {
    if (!enabled) return
    if (cachedError) {
      setError(getApiError(cachedError, 'Unable to load your resume library.'))
      return
    }
    if (!cachedData) return
    setResumes(sortResumes(cachedData.resumes))
    if (cachedData.maxResumes !== null) {
      setMaxResumes(cachedData.maxResumes)
    }
    setError('')
  }, [enabled, cachedData, cachedError])

  const refresh = useCallback(
    async ({ silent = false } = {}) => {
      if (!enabled) return []
      if (!silent) setLoading(true)
      invalidate(CACHE_KEYS.studentResumes)
      try {
        // fetchCachedQuery rejects with the original error (unlike refetch,
        // which records the error and resolves undefined), so the API detail is
        // preserved and the retry path also clears a previously stuck error.
        const fetched = await fetchCachedQuery(
          CACHE_KEYS.studentResumes,
          fetchStudentResumes,
          { force: true }
        )
        if (!fetched) {
          if (!silent) setError('Unable to load your resume library.')
          return []
        }
        const items = sortResumes(fetched.resumes)
        setResumes(items)
        if (fetched.maxResumes !== null) {
          setMaxResumes(fetched.maxResumes)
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
      invalidate(CACHE_KEYS.studentResumes)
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
        invalidate(CACHE_KEYS.studentResumes)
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
        invalidate(CACHE_KEYS.studentResumes)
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
          invalidate(CACHE_KEYS.studentResumes)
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

  const previewResume = useCallback(async (payload) => {
    try {
      const response = await api.post('/api/student/resumes/preview', payload, {
        responseType: 'blob',
        invalidateCache: false,
      })
      const rawCount =
        response?.headers?.['x-resume-page-count'] ??
        response?.headers?.['X-Resume-Page-Count'] ??
        null
      const parsedCount = rawCount != null ? Number.parseInt(String(rawCount), 10) : NaN
      const pageCount = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : null
      const blob =
        response?.data instanceof Blob
          ? response.data
          : new Blob([response?.data || ''], { type: 'application/pdf' })
      return { ok: true, blob, pageCount }
    } catch (err) {
      let detail = null
      const errorData = err?.response?.data
      if (errorData instanceof Blob) {
        try {
          const text = await errorData.text()
          const parsed = JSON.parse(text)
          if (typeof parsed?.detail === 'string' && parsed.detail.trim()) {
            detail = parsed.detail
          }
        } catch {
          // Non-JSON blob error; fall back to getApiError
        }
      }
      return {
        ok: false,
        error: detail || getApiError(err, 'Could not render PDF preview.'),
      }
    }
  }, [])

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
    previewResume,
  }
}
