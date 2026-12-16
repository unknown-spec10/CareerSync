import { useCallback, useEffect, useRef, useState } from 'react'
import api from '../../../shared/api/api'
import {
  resumePreviewUrl,
  resumeDownloadUrl,
} from '../../../shared/api/endpoints'
import { getApiError } from '../../../shared/utils/apiError'

const PREVIEW_TOKEN_REFRESH_MS = 4 * 60 * 1000

const buildPreviewUrl = (token) => resumePreviewUrl(token)
const buildDownloadUrl = () => resumeDownloadUrl()

/**
 * usePreviewToken - mint/refresh the short-lived resume preview token and drive
 * the preview toggle and the download anchor.
 *
 * `<iframe>` cannot send an Authorization header, and the backend rejects
 * session JWTs in the query string, so a purpose-bound token is minted on
 * demand when the user opens the preview (with `{ invalidateCache: false }` so
 * the stateless POST does not wipe the shared GET read cache) and reused inside
 * the 4-minute freshness window. Downloads stay Bearer-authenticated via
 * `download()` and never wait for a preview token.
 *
 * When `enabled` is false (no parsed resume file) no request is made at all.
 * When `enabled` becomes false or `resumeToken` advances (a new resume settles
 * or profile edits save), any cached token is cleared and the preview closes.
 */
export function usePreviewToken({ enabled, resumeToken, filename }) {
  const [token, setToken] = useState({ value: '', fetchedAt: 0 })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  // The freshness check must read the newest token synchronously, including
  // from a mint that has not re-rendered yet.
  const tokenRef = useRef({ value: '', fetchedAt: 0 })
  const generationRef = useRef(0)

  const refresh = useCallback(
    async ({ force = false } = {}) => {
      if (!enabled) return ''

      const cached = tokenRef.current
      const isFresh =
        cached.value && Date.now() - cached.fetchedAt < PREVIEW_TOKEN_REFRESH_MS
      if (!force && isFresh) return cached.value

      const generation = generationRef.current
      const response = await api.post(
        '/api/student/resume/preview-token',
        null,
        {
          invalidateCache: false,
        },
      )
      const value = response.data?.preview_token
      if (!value) throw new Error('The server did not return a preview token')

      if (generation !== generationRef.current) return null
      tokenRef.current = { value, fetchedAt: Date.now() }
      setToken(tokenRef.current)
      return value
    },
    [enabled],
  )

  useEffect(() => {
    generationRef.current += 1
    tokenRef.current = { value: '', fetchedAt: 0 }
    setToken(tokenRef.current)
    setShowPreview(false)
    setError('')
  }, [enabled, resumeToken])

  const toggle = useCallback(async () => {
    if (!enabled) {
      setShowPreview(false)
      return
    }

    if (showPreview) {
      setShowPreview(false)
      return
    }

    setLoading(true)
    try {
      const value = await refresh()
      if (value) {
        setError('')
        setShowPreview(true)
      }
    } catch (err) {
      setError(getApiError(err, 'Unable to prepare the resume preview'))
    } finally {
      setLoading(false)
    }
  }, [enabled, showPreview, refresh])

  const previewUrl = buildPreviewUrl(token.value)

  const downloadUrl = buildDownloadUrl()

  const download = useCallback(
    async (event) => {
      event.preventDefault()
      // A Bearer-authenticated blob download avoids a token in the URL and the
      // cross-origin `download` attribute being ignored by the browser.
      try {
        const response = await api.get(downloadUrl, { responseType: 'blob' })
        const blobUrl = URL.createObjectURL(new Blob([response.data]))
        const link = document.createElement('a')
        link.href = blobUrl
        link.download = filename || 'resume'
        document.body.appendChild(link)
        link.click()
        link.remove()
        URL.revokeObjectURL(blobUrl)
      } catch (err) {
        setError(getApiError(err, 'Unable to download your resume'))
      }
    },
    [downloadUrl, filename],
  )

  return {
    data: { previewUrl, downloadUrl, showPreview },
    loading,
    error,
    toggle,
    download,
  }
}
