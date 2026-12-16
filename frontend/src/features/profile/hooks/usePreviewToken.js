import { useCallback, useEffect, useRef, useState } from 'react'
import api from '../../../shared/api/api'
import { resumePreviewUrl, resumeDownloadUrl } from '../../../shared/api/endpoints'
import { getApiError } from '../../../shared/utils/apiError'

const PREVIEW_TOKEN_REFRESH_MS = 4 * 60 * 1000

const buildPreviewUrl = (token, uploadId = null) => resumePreviewUrl(token, uploadId)
const buildDownloadUrl = (uploadId = null) => resumeDownloadUrl(uploadId)

const normalizeUploadId = (candidate) =>
  typeof candidate === 'number' || (typeof candidate === 'string' && candidate.trim() !== '')
    ? candidate
    : null

/**
 * usePreviewToken - mint/refresh the short-lived resume preview token and drive
 * the preview toggle and the download anchor for either the primary resume or a
 * specific `uploadId` in the multi-resume library.
 *
 * `<iframe>` cannot send an Authorization header, and the backend rejects
 * session JWTs in the query string, so a purpose-bound token is minted on
 * demand when the user opens the preview (with `{ invalidateCache: false }` so
 * the stateless POST does not wipe the shared GET read cache) and reused inside
 * the 4-minute freshness window. Downloads stay Bearer-authenticated via
 * `download()` and never wait for a preview token.
 *
 * When `enabled` is false (no resume file) no request is made at all.
 * When `enabled` becomes false or `resumeToken` advances (a new resume settles
 * or profile edits save), any cached token is cleared and the preview closes.
 */
export function usePreviewToken({ enabled, resumeToken, filename }) {
  const [token, setToken] = useState({ value: '', fetchedAt: 0 })
  const [activeUploadId, setActiveUploadId] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  // The freshness check must read the newest token synchronously, including
  // from a mint that has not re-rendered yet. Keyed by uploadId (or 'primary').
  const tokenCacheRef = useRef(new Map())
  const generationRef = useRef(0)

  const refresh = useCallback(
    async ({ force = false, uploadId = null } = {}) => {
      if (!enabled) return ''

      const key = uploadId !== null && uploadId !== undefined ? String(uploadId) : 'primary'
      const cached = tokenCacheRef.current.get(key)
      const isFresh =
        cached?.value && Date.now() - cached.fetchedAt < PREVIEW_TOKEN_REFRESH_MS
      if (!force && isFresh) {
        setToken(cached)
        return cached.value
      }

      const generation = generationRef.current
      const config = { invalidateCache: false }
      if (uploadId !== null && uploadId !== undefined) {
        config.params = { upload_id: uploadId }
      }
      const response = await api.post('/api/student/resume/preview-token', null, config)
      const value = response.data?.preview_token
      if (!value) throw new Error('The server did not return a preview token')

      if (generation !== generationRef.current) return null
      const entry = { value, fetchedAt: Date.now() }
      tokenCacheRef.current.set(key, entry)
      setToken(entry)
      return value
    },
    [enabled]
  )

  useEffect(() => {
    generationRef.current += 1
    tokenCacheRef.current = new Map()
    setToken({ value: '', fetchedAt: 0 })
    setActiveUploadId(null)
    setShowPreview(false)
    setError('')
  }, [enabled, resumeToken])

  const toggle = useCallback(
    async (uploadIdOrEvent = null) => {
      const targetId = normalizeUploadId(uploadIdOrEvent)
      if (!enabled) {
        setShowPreview(false)
        setActiveUploadId(null)
        return
      }

      if (showPreview && activeUploadId === targetId) {
        setShowPreview(false)
        setActiveUploadId(null)
        return
      }

      setLoading(true)
      try {
        const value = await refresh({ uploadId: targetId })
        if (value) {
          setError('')
          setActiveUploadId(targetId)
          setShowPreview(true)
        }
      } catch (err) {
        setError(getApiError(err, 'Unable to prepare the resume preview'))
      } finally {
        setLoading(false)
      }
    },
    [enabled, showPreview, activeUploadId, refresh]
  )

  const previewUrl = buildPreviewUrl(token.value, activeUploadId)

  const downloadUrl = buildDownloadUrl()

  const download = useCallback(
    async (event, options = {}) => {
      event?.preventDefault?.()
      const targetId = normalizeUploadId(options?.uploadId)
      const targetFilename = options?.filename || filename || 'resume'
      const url = buildDownloadUrl(targetId)
      // A Bearer-authenticated blob download avoids a token in the URL and the
      // cross-origin `download` attribute being ignored by the browser.
      try {
        const response = await api.get(url, { responseType: 'blob' })
        const blobUrl = URL.createObjectURL(new Blob([response.data]))
        const link = document.createElement('a')
        link.href = blobUrl
        link.download = targetFilename
        document.body.appendChild(link)
        link.click()
        link.remove()
        URL.revokeObjectURL(blobUrl)
      } catch (err) {
        setError(getApiError(err, 'Unable to download your resume'))
      }
    },
    [filename]
  )

  return {
    data: { previewUrl, downloadUrl, showPreview, activeUploadId },
    loading,
    error,
    toggle,
    download,
  }
}
