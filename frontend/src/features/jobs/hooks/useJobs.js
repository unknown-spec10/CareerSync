import { useState, useEffect, useRef, useCallback } from 'react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'

// Paginated public job listings for non-student browsing.
// Logic moved verbatim from JobsPage.jsx; only active when `enabled`.
export function useJobs({
  enabled,
  debouncedFilters,
  page,
  setPage,
  pageSize,
}) {
  const [jobs, setJobs] = useState([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(true)
  const [loading, setLoading] = useState(false)
  const [fetchError, setFetchError] = useState(null)

  // Every request gets a monotonically increasing id. A response may only
  // update state while it is still the newest request, so a slow page-2
  // response can never append rows after a filter change reset the list.
  const requestIdRef = useRef(0)
  // Previous trigger values let one effect distinguish "filters/enabled
  // changed" (reset + single page-1 fetch) from "page changed" (append).
  const prevFiltersRef = useRef(debouncedFilters)
  const prevEnabledRef = useRef(enabled)

  const runFetch = useCallback(
    async (targetPage, filters, isStale = () => false) => {
      const requestId = ++requestIdRef.current
      const stale = () => isStale() || requestId !== requestIdRef.current

      try {
        setLoading(true)
        setFetchError(null)

        const response = await api.get('/api/jobs', {
          params: {
            skip: (targetPage - 1) * pageSize,
            limit: pageSize,
            q: filters.q,
            location: filters.location,
            work_type: filters.work_type,
            sort: filters.sort,
          },
        })

        if (stale()) return

        const newJobs = response.data?.jobs || response.data || []
        setTotal(response.data?.total || 0)

        if (targetPage === 1) {
          setJobs(newJobs)
        } else {
          setJobs((prev) => [...prev, ...newJobs])
        }

        setHasMore(newJobs.length === pageSize)
      } catch (error) {
        if (stale()) return
        console.error('Error fetching jobs:', error)
        setHasMore(false)
        setFetchError(
          getApiError(error, 'Unable to fetch jobs right now. Please retry.'),
        )
      } finally {
        if (!stale()) setLoading(false)
      }
    },
    [pageSize],
  )

  // One effect owns both the filter reset and the fetch. Reset and fetch in
  // the same pass: when a filter change arrives while the list is on page > 1,
  // it resets the page and deliberately skips the stale page request, letting
  // the page-1 rerun issue a single request.
  useEffect(() => {
    if (!enabled) {
      prevEnabledRef.current = enabled
      return undefined
    }

    const filtersChanged = prevFiltersRef.current !== debouncedFilters
    const enabledChanged = prevEnabledRef.current !== enabled
    prevFiltersRef.current = debouncedFilters
    prevEnabledRef.current = enabled

    if (filtersChanged || enabledChanged) {
      // Invalidate anything already in flight so it cannot append rows.
      requestIdRef.current += 1
      setJobs([])
      setHasMore(true)
      setFetchError(null)

      if (page !== 1) {
        // The page reset re-runs this effect with page === 1.
        setPage(1)
        return undefined
      }
    }

    // Effect-local cancellation: a response from an unmounted/replaced
    // effect run is ignored even if its request id was still current.
    let cancelled = false
    runFetch(page, debouncedFilters, () => cancelled)

    return () => {
      cancelled = true
    }
  }, [page, debouncedFilters, enabled, setPage, pageSize, runFetch])

  const fetchJobs = useCallback(
    () => runFetch(page, debouncedFilters),
    [runFetch, page, debouncedFilters],
  )

  return { jobs, total, hasMore, loading, fetchError, fetchJobs }
}
