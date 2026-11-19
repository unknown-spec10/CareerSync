import { useCallback, useEffect, useRef, useState } from 'react'
import api, { apiUrl } from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'

const PREVIEW_TOKEN_REFRESH_MS = 4 * 60 * 1000

const buildPreviewUrl = (token) =>
  token ? `${apiUrl('/api/student/resume/preview')}?token=${encodeURIComponent(token)}` : ''

/**
 * usePreviewToken — mint/refresh the short-lived resume preview token and drive
 * the preview toggle and the download anchor.
 *
 * `<iframe>`/`<a>` cannot send an Authorization header, and the backend rejects
 * session JWTs in the query string, so a purpose-bound token is minted with the
 * normal Bearer auth instead and refreshed before it expires.
 *
 * `enabled` is "there is something to preview"; the token is minted as soon as
 * that becomes true (so Download stays a plain anchor: no popup blocker, no
 * click-time wait) and re-minted only when `resumeToken` — the resume payload —
 * changes. Re-mints are free inside the freshness window: `refresh` returns the
 * cached token instead of POSTing again.
 */
export function usePreviewToken({ enabled, resumeToken, filename }) {
  const [token, setToken] = useState({ value: '', fetchedAt: 0 })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  // The freshness check must read the newest token synchronously, including
  // from a mint that has not re-rendered yet.
  const tokenRef = useRef({ value: '', fetchedAt: 0 })

  const refresh = useCallback(async ({ force = false } = {}) => {
    const cached = tokenRef.current
    const isFresh = cached.value && Date.now() - cached.fetchedAt < PREVIEW_TOKEN_REFRESH_MS
    if (!force && isFresh) return cached.value

    const response = await api.post('/api/student/resume/preview-token')
    const value = response.data?.preview_token
    if (!value) throw new Error('The server did not return a preview token')

    tokenRef.current = { value, fetchedAt: Date.now() }
    setToken(tokenRef.current)
    return value
  }, [])

  useEffect(() => {
    if (!enabled) {
      setShowPreview(false)
      return undefined
    }

    let active = true
    refresh()
      .then(() => {
        if (active) setError('')
      })
      .catch((err) => {
        if (active) setError(getApiError(err, 'Unable to prepare the resume preview'))
      })

    return () => {
      active = false
    }
  }, [enabled, resumeToken, refresh])

  const toggle = useCallback(async () => {
    if (showPreview) {
      setShowPreview(false)
      return
    }

    setLoading(true)
    try {
      await refresh()
      setError('')
      setShowPreview(true)
    } catch (err) {
      setError(getApiError(err, 'Unable to prepare the resume preview'))
    } finally {
      setLoading(false)
    }
  }, [showPreview, refresh])

  const previewUrl = buildPreviewUrl(token.value)

  const download = useCallback(
    async (event) => {
      if (!previewUrl) {
        event.preventDefault()
        setError('Your resume preview is still being prepared. Please try again in a moment.')
        return
      }

      // A stale token would land on a 401; refresh before letting the anchor go.
      const isStale = Date.now() - token.fetchedAt >= PREVIEW_TOKEN_REFRESH_MS
      if (!isStale) return

      event.preventDefault()
      try {
        const fresh = await refresh({ force: true })
        const link = document.createElement('a')
        link.href = buildPreviewUrl(fresh)
        link.download = filename || 'resume'
        link.rel = 'noreferrer'
        document.body.appendChild(link)
        link.click()
        link.remove()
      } catch (err) {
        setError(getApiError(err, 'Unable to download your resume'))
      }
    },
    [previewUrl, token.fetchedAt, refresh, filename]
  )

  return {
    data: { previewUrl, showPreview },
    loading,
    error,
    toggle,
    download,
  }
}
