import { useState, useEffect, useRef } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { BookOpen, Calendar, Target, Clock, Check, Trash2, RotateCcw } from 'lucide-react'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import ProgressBar from '../../../shared/components/ProgressBar'
import { getApiError } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'

const MyLearningPathsPage = () => {
    const navigate = useNavigate()
    const [paths, setPaths] = useState([])
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState('')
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
    const toast = useToast()

    useEffect(() => {
        fetchPaths()
    }, [])

    const fetchPaths = async () => {
        setLoading(true)
        setLoadError('')
        try {
            let applicantId = secureStorage.getItem('db_applicant_id')

            if (!applicantId) {
                try {
                    const profileRes = await api.get('/api/student/applicant')
                    if (profileRes.data && profileRes.data.id) {
                        applicantId = profileRes.data.id
                        secureStorage.setItem('db_applicant_id', String(applicantId))
                    }
                } catch (e) {
                    logApiFailure("Profile fetch failed", e)
                    // A failed profile read would otherwise fall through to the
                    // "no learning paths" empty state, which would be a lie.
                    setLoadError(getApiError(e, 'Unable to load your learning paths'))
                    return
                }
            }

            if (!applicantId) {
                setLoadError('Your applicant profile could not be found, so your learning paths could not be loaded.')
                return
            }
            const response = await api.get(`/api/learning-paths/applicant/${applicantId}`)
            setPaths(Array.isArray(response.data) ? response.data : [])
        } catch (error) {
            logApiFailure('Error fetching paths:', error)
            setLoadError(getApiError(error, 'Unable to load your learning paths'))
        } finally {
            setLoading(false)
        }
    }

    const handleMarkCompleted = async (e, pathId) => {
        e.stopPropagation()
        if (pendingPathRef.current.has(pathId)) return
        pendingPathRef.current.add(pathId)
        setPendingPathIds(new Set(pendingPathRef.current))
        try {
            await api.post(`/api/learning-paths/${pathId}/complete`)
            toast.success('Learning path marked as completed!')
            fetchPaths()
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
        deleteInFlightRef.current = true
        setDeleting(true)
        setDeleteError('')
        try {
            await api.post(`/api/learning-paths/${deleteTarget}/delete`)
            toast.success('Learning path moved to Trash.')
            fetchPaths()
            setDeleteTarget(null)
        } catch (err) {
            logApiFailure('Failed to delete path:', err)
            // Keep the dialog open: closing it would hide the only error surface
            // a top-layer dialog leaves available.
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
            await api.post(`/api/learning-paths/${pathId}/restore`)
            toast.success('Learning path successfully restored!')
            fetchPaths()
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
            <div className="flex items-center justify-center min-h-screen">
                <div className="animate-spin rounded-pill h-16 w-16 border-b-2 border-primary-500"></div>
            </div>
        )
    }

    // Soft-delete bookkeeping is on the row (top-level), not inside `skill_gaps`:
    // `skill_gaps` is the skill -> level map the card renders.
    const activePaths = paths.filter(p => !p.is_deleted)
    const deletedPaths = paths.filter(p => p.is_deleted)

    return (
        <div className="max-w-6xl mx-auto px-4 py-8">
            <div className="flex items-center justify-between mb-8 border-b border-hairline pb-6">
                <div>
                    <p className="eyebrow mb-2">Learning</p>
                    <h1 className="app-page-title flex items-center gap-3">
                        <BookOpen className="text-primary-600 dark:text-primary-400" size={28} />
                        My Learning Paths
                    </h1>
                    <p className="app-page-subtitle">
                        Track your personalized learning progress from past mock practices
                    </p>
                </div>
            </div>

            {loadError ? (
                <ErrorNotice
                    title="Could not load your learning paths"
                    message={loadError}
                    onRetry={fetchPaths}
                />
            ) : activePaths.length === 0 ? (
                <div className="surface-card border-dashed p-12 text-center">
                    <Target className="w-16 h-16 text-ink-subtle mx-auto mb-4" />
                    <h3 className="text-title text-ink mb-2">No Active Learning Paths Yet</h3>
                    <p className="text-body text-ink-muted mb-6 max-w-md mx-auto">
                        Complete mock practices to compile structured skill gap analyses and interactive roadmaps.
                    </p>
                    <button type="button"
                        onClick={() => navigate('/dashboard/interview')}
                        className="app-btn-primary"
                    >
                        Start Interview Practice
                    </button>
                </div>
            ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                    {activePaths.map((path) => (
                        <div
                            key={path.id}
                            className="surface-card surface-card-interactive overflow-hidden group flex h-full flex-col justify-between"
                        >
                            <div className="p-6">
                                <div className="flex justify-between items-center mb-4">
                                    <span className={`px-2.5 py-0.5 rounded-pill text-caption font-bold border ${
                                        path.status === 'completed'
                                            ? 'bg-success/10 border-success/25 text-success-ink'
                                            : 'bg-primary-500/10 border-primary-500/25 text-primary-700 dark:text-primary-300'
                                    }`}>
                                        {path.status === 'completed' ? 'Completed' : 'Active'}
                                    </span>
                                    <span className="text-caption text-ink-subtle flex items-center">
                                        <Calendar className="w-3 h-3 mr-1" />
                                        {new Date(path.created_at).toLocaleDateString()}
                                    </span>
                                </div>

                                <h3 className="text-title text-ink mb-2 group-hover:text-primary-700 dark:group-hover:text-primary-300 transition-colors">
                                    <Link
                                        to={`/dashboard/learning-path/${path.id}`}
                                        className="hover:underline underline-offset-2"
                                    >
                                        Learning Path #{path.id}
                                    </Link>
                                </h3>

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
                                    <div className="flex items-center text-caption text-ink-muted font-medium">
                                        <Clock className="w-4 h-4 mr-1.5 text-ink-subtle" />
                                        {path.progress_percentage || 0}% Complete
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
                                value={path.progress_percentage || 0}
                                label={`Learning Path #${path.id} progress`}
                                className="bg-surface-sunken h-1 w-full"
                                barClassName={`h-1 transition-all duration-500 ${path.status === 'completed' ? 'bg-success' : 'bg-primary-500'}`}
                            />
                        </div>
                    ))}
                </div>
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
                            // Countdown from the row's `deleted_at`, not from JSON. A
                            // legacy row whose stored date was unreadable keeps a NULL
                            // column (the backend keeps the row); say so instead of
                            // rendering "NaN days".
                            const deletedAt = path.deleted_at ? new Date(path.deleted_at) : null
                            const remainingDays = deletedAt && !Number.isNaN(deletedAt.getTime())
                                ? Math.max(0, Math.ceil(
                                    (deletedAt.getTime() + (30 * 24 * 60 * 60 * 1000) - Date.now())
                                    / (1000 * 60 * 60 * 24)
                                  ))
                                : null
                            
                            return (
                                <div 
                                    key={path.id} 
                                    className="rounded-panel border border-dashed border-hairline-strong bg-surface-sunken p-6 relative flex flex-col justify-between"
                                >
                                    <div>
                                        <h3 className="text-caption font-bold text-ink-subtle mb-1">Learning Path #{path.id}</h3>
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
            <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
        </div>
    )
}

export default MyLearningPathsPage
