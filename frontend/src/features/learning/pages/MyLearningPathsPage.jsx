import { useState, useEffect, useRef } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import api from '../../../shared/api/api'
import { loadStudentApplicant } from '../../../shared/api/queries'
import { useCachedQuery, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import secureStorage from '../../../shared/utils/secureStorage'
import { BookOpen, Calendar, Target, Clock, Check, Trash2, RotateCcw, Search, X } from 'lucide-react'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import LiveRegion from '../../../shared/components/LiveRegion'
import ProgressBar from '../../../shared/components/ProgressBar'
import Heading from '../../../shared/components/Heading'
import CreateLearningPathDrawer from '../components/CreateLearningPathDrawer'
import { DEBOUNCE_DELAYS } from '../../../shared/constants/constants'
import { getApiError } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import {
    LEGACY_BOOKKEEPING_KEYS,
    getLearningPathTitle,
    getPathStatusMeta,
} from '../utils/learningPathUtils'

const STATUS_FILTERS = [
    { value: 'all', label: 'All' },
    { value: 'active', label: 'Active' },
    { value: 'in_progress', label: 'In Progress' },
    { value: 'completed', label: 'Completed' },
]

const MyLearningPathsPage = () => {
    const navigate = useNavigate()
    const [paths, setPaths] = useState([])
    const [applicantId, setApplicantId] = useState(() => secureStorage.getItem('db_applicant_id') || null)
    const [createDrawerOpen, setCreateDrawerOpen] = useState(false)
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState('')
    const [searchQuery, setSearchQuery] = useState('')
    const [statusFilter, setStatusFilter] = useState('all')
    const [deleteTarget, setDeleteTarget] = useState(null)
    const [deleting, setDeleting] = useState(false)
    // A toast is deferred while a native <dialog> owns the top layer, so a
    // failed delete has to speak inside the still-open confirm dialog.
    const [deleteError, setDeleteError] = useState('')
    // One in-flight complete/restore per path: a second click used to send a
    // duplicate POST and a duplicate toast. The ref guards synchronously, the
    // Set drives the disabled buttons for the affected card only.
    const [pendingPathIds, setPendingPathIds] = useState(() => new Set())
    const pendingPathRef = useRef(new Set())
    // The confirm dialog stays mounted while a delete is in flight, so three
    // rapid confirms used to fire three POSTs (200/409/200) and log a
    // console.error on the losers. A ref guards synchronously, exactly like
    // the complete/restore guard above.
    const deleteInFlightRef = useRef(false)
    const searchInputRef = useRef(null)
    const toast = useToast()

    const {
        data: studentApplicant,
        refetch: refetchStudentApplicant,
    } = useCachedQuery(
        CACHE_KEYS.studentApplicant,
        loadStudentApplicant,
        { enabled: !applicantId }
    )

    const openCreateDrawer = () => {
        if (!applicantId) refetchStudentApplicant()
        setCreateDrawerOpen(true)
    }

    useEffect(() => {
        const resolvedId = studentApplicant?.id != null ? String(studentApplicant.id) : null
        if (!resolvedId) return
        if (secureStorage.getItem('db_applicant_id') !== resolvedId) {
            secureStorage.setItem('db_applicant_id', resolvedId)
        }
        setApplicantId(resolvedId)
    }, [studentApplicant])

    useEffect(() => {
        fetchPaths()
    }, [])

    const fetchPaths = async ({ silent = false } = {}) => {
        if (!silent) {
            setLoading(true)
            setLoadError('')
        }
        try {
            const response = await api.get('/api/learning-paths/me')
            setPaths(Array.isArray(response.data) ? response.data : [])
            setLoadError('')
        } catch (error) {
            logApiFailure('Error fetching paths:', error)
            if (!silent) {
                setLoadError(getApiError(error, 'Unable to load your learning paths'))
            }
        } finally {
            if (!silent) setLoading(false)
        }
    }

    const applyMutationPatch = (pathId, updated) => {
        const isValidPayload = Boolean(
            updated &&
            typeof updated === 'object' &&
            updated.id != null &&
            String(updated.id) === String(pathId)
        )
        if (!isValidPayload) {
            fetchPaths({ silent: true })
            return
        }
        setPaths((prev) =>
            prev.map((item) => {
                if (item.id !== pathId) return item
                return {
                    ...item,
                    ...(updated.status !== undefined ? { status: updated.status } : {}),
                    ...(updated.progress_percentage !== undefined
                        ? { progress_percentage: updated.progress_percentage }
                        : {}),
                    ...(updated.is_deleted !== undefined ? { is_deleted: updated.is_deleted } : {}),
                    ...(updated.deleted_at !== undefined ? { deleted_at: updated.deleted_at } : {}),
                    ...(updated.title !== undefined ? { title: updated.title } : {}),
                }
            })
        )
    }

    const handleMarkCompleted = async (e, pathId) => {
        e.stopPropagation()
        if (pendingPathRef.current.has(pathId)) return
        pendingPathRef.current.add(pathId)
        setPendingPathIds(new Set(pendingPathRef.current))
        try {
            const response = await api.post(`/api/learning-paths/${pathId}/complete`)
            toast.success('Learning path marked as completed!')
            applyMutationPatch(pathId, response?.data)
        } catch (err) {
            logApiFailure('Failed to complete path:', err)
            toast.error('Failed to complete path.')
        } finally {
            pendingPathRef.current.delete(pathId)
            setPendingPathIds(new Set(pendingPathRef.current))
        }
    }

    const handleDeletePath = (e, pathId) => {
        e.stopPropagation()
        setDeleteError('')
        setDeleteTarget(pathId)
    }

    const performDeletePath = async () => {
        if (!deleteTarget || deleteInFlightRef.current) return
        const targetId = deleteTarget
        deleteInFlightRef.current = true
        setDeleting(true)
        setDeleteError('')
        try {
            const response = await api.post(`/api/learning-paths/${targetId}/delete`)
            toast.success('Learning path moved to Trash.')
            applyMutationPatch(targetId, response?.data)
            setDeleteTarget(null)
        } catch (err) {
            logApiFailure('Failed to delete path:', err)
            setDeleteError(getApiError(err, 'Failed to delete path.'))
        } finally {
            deleteInFlightRef.current = false
            setDeleting(false)
        }
    }

    const handleRestorePath = async (e, pathId) => {
        e.stopPropagation()
        if (pendingPathRef.current.has(pathId)) return
        pendingPathRef.current.add(pathId)
        setPendingPathIds(new Set(pendingPathRef.current))
        try {
            const response = await api.post(`/api/learning-paths/${pathId}/restore`)
            toast.success('Learning path successfully restored!')
            applyMutationPatch(pathId, response?.data)
        } catch (err) {
            logApiFailure('Failed to restore path:', err)
            toast.error('Failed to restore path.')
        } finally {
            pendingPathRef.current.delete(pathId)
            setPendingPathIds(new Set(pendingPathRef.current))
        }
    }

    if (loading) {
        return (
            <div role="status" className="flex items-center justify-center min-h-screen">
                <span className="sr-only">Loading learning paths...</span>
                <div aria-hidden="true" className="animate-spin rounded-pill h-16 w-16 border-b-2 border-primary-500"></div>
            </div>
        )
    }

    // Soft-delete bookkeeping is on the row (top-level), not inside `skill_gaps`:
    // `skill_gaps` is the skill -> level map the card renders.
    const activePaths = paths.filter((p) => !p.is_deleted)
    const deletedPaths = paths.filter((p) => p.is_deleted)

    const normalizedQuery = searchQuery.trim().toLowerCase()
    const filteredActivePaths = activePaths.filter((path) => {
        if (statusFilter !== 'all' && (path.status || 'active') !== statusFilter) {
            return false
        }
        if (!normalizedQuery) return true

        const title = getLearningPathTitle(path).toLowerCase()
        if (title.includes(normalizedQuery)) return true

        const skillsMatch = Array.isArray(path.priority_skills) && path.priority_skills.some(
            (skill) => typeof skill === 'string' && skill.toLowerCase().includes(normalizedQuery)
        )
        if (skillsMatch) return true

        const gapsMatch = path.skill_gaps && typeof path.skill_gaps === 'object' && Object.keys(path.skill_gaps).some(
            (key) => !LEGACY_BOOKKEEPING_KEYS.has(key) && key.toLowerCase().includes(normalizedQuery)
        )
        return Boolean(gapsMatch)
    })

    const hasActiveFilters = Boolean(normalizedQuery) || statusFilter !== 'all'
    const activeStatusLabel = STATUS_FILTERS.find((opt) => opt.value === statusFilter)?.label || ''
    const pathsStatusMessage = loadError
        ? ''
        : activePaths.length === 0
            ? 'No active learning paths yet.'
            : filteredActivePaths.length === 0
                ? statusFilter !== 'all' && normalizedQuery
                    ? `No matching ${activeStatusLabel.toLowerCase()} learning paths for "${searchQuery.trim()}".`
                    : statusFilter !== 'all'
                        ? `No matching ${activeStatusLabel.toLowerCase()} learning paths.`
                        : normalizedQuery
                            ? `No matching learning paths for "${searchQuery.trim()}".`
                            : 'No matching learning paths.'
                : `Showing ${filteredActivePaths.length} ${filteredActivePaths.length === 1 ? 'learning path' : 'learning paths'}.`

    return (
        <div className="max-w-6xl mx-auto px-4 py-8">
            <LiveRegion message={pathsStatusMessage} debounceMs={DEBOUNCE_DELAYS.INPUT} />
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8 border-b border-hairline pb-6">
                <div>
                    <p className="eyebrow mb-2">Learning</p>
                    <h1 className="app-page-title flex items-center gap-3">
                        <BookOpen className="text-primary-600 dark:text-primary-400" size={28} />
                        My Learning Paths
                    </h1>
                    <p className="app-page-subtitle">
                        Create targeted study roadmaps or track progress from past mock practices
                    </p>
                </div>
                {!loadError && (
                    <div className="shrink-0">
                        <button
                            type="button"
                            onClick={openCreateDrawer}
                            className="app-btn-primary"
                        >
                            Create Learning Path
                        </button>
                    </div>
                )}
            </div>

            {loadError ? (
                <ErrorNotice
                    title="Could not load your learning paths"
                    message={loadError}
                    onRetry={() => {
                        fetchPaths()
                        if (!applicantId) refetchStudentApplicant()
                    }}
                />
            ) : activePaths.length === 0 ? (
                <div className="surface-card border-dashed p-12 text-center">
                    <Target className="w-16 h-16 text-ink-subtle mx-auto mb-4" />
                    <Heading level={2} className="text-title text-ink mb-2">No Active Learning Paths Yet</Heading>
                    <p className="text-body text-ink-muted mb-6 max-w-md mx-auto">
                        Complete mock practices to compile structured skill gap analyses and interactive roadmaps.
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-3">
                        <button
                            type="button"
                            onClick={openCreateDrawer}
                            className="app-btn-primary"
                        >
                            Create Learning Path
                        </button>
                        <button
                            type="button"
                            onClick={() => navigate('/dashboard/interview')}
                            className="app-btn-secondary"
                        >
                            Start Interview Practice
                        </button>
                    </div>
                </div>
            ) : (
                <>
                    {/* Search & Status Filters */}
                    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="relative flex-1 sm:max-w-sm">
                            <Search
                                className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-subtle"
                                aria-hidden="true"
                            />
                            <input
                                ref={searchInputRef}
                                type="search"
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                placeholder="Search by title or skill..."
                                aria-label="Search learning paths"
                                className="app-input-sm pl-10 pr-10 [&::-webkit-search-cancel-button]:appearance-none"
                            />
                            {searchQuery && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setSearchQuery('')
                                        searchInputRef.current?.focus()
                                    }}
                                    aria-label="Clear search"
                                    className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex min-h-7 min-w-7 items-center justify-center rounded text-ink-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                                >
                                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                                </button>
                            )}
                        </div>

                        <div role="group" aria-label="Filter by status" className="flex flex-wrap items-center gap-2">
                            {STATUS_FILTERS.map((option) => {
                                const isSelected = statusFilter === option.value
                                return (
                                    <button
                                        key={option.value}
                                        type="button"
                                        aria-pressed={isSelected}
                                        onClick={() => setStatusFilter(option.value)}
                                        className={`rounded-pill border px-3.5 py-1.5 text-caption font-semibold transition-colors ${
                                            isSelected
                                                ? 'border-primary-600 bg-primary-600 text-white dark:border-primary-500 dark:bg-primary-500'
                                                : 'border-hairline bg-surface-raised text-ink-muted hover:border-hairline-strong hover:text-ink'
                                        }`}
                                    >
                                        {option.label}
                                    </button>
                                )
                            })}
                        </div>
                    </div>

                    {filteredActivePaths.length === 0 ? (
                        <div className="surface-card border-dashed p-10 text-center">
                            <Heading level={2} className="text-title text-ink mb-2">No matching learning paths</Heading>
                            <p className="text-caption text-ink-muted mb-5">
                                Try a different keyword or clear the active status filter.
                            </p>
                            {hasActiveFilters && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setSearchQuery('')
                                        setStatusFilter('all')
                                    }}
                                    className="app-btn-secondary app-btn-sm"
                                >
                                    Clear filters
                                </button>
                            )}
                        </div>
                    ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                            {filteredActivePaths.map((path) => {
                                const statusMeta = getPathStatusMeta(path.status)
                                const cardTitle = getLearningPathTitle(path)
                                const roundedProgress = Math.round(path.progress_percentage || 0)
                                return (
                                    <div
                                        key={path.id}
                                        className="surface-card surface-card-interactive overflow-hidden group flex h-full flex-col justify-between"
                                    >
                                        <div className="p-6">
                                            <div className="flex justify-between items-center mb-4">
                                                <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-pill text-caption font-bold border ${statusMeta.badgeClass}`}>
                                                    <span className={`h-1.5 w-1.5 rounded-pill ${statusMeta.dotClass}`} aria-hidden="true" />
                                                    {statusMeta.label}
                                                </span>
                                                <span className="text-caption text-ink-subtle flex items-center">
                                                    <Calendar className="w-3 h-3 mr-1" />
                                                    {new Date(path.created_at).toLocaleDateString()}
                                                </span>
                                            </div>

                                            <Heading level={2} className="text-title text-ink mb-2 group-hover:text-primary-700 dark:group-hover:text-primary-300 transition-colors">
                                                <Link
                                                    to={`/dashboard/learning-path/${path.id}`}
                                                    className="hover:underline underline-offset-2"
                                                >
                                                    {cardTitle}
                                                </Link>
                                            </Heading>

                                            {path.priority_skills && path.priority_skills.length > 0 && (
                                                <div className="mb-4">
                                                    <p className="app-label mb-2 block">Focus Skills</p>
                                                    {/* Skills arrive as full sentences, so they are a
                                                        list — a pill would stretch into a blob. */}
                                                    <ul className="flex flex-col gap-1.5">
                                                        {path.priority_skills.slice(0, 3).map((skill, idx) => (
                                                            <li key={idx} className="flex items-start gap-2 text-caption leading-relaxed text-ink-muted">
                                                                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-pill bg-ink-subtle" aria-hidden="true" />
                                                                <span className="line-clamp-2">{skill}</span>
                                                            </li>
                                                        ))}
                                                    </ul>
                                                    {path.priority_skills.length > 3 && (
                                                        <p className="mt-1.5 text-caption text-ink-subtle">
                                                            +{path.priority_skills.length - 3} more
                                                        </p>
                                                    )}
                                                </div>
                                            )}

                                            <div className="flex items-center justify-between mt-6 pt-4 border-t border-hairline">
                                                <div className="flex items-center text-caption text-ink-muted font-medium tabular-nums">
                                                    <Clock className="w-4 h-4 mr-1.5 text-ink-subtle" />
                                                    {roundedProgress}% Complete
                                                </div>

                                                {/* Action buttons list */}
                                                <div className="flex gap-2">
                                                    {path.status !== 'completed' && (
                                                        <button type="button"
                                                            onClick={(e) => handleMarkCompleted(e, path.id)}
                                                            title="Mark as completed"
                                                            aria-label="Mark learning path as completed"
                                                            disabled={pendingPathIds.has(path.id)}
                                                            aria-busy={pendingPathIds.has(path.id)}
                                                            className="p-1.5 rounded-card bg-success/10 hover:bg-success/20 border border-success/20 text-success-ink hover:text-success-ink transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                                                        >
                                                            <Check className="w-4 h-4" />
                                                        </button>
                                                    )}
                                                    <button type="button"
                                                        onClick={(e) => handleDeletePath(e, path.id)}
                                                        title="Delete learning path"
                                                        aria-label="Delete learning path"
                                                        className="p-1.5 rounded-card bg-error/10 hov-danger border border-error/20 text-error-ink hover:text-error-ink transition-colors"
                                                    >
                                                        <Trash2 className="w-4 h-4" />
                                                    </button>
                                                </div>
                                            </div>
                                        </div>
                                        <ProgressBar
                                            value={roundedProgress}
                                            label={`Learning Path #${path.id} progress`}
                                            className="bg-surface-sunken h-1.5 w-full"
                                            barClassName={`h-1.5 transition-all duration-500 ${path.status === 'completed' ? 'bg-success' : 'bg-primary-500'}`}
                                        />
                                    </div>
                                )
                            })}
                        </div>
                    )}
                </>
            )}

            {/* Trash recovery section */}
            {!loadError && deletedPaths.length > 0 && (
                <div className="mt-16 pt-8 border-t border-hairline">
                    <h2 className="app-section-title mb-6 flex items-center gap-2">
                        <Trash2 className="text-error-ink" size={22} />
                        Trash & Recovery (Soft Deleted)
                    </h2>
                    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                        {deletedPaths.map((path) => {
                            const deletedAt = path.deleted_at ? new Date(path.deleted_at) : null
                            const remainingDays = deletedAt && !Number.isNaN(deletedAt.getTime())
                                ? Math.max(0, Math.ceil(
                                    (deletedAt.getTime() + (30 * 24 * 60 * 60 * 1000) - Date.now())
                                    / (1000 * 60 * 60 * 24)
                                  ))
                                : null
                            const trashedTitle = getLearningPathTitle(path)

                            return (
                                <div
                                    key={path.id}
                                    className="rounded-panel border border-dashed border-hairline-strong bg-surface-sunken p-6 relative flex flex-col justify-between"
                                >
                                    <div>
                                        <h3 className="text-caption font-bold text-ink mb-1">{trashedTitle}</h3>
                                        <p className="text-caption text-error-ink font-semibold mb-4 flex items-center gap-1.5">
                                            <Clock className="w-3.5 h-3.5" />
                                            {remainingDays === null
                                                ? 'No deletion date recorded; kept until the next cleanup'
                                                : `Will be permanently deleted in ${remainingDays} days`}
                                        </p>
                                    </div>
                                    <div className="flex gap-2 border-t border-hairline pt-4 mt-2">
                                        <button type="button"
                                            onClick={(e) => handleRestorePath(e, path.id)}
                                            disabled={pendingPathIds.has(path.id)}
                                            aria-busy={pendingPathIds.has(path.id)}
                                            className="app-btn-secondary app-btn-sm flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
                                        >
                                            <RotateCcw className="w-3.5 h-3.5" />
                                            Restore Pathway
                                        </button>
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                </div>
            )}
            <ConfirmDialog
                isOpen={!!deleteTarget}
                title="Delete this learning path?"
                message={(
                    <>
                        It will be permanently deleted in 30 days. You can restore it from the Trash section at any time before then.
                        {deleteError && (
                            <span role="alert" className="mt-3 block font-semibold text-error-ink">
                                {deleteError}
                            </span>
                        )}
                    </>
                )}
                confirmLabel="Delete"
                destructive
                loading={deleting}
                onConfirm={performDeletePath}
                onClose={() => !deleting && setDeleteTarget(null)}
            />
            <CreateLearningPathDrawer
                isOpen={createDrawerOpen}
                onClose={() => setCreateDrawerOpen(false)}
                applicantId={applicantId}
            />
            <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
        </div>
    )
}

export default MyLearningPathsPage
