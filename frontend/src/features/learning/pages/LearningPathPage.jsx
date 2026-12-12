import { useState, useEffect, useRef, useCallback } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import api from '../../../shared/api/api'
import { BookOpen, ExternalLink, Video, Target, Check, AlertTriangle } from 'lucide-react'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import Modal from '../../../shared/components/Modal'
import { getApiError } from '../../../shared/utils/apiError'

const LearningPathPage = () => {
  const { pathId } = useParams()
  const navigate = useNavigate()
  const [learningPath, setLearningPath] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  // A 404 is a missing record, not an unreadable one: it renders its own
  // screen and owns no Retry.
  const [notFound, setNotFound] = useState(false)
  const [completing, setCompleting] = useState(false)
  const [activeLightboxVideo, setActiveLightboxVideo] = useState(null)
  // Refs guard against a second click landing before the disabled state renders.
  const completingRef = useRef(false)
  const toast = useToast()

  const fetchLearningPath = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    setNotFound(false)
    try {
      const response = await api.get(`/api/learning-paths/${pathId}`)
      setLearningPath(response.data)
    } catch (error) {
      console.error('Error fetching learning path:', error)
      // One channel: the inline card below. A toast here used to be unmounted by
      // the redirect that followed, and bouncing to /dashboard/interview showed
      // an unrelated "No sessions completed yet" screen. A failed read is not
      // an empty path, so it must never fall through to the empty-state card.
      // A deleted or unknown path is gone rather than unreadable: it gets the
      // not-found screen, which has no Retry because a 404 can only repeat.
      if (error?.response?.status === 404) {
        setNotFound(true)
      } else {
        setLoadError(getApiError(error, 'Unable to load this learning path'))
      }
    } finally {
      setLoading(false)
    }
  }, [pathId])

  useEffect(() => {
    fetchLearningPath()
  }, [fetchLearningPath])

  const handleMarkCompleted = async () => {
    if (completingRef.current) return
    completingRef.current = true
    setCompleting(true)
    try {
      const response = await api.post(`/api/learning-paths/${pathId}/complete`)
      setLearningPath(response.data)
      toast.success("Congratulations! Learning path marked as completed.")
    } catch (error) {
      console.error('Error completing learning path:', error)
      toast.error('Failed to mark learning path as completed.')
    } finally {
      completingRef.current = false
      setCompleting(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-pill h-16 w-16 border-b-2 border-primary-500"></div>
      </div>
    )
  }

  if (notFound) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center px-4 text-ink font-body">
        <div className="w-full max-w-md rounded-panel border border-hairline bg-surface-raised p-6 shadow-soft-sm">
          <h1 className="font-display text-title text-ink">Learning path not found</h1>
          <p className="mt-2 text-caption text-ink-muted">
            This learning path is no longer available — it may have been deleted.
          </p>
          <button
            type="button"
            onClick={() => navigate('/dashboard/learning-paths')}
            className="app-btn-primary app-btn-sm mt-5"
          >
            Back to learning paths
          </button>
        </div>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center px-4 text-ink font-body">
        <div
          role="alert"
          className="w-full max-w-md rounded-panel border border-red-200 bg-red-50 p-6 text-red-700 shadow-soft-sm dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <h1 className="font-display text-title text-ink">This learning path could not be loaded</h1>
              <p className="mt-2 text-caption">{loadError}</p>
            </div>
          </div>
          <div className="mt-5 flex flex-wrap gap-3">
            <button type="button" onClick={fetchLearningPath} className="app-btn-primary app-btn-sm">
              Retry
            </button>
            <button
              type="button"
              onClick={() => navigate('/dashboard/learning-paths')}
              className="app-btn-secondary app-btn-sm"
            >
              Back to learning paths
            </button>
          </div>
        </div>
      </div>
    )
  }

  const colors = [
    { circle: 'bg-purple-500', text: 'text-purple-700' },
    { circle: 'bg-blue-500', text: 'text-blue-700' },
    { circle: 'bg-teal-500', text: 'text-teal-700' },
    { circle: 'bg-pink-500', text: 'text-pink-700' },
    { circle: 'bg-red-500', text: 'text-red-700' },
    { circle: 'bg-amber-500', text: 'text-amber-700' }
  ]

  // A paid path can still be a template when AI generation was unavailable.
  // The backend reports that through `generation_source`; an absent field
  // (older rows) keeps the historical presentation. Never market a known
  // fallback as a personalized AI roadmap.
  const TEMPLATE_FALLBACK_SOURCES = new Set(['template_fallback', 'template'])
  const isTemplateFallback = TEMPLATE_FALLBACK_SOURCES.has(learningPath?.generation_source)

  // Interview-generated paths persist the paid week-by-week roadmap in
  // `topics_outline` (backend/app/learning/generator.py maps the generated
  // `roadmap_stages` onto that column), and the payload may expose
  // `roadmap_stages` directly. Both hold stage objects: week, skill_focus,
  // action, why_recommended.
  const roadmapSource =
    Array.isArray(learningPath?.roadmap_stages) && learningPath.roadmap_stages.length > 0
      ? learningPath.roadmap_stages
      : (Array.isArray(learningPath?.topics_outline) ? learningPath.topics_outline : [])

  const isRoadmapStage = (entry) => Boolean(
    entry && (entry.week || entry.skill_focus || entry.action || entry.why_recommended)
  )

  // Real week-by-week stages are the source of truth for pacing; a generic
  // "2-4 weeks per module" rule must not be shown alongside them.
  const hasGeneratedStages = roadmapSource.some(isRoadmapStage)

  const roadmapItems = roadmapSource.flatMap((entry, index) => {
    if (!entry) return []

    if (isRoadmapStage(entry)) {
      return [{
        type: 'milestone',
        week: entry.week || `Week ${index + 1}`,
        title: entry.skill_focus || entry.action || `Week ${index + 1}`,
        description: entry.action || '',
        whyRecommended: entry.why_recommended || '',
        whatItAchieves: entry.what_it_achieves || ''
      }]
    }

    // Older paths stored a topic tree (topic + subtopics) instead of stages.
    const topicItems = []

    if (entry.topic) {
      topicItems.push({
        type: 'topic',
        title: entry.topic,
        description: entry.why_it_matters || 'Core area to strengthen'
      })
    }

    ;(entry.subtopics || []).forEach((subtopic) => {
      if (!subtopic?.title) return
      topicItems.push({
        type: 'topic',
        title: subtopic.title,
        description: subtopic.details || entry.topic || 'Subtopic to review'
      })
    })

    return topicItems
  })

  // Combine all items into one learning pathway. Nothing is sliced here: the
  // whole roadmap is the content the user paid credits for.
  const allItems = [
    ...roadmapItems,
    ...(learningPath?.recommended_courses || []).map(course => ({
      ...course,
      type: 'course',
      title: course.title,
      description: course.focus_skills?.join(', ') || ''
    })),
    ...(learningPath?.recommended_projects || []).map(project => ({
      ...project,
      type: 'project',
      title: project.title,
      description: project.description || ''
    })),
    ...(learningPath?.practice_problems || []).map(problem => ({
      ...problem,
      type: 'practice',
      title: problem.title,
      description: problem.practice_focus
        ? `${problem.platform} - ${problem.difficulty}. ${problem.practice_focus}`
        : `${problem.platform} - ${problem.difficulty}`
    })),
  ]

  // `skill_gaps` is the skill -> level map. Older rows carried soft-delete and
  // session bookkeeping in the same JSON; the backend normaliser strips it, and this
  // guard keeps a legacy row from rendering "is_deleted: true" as a skill.
  const LEGACY_BOOKKEEPING_KEYS = new Set(['is_deleted', 'deleted_at', 'session_id'])
  const skillGapEntries = Object.entries(learningPath?.skill_gaps || {}).filter(
    ([skill]) => !LEGACY_BOOKKEEPING_KEYS.has(skill)
  )

  const fallbackItems = skillGapEntries.slice(0, 6).map(([skill, level]) => ({
    type: 'topic',
    title: skill,
    description: `${level} priority area`
  }))

  const displayItems = allItems.length > 0 ? allItems : fallbackItems

  return (
    <div className="min-h-screen bg-canvas text-ink font-body py-12 px-4">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <div className="mb-12">
          <button type="button"
            onClick={() => navigate(-1)}
            className="text-ink-muted hover:text-ink mb-4 flex items-center text-caption font-medium transition-colors"
          >
            ← Go Back
          </button>
          <p className="eyebrow mb-2">Learning</p>
          <h1 className="app-page-title flex items-center gap-3 mb-2">
            <BookOpen className="text-primary-600 dark:text-primary-400" size={32} />
            Learning Pathway
          </h1>
          <p className="app-page-subtitle">
            Follow this structured learning path to build skills and close knowledge gaps
          </p>
        </div>

        {/* Provenance: a paid path can still be a template. Say so explicitly
            instead of implying an AI-generated, personalized roadmap. */}
        {isTemplateFallback && (
          <div
            role="status"
            className="mb-8 rounded-card border border-warning/30 bg-warning/10 px-5 py-4 text-caption text-ink"
          >
            <p className="font-semibold text-ink">
              Template used — AI generation unavailable.
            </p>
            <p className="mt-1 text-ink-muted">
              This path follows a generic template. The stages below are the ones saved with your
              path.
            </p>
          </div>
        )}

        {/* Main Learning Pathway */}
        <div className="surface-card p-8 md:p-12 mb-12">
          <h2 className="app-section-title mb-12 text-center">
            {isTemplateFallback ? 'Learning Journey' : 'Your Personalized Learning Journey'}
          </h2>
          {Array.isArray(learningPath?.recommended_courses) &&
            learningPath.recommended_courses.length === 0 && (
              <p
                role="status"
                className="mb-8 rounded-card border border-hairline bg-surface-sunken px-4 py-3 text-center text-caption text-ink-muted"
              >
                No videos available for this path.
              </p>
            )}

          <div className="relative">
            {/* SVG for connecting lines */}
            <svg className="absolute inset-0 w-full h-full" style={{ pointerEvents: 'none' }}>
              <defs>
                <marker id="arrowhead" markerWidth="10" markerHeight="10" refX="9" refY="3" orient="auto">
                  <polygon points="0 0, 10 3, 0 6" className="fill-hairline-strong" />
                </marker>
              </defs>
              {/* Connecting paths between items */}
              {allItems.length > 1 && (
                <>
                  {/* Top row connections */}
                  {allItems.length > 1 && (
                    <line x1="25%" y1="200" x2="75%" y2="200" className="stroke-hairline-strong" strokeWidth="3" markerEnd="url(#arrowhead)" />
                  )}
                  {/* Middle connections */}
                  {allItems.length > 3 && (
                    <>
                      <line x1="75%" y1="200" x2="75%" y2="400" className="stroke-hairline-strong" strokeWidth="3" markerEnd="url(#arrowhead)" />
                      <line x1="75%" y1="400" x2="25%" y2="400" className="stroke-hairline-strong" strokeWidth="3" markerEnd="url(#arrowhead)" />
                    </>
                  )}
                  {/* Bottom connections */}
                  {allItems.length > 5 && (
                    <>
                      <line x1="25%" y1="400" x2="25%" y2="600" className="stroke-hairline-strong" strokeWidth="3" markerEnd="url(#arrowhead)" />
                      <line x1="25%" y1="600" x2="75%" y2="600" className="stroke-hairline-strong" strokeWidth="3" markerEnd="url(#arrowhead)" />
                    </>
                  )}
                </>
              )}
            </svg>

            {/* Items Grid */}
            {displayItems.length > 0 ? (
              <div className="relative z-10 grid grid-cols-3 gap-12" style={{ minHeight: displayItems.length > 3 ? '700px' : '300px' }}>
                {displayItems.map((item, idx) => {
                  const colorScheme = colors[idx % colors.length]
                  const row = Math.floor(idx / 3)

                  return (
                    <div key={idx} className={`flex flex-col items-center ${row > 0 ? 'mt-32' : ''}`}>
                      <div className={`${colorScheme.circle} text-white rounded-pill w-20 h-20 flex items-center justify-center text-title-lg font-bold mb-4 shadow-soft-sm`}>
                        {String(idx + 1).padStart(2, '0')}
                      </div>

                      <div className="rounded-card border border-hairline bg-surface-sunken p-6 text-center max-w-xs w-full">
                        <h3 className={`${colorScheme.text} font-bold text-overline uppercase tracking-wide mb-2`}>
                          {item.type === 'milestone'
                            ? (item.week || 'Milestone')
                            : item.type === 'course' ? 'Learn' : item.type === 'project' ? 'Build' : item.type === 'practice' ? 'Practice' : 'Review'}
                        </h3>
                        <h4 className="text-ink font-bold text-body mb-2 line-clamp-2">
                          {item.title}
                        </h4>
                        {item.description && (
                          <p className={`text-ink-muted text-caption mb-4 ${item.type === 'milestone' ? '' : 'line-clamp-2'}`}>
                            {item.description}
                          </p>
                        )}
                        {item.whyRecommended && (
                          <p className="mb-4 rounded-card border border-hairline bg-surface-raised px-3 py-2 text-left text-caption text-ink-muted">
                            <span className="font-semibold text-ink">Why recommended: </span>
                            {item.whyRecommended}
                          </p>
                        )}
                        {item.whatItAchieves && (
                          <p className="mb-4 rounded-card border border-hairline bg-surface-raised px-3 py-2 text-left text-caption text-ink-muted">
                            <span className="font-semibold text-ink">What it achieves: </span>
                            {item.whatItAchieves}
                          </p>
                        )}

                        {/* YouTube Player or Thumbnail Preview */}
                        {item.type === 'course' && item.video_id && (
                          <div className="mb-4">
                            <button
                              type="button"
                              aria-label={`Play ${item.title}`}
                              className="relative group/thumb cursor-pointer overflow-hidden rounded-card border border-hairline shadow-soft-xs block w-full"
                              onClick={() => setActiveLightboxVideo(item)}
                            >
                              {(item.thumbnail_url || item.thumbnail) ? (
                                <img
                                  src={item.thumbnail_url || item.thumbnail}
                                  alt={item.title}
                                  loading="lazy"
                                  decoding="async"
                                  width="480"
                                  height="360"
                                  className="w-full h-40 object-cover group-hover/thumb:scale-105 transition-transform duration-300"
                                />
                              ) : (
                                <div
                                  aria-hidden="true"
                                  className="flex h-40 w-full items-center justify-center bg-gradient-to-br from-surface-sunken via-surface-raised to-surface-sunken text-ink-subtle"
                                >
                                  <Video size={40} />
                                </div>
                              )}
                              <div className="absolute inset-0 flex items-center justify-center bg-black/40 group-hover/thumb:bg-black/50 transition-colors">
                                <div className="bg-surface-overlay text-primary-600 dark:text-primary-400 rounded-pill p-3 shadow-soft group-hover/thumb:scale-110 transition-transform">
                                  <Video size={24} className="fill-current" aria-hidden="true" />
                                </div>
                              </div>
                            </button>
                          </div>
                        )}

                        {item.type === 'milestone' ? null : item.type === 'course' ? (
                          item.video_id ? (
                            <button
                              type="button"
                              onClick={() => setActiveLightboxVideo(item)}
                              className={`inline-flex items-center px-4 py-2 ${colorScheme.circle} text-white rounded-card text-caption font-medium hover:shadow-soft transition-all w-full justify-center`}
                            >
                              Play Video
                              <Video size={14} className="ml-2" aria-hidden="true" />
                            </button>
                          ) : null
                        ) : item.url ? (
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={`inline-flex items-center px-4 py-2 ${colorScheme.circle} text-white rounded-card text-caption font-medium hover:shadow-soft transition-shadow w-full justify-center`}
                          >
                            {item.type === 'project' ? 'View Project' : 'Solve Problem'}
                            <ExternalLink size={14} className="ml-2" aria-hidden="true" />
                          </a>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="relative z-10 rounded-panel border border-dashed border-hairline-strong bg-surface-sunken px-6 py-16 text-center">
                <BookOpen className="mx-auto mb-4 text-ink-subtle" size={32} />
                <h3 className="text-title text-ink mb-2">Your learning path is ready</h3>
                <p className="mx-auto max-w-2xl text-body text-ink-muted">
                  The path was generated, but no course, project, or practice items were returned yet.
                  Use the focus areas below to continue manually.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Focus Areas */}
        {skillGapEntries.length > 0 && (
          <div className="surface-card p-8 mb-12">
            <h2 className="app-section-title mb-6 flex items-center gap-3">
              <Target size={28} className="text-warning" />
              Key Focus Areas
            </h2>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
              {skillGapEntries.map(([skill, level]) => (
                <div key={skill} className="rounded-card border border-hairline bg-surface-sunken p-4 text-center">
                  <p className="text-ink font-semibold capitalize">{skill}</p>
                  <p className="text-caption text-warning mt-1 capitalize">{level}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Progress Tips */}
        <div className="rounded-panel border border-success/20 bg-success/10 p-8">
          <h3 className="text-title text-ink mb-4">📚 Learning Tips</h3>
          <ul className="space-y-3 text-body text-ink-muted">
            <li className="flex items-start">
              <span className="text-success font-bold mr-3">→</span>
              <span>Follow the pathway in order. Each step builds on the previous one</span>
            </li>
            <li className="flex items-start">
              <span className="text-success font-bold mr-3">→</span>
              <span>Complete courses first, then build projects to apply what you've learned</span>
            </li>
            <li className="flex items-start">
              <span className="text-success font-bold mr-3">→</span>
              <span>Use practice problems to test your knowledge and identify weak areas</span>
            </li>
            {!hasGeneratedStages && (
              <li className="flex items-start">
                <span className="text-success font-bold mr-3">→</span>
                <span>Spend 2-4 weeks on each module before moving to the next</span>
              </li>
            )}
          </ul>
        </div>

        {/* Action Buttons */}
        <div className="mt-12 flex gap-4 justify-center">
          <button type="button"
            onClick={() => navigate('/dashboard')}
            className="app-btn-primary"
          >
            Back to Dashboard
          </button>
          {learningPath?.status !== 'completed' && (
            <button type="button"
              onClick={handleMarkCompleted}
              disabled={completing}
              aria-busy={completing}
              className="app-btn-primary flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Check size={18} className="shrink-0" aria-hidden="true" />
              <span>Mark Finished</span>
            </button>
          )}
          <button type="button"
            onClick={() => navigate('/jobs')}
            className="app-btn-secondary"
          >
            Explore More Opportunities
          </button>
        </div>
        {/* Full Screen Theater Lightbox — native <dialog> via the shared Modal. */}
        <Modal
          isOpen={Boolean(activeLightboxVideo)}
          onClose={() => setActiveLightboxVideo(null)}
          size="xl"
          title={activeLightboxVideo?.title}
        >
          {activeLightboxVideo && (
            <div className="aspect-video w-full overflow-hidden rounded-card border border-hairline bg-black">
              <iframe
                src={`https://www.youtube.com/embed/${activeLightboxVideo.video_id}?autoplay=1`}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                allowFullScreen
                title={activeLightboxVideo.title}
                className="w-full h-full border-0"
              />
            </div>
          )}
        </Modal>
        <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
      </div>
    </div>
  )
}

export default LearningPathPage
