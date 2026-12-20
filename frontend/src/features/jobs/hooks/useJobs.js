import { useState, useEffect, useRef, useCallback } from 'react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'

function getFacetScopeKey(filters) {
  return JSON.stringify([
    filters?.q || '',
    filters?.location || '',
    filters?.work_type || '',
    filters?.workplace || '',
    filters?.saved_only ? '1' : '0',
  ])
}

// Paginated unified job listings (internal + external). Server-side search and
// filters; the same hook serves anonymous visitors, no-resume students, and the
// score-layered catalog for students with a resume.
export function useJobs({ enabled, debouncedFilters, page, setPage, pageSize }) {
  const [jobs, setJobs] = useState([])
  const [total, setTotal] = useState(0)
  const [facets, setFacets] = useState({ companies: [], experience_tiers: {} })
  const [hasMore, setHasMore] = useState(true)
  const [loading, setLoading] = useState(false)
  const [fetchError, setFetchError] = useState(null)
  const [reloadToken, setReloadToken] = useState(0)

  const requestIdRef = useRef(0)
  const prevFiltersRef = useRef(debouncedFilters)
  const prevEnabledRef = useRef(enabled)
  const loadedFacetScopeRef = useRef(null)

  const runFetch = useCallback(async (targetPage, filters, isStale = () => false) => {
    const requestId = ++requestIdRef.current
    const stale = () => isStale() || requestId !== requestIdRef.current
    const facetScopeKey = getFacetScopeKey(filters)
    const includeFacets = loadedFacetScopeRef.current !== facetScopeKey

    try {
      setLoading(true)
      setFetchError(null)

      const params = {
        page: targetPage,
        page_size: pageSize,
        q: filters.q || undefined,
        location: filters.location || undefined,
        work_type: filters.work_type || undefined,
        workplace: filters.workplace || undefined,
        tier: Array.isArray(filters.tier) && filters.tier.length ? filters.tier.join(',') : undefined,
        company_id: filters.company_id || undefined,
        sort: filters.sort || undefined,
        saved_only: filters.saved_only ? true : undefined,
        include_facets: includeFacets,
        include_tier_facets: false,
      }
      if (
        filters.max_experience !== '' &&
        filters.max_experience !== undefined &&
        filters.max_experience !== null
      ) {
        params.max_experience = Number(filters.max_experience)
      }
      if (
        filters.max_cgpa !== '' &&
        filters.max_cgpa !== undefined &&
        filters.max_cgpa !== null
      ) {
        params.max_cgpa = Number(filters.max_cgpa)
      }
      if (filters.hide_applied) {
        params.hide_applied = true
      }
      const response = await api.get('/api/jobs', { params })

      if (stale()) return

      const newJobs = response.data?.jobs || []
      const nextTotal = Number(response.data?.total || 0)
      setTotal(nextTotal)
      if (includeFacets) {
        loadedFacetScopeRef.current = facetScopeKey
      }
      if (response.data?.facets) {
        setFacets(response.data.facets)
      }

      if (targetPage === 1) {
        setJobs(newJobs)
      } else {
        setJobs((prev) => {
          const seen = new Set(prev.map((job) => job.id))
          return [...prev, ...newJobs.filter((job) => !seen.has(job.id))]
        })
      }

      const loadedThrough = targetPage * pageSize
      setHasMore(newJobs.length > 0 && loadedThrough < nextTotal)
    } catch (error) {
      if (stale()) return
      setHasMore(false)
      setFetchError(getApiError(error, 'Unable to fetch jobs right now. Please retry.'))
    } finally {
      if (!stale()) setLoading(false)
    }
  }, [pageSize])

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
      requestIdRef.current += 1
      setJobs([])
      setHasMore(true)
      setFetchError(null)

      if (page !== 1) {
        setPage(1)
        return undefined
      }
    }

    let cancelled = false
    runFetch(page, debouncedFilters, () => cancelled)

    return () => {
      cancelled = true
    }
  }, [page, debouncedFilters, enabled, setPage, pageSize, runFetch, reloadToken])

  const fetchJobs = useCallback(() => {
    setReloadToken((count) => count + 1)
  }, [])

  return { jobs, total, facets, hasMore, loading, fetchError, fetchJobs }
}
