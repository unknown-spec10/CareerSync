import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useBlocker, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { FileText, Sparkles } from 'lucide-react'
import api from '../../../shared/api/api'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import { getApiError } from '../../../shared/utils/apiError'
import { useToast } from '../../../shared/hooks/useToast'
import { useStickyScrollPadding } from '../../../shared/hooks/useStickyScrollPadding'
import { CACHE_KEYS, invalidate } from '../../../shared/hooks/useCachedQuery'
import { ToastContainer } from '../../../shared/components/Toast'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import FileUploadButton from '../../../shared/components/FileUploadButton'
import Heading from '../../../shared/components/Heading'
import {
  extractEducationCgpa,
  getProfileCompletionBreakdown,
} from '../utils/profileCompletion'
import {
  buildProfileEditSnapshot,
  formatSectionList,
  getModifiedProfileSections,
  getPopulatedTemplateSections,
  normalizeJobPreferences,
} from '../utils/profileDraft'
import { STARTER_ROLE_TEMPLATES } from '../utils/resumeTemplates'
import { useProfileOverview } from '../hooks/useProfileOverview'
import { useResumeLibrary } from '../hooks/useResumeLibrary'
import { useScorecard } from '../hooks/useScorecard'
import { usePreviewToken } from '../hooks/usePreviewToken'
import ProfileHeader from '../components/ProfileHeader'
import ProfileSidebar from '../components/ProfileSidebar'
import PersonalSection from '../components/PersonalSection'
import JobPreferencesSection from '../components/JobPreferencesSection'
import EducationSection from '../components/EducationSection'
import ExperienceSection from '../components/ExperienceSection'
import ResumeSection from '../components/ResumeSection'
import SkillsSection from '../components/SkillsSection'
import SecuritySection from '../components/SecuritySection'

const ResumeBuilderModal = lazy(() => import('../components/ResumeBuilderModal'))
const ResumeUploadModal = lazy(() => import('../../../shared/components/ResumeUploadModal'))

const extractSkillNames = (skillsList) =>
  Array.isArray(skillsList)
    ? skillsList
      .map((skill) => (typeof skill === 'string' ? skill : skill?.name))
      .filter(Boolean)
    : []

/**
 * My Profile — composition and global edit draft coordination.
 *
 * Data comes from `useProfileOverview` (identity, parsed resume,
 * scorecard job list), `useResumeUpload` (upload + parse poll),
 * `useScorecard` (job-keyed ATS grade) and `usePreviewToken` (preview token,
 * toggle, download).
 */
export default function StudentProfile() {
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const toast = useToast()

  const [editing, setEditing] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [selectedJobId, setSelectedJobId] = useState('')
  const [draftSections, setDraftSections] = useState(null)
  const [editSnapshot, setEditSnapshot] = useState(null)
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false)
  const [pendingTemplate, setPendingTemplate] = useState(null)
  const [showUploadModal, setShowUploadModal] = useState(false)
  const [showBuilderModal, setShowBuilderModal] = useState(false)
  const [importingLinkedIn, setImportingLinkedIn] = useState(false)
  const [resumeRevision, setResumeRevision] = useState(0)
  const [pendingAnchor, setPendingAnchor] = useState(null)

  const scorecardHeadingRef = useRef(null)
  const scrolledForHashRef = useRef(false)
  const focusedHeadingRef = useRef(false)
  const editBarRef = useRef(null)

  useStickyScrollPadding(editBarRef, { edge: 'bottom', enabled: editing })

  // Synchronous navigation-blocker bypass: set right before committing a save
  // or confirmed discard so post-save/post-discard navigation is never blocked
  // before React flushes the next render.
  const bypassBlockerRef = useRef(false)
  const initialEditAppliedRef = useRef(false)

  // Synchronous in-flight guard: the state below drives the disabled UI, but a
  // ref is what stops a second submit that arrives before React re-renders.
  const savingProfileRef = useRef(false)

  const overview = useProfileOverview({ editing })
  const {
    profile,
    accountActive,
    userEmail,
    pendingEmail,
    isVerified,
    hasPassword,
    loginMethod,
    googleLinked,
    resumeData,
    recommendations,
    hasParsedResume,
    hasResumeFile,
  } = overview.data
  const { loading, loadingResumeData, error, refreshProfile } = overview

  const autoEditRequested =
    searchParams.get('setup') === 'manual' || searchParams.get('edit') === 'true'
  const requestedTemplateId = searchParams.get('template')

  const serverSkills = useMemo(() => {
    const parsedSkills = extractSkillNames(resumeData?.skills)
    return parsedSkills.length > 0 ? parsedSkills : extractSkillNames(profile.skills)
  }, [resumeData?.skills, profile.skills])
  const serverEducation = useMemo(
    () => (Array.isArray(resumeData?.education) ? resumeData.education : []),
    [resumeData?.education]
  )
  const serverExperience = useMemo(
    () => (Array.isArray(resumeData?.experience) ? resumeData.experience : []),
    [resumeData?.experience]
  )
  const serverProjects = useMemo(
    () => (Array.isArray(resumeData?.projects) ? resumeData.projects : []),
    [resumeData?.projects]
  )
  const serverCertifications = useMemo(
    () => (Array.isArray(resumeData?.certifications) ? resumeData.certifications : []),
    [resumeData?.certifications]
  )
  const serverSummary = resumeData?.summary || ''
  const serverJobPreferences = useMemo(
    () => normalizeJobPreferences(resumeData?.job_preferences),
    [resumeData?.job_preferences]
  )

  const startEditing = useCallback(
    (starterTemplateId = null) => {
      bypassBlockerRef.current = false
      const snapshot = buildProfileEditSnapshot(profile, {
        skills: serverSkills,
        education: serverEducation,
        experience: serverExperience,
        summary: serverSummary,
        job_preferences: serverJobPreferences,
      })
      setEditSnapshot(snapshot)
      const starter = starterTemplateId
        ? STARTER_ROLE_TEMPLATES.find((t) => t.id === starterTemplateId)
        : null
      setDraftSections({
        skills: starter ? [...starter.skills] : [...serverSkills],
        education: starter
          ? starter.education.map((item) => ({ ...item }))
          : serverEducation.map((item) => ({ ...item })),
        experience: starter
          ? starter.experience.map((item) => ({ ...item }))
          : serverExperience.map((item) => ({ ...item })),
        summary: starter ? starter.summary : serverSummary,
        job_preferences: normalizeJobPreferences(serverJobPreferences),
      })
      setEditing(true)
    },
    [
      profile,
      serverSkills,
      serverEducation,
      serverExperience,
      serverSummary,
      serverJobPreferences,
    ]
  )

  const commitStarterTemplate = (starter) => {
    if (!editing) {
      startEditing(starter.id)
    } else {
      setDraftSections((prev) => ({
        skills: [...starter.skills],
        education: starter.education.map((item) => ({ ...item })),
        experience: starter.experience.map((item) => ({ ...item })),
        summary: starter.summary,
        job_preferences: prev?.job_preferences ?? normalizeJobPreferences(serverJobPreferences),
      }))
    }
    toast.success(`Loaded "${starter.label}" starter template — customize and save your profile.`)
  }

  const applyStarterTemplate = (templateId) => {
    const starter = STARTER_ROLE_TEMPLATES.find((t) => t.id === templateId)
    if (!starter) return
    const currentSkills = editing && draftSections ? draftSections.skills : serverSkills
    const currentEducation = editing && draftSections ? draftSections.education : serverEducation
    const currentExperience = editing && draftSections ? draftSections.experience : serverExperience
    const currentSummary =
      editing && draftSections && draftSections.summary !== undefined
        ? draftSections.summary
        : serverSummary
    const populatedSections = getPopulatedTemplateSections({
      skills: currentSkills,
      education: currentEducation,
      experience: currentExperience,
      summary: currentSummary,
    })
    if (populatedSections.length > 0) {
      setPendingTemplate({ starter, populatedSections })
      return
    }
    commitStarterTemplate(starter)
  }

  const { refreshResume, refreshRecommendations } = overview

  useEffect(() => {
    if (!autoEditRequested || initialEditAppliedRef.current || loading || loadingResumeData) {
      return
    }
    initialEditAppliedRef.current = true
    startEditing(requestedTemplateId)
  }, [autoEditRequested, requestedTemplateId, loading, loadingResumeData, startEditing])

  const resumeLibrary = useResumeLibrary({
    enabled: !loading,
    onPrimaryChanged: useCallback(async () => {
      invalidate(CACHE_KEYS.studentProfile)
      invalidate(CACHE_KEYS.resumeScorecard)
      invalidate(CACHE_KEYS.dashboardRecommendations)
      await refreshResume({ reportError: false })
      setResumeRevision((rev) => rev + 1)
    }, [refreshResume]),
  })

  const refreshLibraryAfterUpload = useCallback(
    () => resumeLibrary.refresh({ silent: true }),
    [resumeLibrary]
  )

  const parseStatus = resumeData?.parse_status ?? null

  const openUploadModal = useCallback(() => {
    setShowUploadModal(true)
  }, [])

  const closeUploadModal = useCallback(() => {
    setShowUploadModal(false)
  }, [])

  const handleUploadComplete = useCallback(
    ({ libraryOnly }) => {
      if (libraryOnly) {
        toast.success('Resume added to your library. Your master profile was not modified.')
        return
      }
      setResumeRevision((rev) => rev + 1)
      toast.success('Resume uploaded and your master profile has been updated.')
    },
    [toast]
  )

  const handleRenameResume = async (uploadId, newLabel) => {
    const result = await resumeLibrary.renameResume(uploadId, newLabel)
    if (result.ok) {
      toast.success('Resume renamed')
      return true
    }
    toast.error(result.error)
    return false
  }

  const handleSetPrimaryResume = async (uploadId) => {
    const result = await resumeLibrary.setPrimaryResume(uploadId)
    if (result.ok) {
      toast.success('Primary resume updated')
    } else {
      toast.error(result.error)
    }
  }

  const handleDeleteResume = async (item) => {
    const result = await resumeLibrary.deleteResume(item.id)
    if (result.ok) {
      toast.success(
        result.data?.archived
          ? 'Resume archived from your library'
          : 'Resume deleted from your library'
      )
    } else {
      toast.error(result.error)
    }
  }

  const handleGenerateResume = async (payload) => {
    const result = await resumeLibrary.generateResume(payload)
    if (result.ok) {
      toast.success('ATS PDF resume generated and saved to your library')
      await overview.refreshResume({ reportError: false })
      setResumeRevision((rev) => rev + 1)
    }
    return result
  }

  const handleLinkedInImport = async (input) => {
    const fileInput = input?.target?.files ? input.target : null
    const file = fileInput ? fileInput.files[0] : input
    if (fileInput) fileInput.value = ''
    if (!file || importingLinkedIn) return

    setImportingLinkedIn(true)
    try {
      const formData = new FormData()
      formData.append('file', file)
      formData.append('generate_pdf', 'true')
      formData.append('template', 'classic')
      const response = await api.post('/api/student/resumes/import-linkedin', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      })
      const imported = response?.data
      if (imported?.profile) {
        overview.setResumeData(imported.profile)
      }
      invalidate(CACHE_KEYS.studentResumes)
      await Promise.all([
        overview.refreshProfile(),
        resumeLibrary.refresh({ silent: true }),
      ])
      bypassBlockerRef.current = true
      setEditSnapshot(null)
      setDraftSections(null)
      setEditing(false)
      setResumeRevision((rev) => rev + 1)
      toast.success('LinkedIn PDF imported into your profile!')
    } catch (err) {
      logApiFailure('Error importing LinkedIn PDF:', err)
      toast.error(getApiError(err, 'Failed to import LinkedIn PDF'))
    } finally {
      setImportingLinkedIn(false)
    }
  }

  // Start the general scorecard read on mount in parallel with the profile read
  // whenever no parse is in progress. `resumeRevision` stays stable across the
  // initial `null -> first loaded resumeData` transition and only increments
  // when a profile save or resume parse settles.
  const scorecard = useScorecard({
    enabled: true,
    jobId: selectedJobId,
    resumeToken: resumeRevision,
  })

  const isResumeHash = location.hash === '#resume'
  const isSecurityHash = location.hash === '#security'
  const isJobPreferencesHash = location.hash === '#job-preferences'
  const showBackToDashboard = isResumeHash || location.state?.from === '/student/dashboard'

  useEffect(() => {
    scrolledForHashRef.current = false
    focusedHeadingRef.current = false
  }, [location.hash, location.key])

  useEffect(() => {
    const hashTargetId = isResumeHash
      ? 'resume'
      : isSecurityHash
        ? 'security'
        : isJobPreferencesHash
          ? 'job-preferences'
          : null
    if (!hashTargetId || loading || scrolledForHashRef.current) return
    if (!isSecurityHash && loadingResumeData) return
    const targetSection = document.getElementById(hashTargetId)
    if (!targetSection) return
    scrolledForHashRef.current = true
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (typeof targetSection.scrollIntoView === 'function') {
      targetSection.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start',
      })
    }
  }, [isResumeHash, isSecurityHash, isJobPreferencesHash, loading, loadingResumeData])

  useEffect(() => {
    if (
      !isResumeHash ||
      loading ||
      loadingResumeData ||
      scorecard.loading ||
      !scorecard.data ||
      focusedHeadingRef.current
    ) {
      return
    }
    if (scorecardHeadingRef.current) {
      focusedHeadingRef.current = true
      scorecardHeadingRef.current.focus({ preventScroll: true })
    }
  }, [isResumeHash, loading, loadingResumeData, scorecard.loading, scorecard.data])

  const preview = usePreviewToken({
    enabled: (hasParsedResume && hasResumeFile) || resumeLibrary.resumes.length > 0,
    resumeToken: resumeRevision,
    filename: resumeData?.resume_filename,
  })

  const activeSkills = editing && draftSections ? draftSections.skills : serverSkills
  const activeEducation = editing && draftSections ? draftSections.education : serverEducation
  const activeExperience = editing && draftSections ? draftSections.experience : serverExperience
  const activeSummary =
    editing && draftSections && draftSections.summary !== undefined
      ? draftSections.summary
      : serverSummary
  const activeJobPreferences =
    editing && draftSections?.job_preferences
      ? draftSections.job_preferences
      : serverJobPreferences

  const dirtySections = useMemo(() => {
    if (!editing || !editSnapshot) return []
    return getModifiedProfileSections(editSnapshot, {
      personal: {
        full_name: profile.full_name,
        phone: profile.phone,
        location: profile.location,
      },
      job_preferences: activeJobPreferences,
      skills: activeSkills,
      education: activeEducation,
      experience: activeExperience,
      summary: activeSummary,
    })
  }, [
    editing,
    editSnapshot,
    profile.full_name,
    profile.phone,
    profile.location,
    activeJobPreferences,
    activeSkills,
    activeEducation,
    activeExperience,
    activeSummary,
  ])

  const isDirty = editing && dirtySections.length > 0

  useEffect(() => {
    if (!editing || !isDirty) return undefined
    const onBeforeUnload = (event) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [editing, isDirty])

  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (!editing || !isDirty || bypassBlockerRef.current) return false
    // Allow in-page hash anchor clicks (e.g. ProfileSidebar) and query-param
    // updates on the same route without triggering a leave confirmation.
    if (currentLocation.pathname === nextLocation.pathname) return false
    return true
  })

  const saveProfileDraft = async ({ openExportAfter = false } = {}) => {
    // Two clicks used to send two PATCHes; guard both synchronously (ref) and
    // visually (state).
    if (savingProfileRef.current) return false
    savingProfileRef.current = true
    setSavingProfile(true)
    const submitted = {
      full_name: profile.full_name,
      phone: profile.phone,
      location: profile.location,
    }
    const payload = {
      personal: {
        name: submitted.full_name,
        phone: submitted.phone,
        location: submitted.location,
      },
      job_preferences: {
        target_roles: activeJobPreferences.target_roles,
        preferred_locations: activeJobPreferences.preferred_locations,
        work_types: activeJobPreferences.work_types,
        experience_tiers: activeJobPreferences.experience_tiers,
        visa_sponsorship: Boolean(activeJobPreferences.visa_sponsorship),
        min_salary: activeJobPreferences.min_salary.trim() || null,
      },
      skills: activeSkills,
      education: activeEducation,
      experience: activeExperience,
      ...(activeSummary !== serverSummary ? { summary: activeSummary } : {}),
    }
    try {
      const response = await api.patch('/api/student/profile', payload)
      invalidate(CACHE_KEYS.studentApplicant)
      invalidate(CACHE_KEYS.studentProfile)
      invalidate(CACHE_KEYS.resumeScorecard)
      invalidate(CACHE_KEYS.dashboardRecommendations)
      toast.success('Profile updated successfully')
      bypassBlockerRef.current = true
      setEditSnapshot(null)
      setDraftSections(null)
      setEditing(false)
      setPendingAnchor(null)
      if (autoEditRequested) {
        setSearchParams({}, { replace: true })
      }

      const savedData = response?.data
      if (savedData && (savedData.applicant_id || Array.isArray(savedData.skills))) {
        overview.setResumeData(savedData)
      } else {
        try {
          await overview.refreshResume({ reportError: false })
        } catch (err) {
          // silent-ok: the PATCH already committed
        }
      }
      setResumeRevision((rev) => rev + 1)

      await overview.refreshProfile()
      overview.setProfile((prev) => ({
        ...prev,
        ...submitted,
        skills: activeSkills,
      }))

      const applicantKey =
        savedData?.applicant_id && typeof savedData.applicant_id === 'string'
          ? savedData.applicant_id
          : null

      if (savedData?.recommendations_refresh_needed === true && savedData?.id != null) {
        void api
          .post(`/api/applicant/${savedData.id}/generate-recommendations`)
          .catch((err) => {
            // silent-ok: profile save already committed; follow-up refresh is best-effort
            logApiFailure('Background recommendation refresh failed:', err)
          })
          .finally(() => {
            if (applicantKey) {
              overview.refreshRecommendations(applicantKey)
            }
          })
      } else if (applicantKey) {
        overview.refreshRecommendations(applicantKey)
      }
      if (openExportAfter) {
        setShowBuilderModal(true)
      }
      return true
    } catch (err) {
      logApiFailure('Error updating profile:', err)
      toast.error(getApiError(err, 'Failed to update profile'))
      return false
    } finally {
      savingProfileRef.current = false
      setSavingProfile(false)
    }
  }

  const handleUpdateProfile = async (e) => {
    e?.preventDefault?.()
    await saveProfileDraft({ openExportAfter: false })
  }

  const handleSaveAndExportPdf = async () => {
    await saveProfileDraft({ openExportAfter: true })
  }

  // Restore in-memory edits and leave edit mode without touching navigation.
  // Used both by the in-page Cancel/Discard flow and by the route-leaf
  // confirmation (where setSearchParams would compete with blocker.proceed()).
  const discardEdits = useCallback(() => {
    bypassBlockerRef.current = true
    if (editSnapshot?.personal) {
      overview.setProfile((prev) => ({ ...prev, ...editSnapshot.personal }))
    }
    setEditSnapshot(null)
    setDraftSections(null)
    setEditing(false)
    setPendingAnchor(null)
  }, [editSnapshot, overview])

  const discardEditsAndExit = useCallback(() => {
    discardEdits()
    if (autoEditRequested) {
      setSearchParams({}, { replace: true })
    }
  }, [discardEdits, autoEditRequested, setSearchParams])

  // Edit starts a draft; Cancel discards immediately when clean or opens a
  // confirmation dialog when one or more sections have unsaved changes.
  const toggleEditing = () => {
    if (!editing) {
      startEditing()
      return
    }
    if (isDirty) {
      setDiscardDialogOpen(true)
      return
    }
    discardEditsAndExit()
  }

  const handleConfirmDiscard = () => {
    setDiscardDialogOpen(false)
    discardEditsAndExit()
  }

  const handleConfirmLeave = () => {
    // Do NOT call setSearchParams here: it would start a competing same-route
    // navigation before blocker.proceed() resumes the user's intended Back/route.
    discardEdits()
    if (blocker.state === 'blocked') {
      blocker.proceed()
    }
  }

  const handleCancelLeave = () => {
    if (blocker.state === 'blocked') {
      blocker.reset()
    }
  }

  const handleConfirmTemplateOverwrite = () => {
    if (!pendingTemplate) return
    const { starter } = pendingTemplate
    setPendingTemplate(null)
    commitStarterTemplate(starter)
  }

  const handleJumpToSection = (anchor) => {
    if (!editing) {
      startEditing()
    }
    const targetId = typeof anchor === 'string' ? anchor.replace(/^#/, '') : ''
    if (!targetId) return
    setPendingAnchor({ id: targetId })
  }

  useEffect(() => {
    if (!pendingAnchor || !editing || loading || loadingResumeData) return
    const sectionEl = document.getElementById(pendingAnchor.id)
    setPendingAnchor(null)
    if (!sectionEl) return

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (typeof sectionEl.scrollIntoView === 'function') {
      sectionEl.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start',
      })
    }

    const editableControl = sectionEl.querySelector(
      'textarea:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), [contenteditable="true"]'
    )
    if (editableControl && typeof editableControl.focus === 'function') {
      editableControl.focus({ preventScroll: true })
    }
  }, [pendingAnchor, editing, loading, loadingResumeData])

  const updateDraftSection = (sectionKey, updater) => {
    setDraftSections((prev) => {
      const base = prev || {
        skills: [...serverSkills],
        education: serverEducation.map((item) => ({ ...item })),
        experience: serverExperience.map((item) => ({ ...item })),
        summary: serverSummary,
        job_preferences: normalizeJobPreferences(serverJobPreferences),
      }
      return {
        ...base,
        [sectionKey]: updater(base[sectionKey]),
      }
    })
  }

  const handleAddSkill = (skillName) => {
    updateDraftSection('skills', (list) => {
      const exists = list.some((s) => s.toLowerCase() === skillName.toLowerCase())
      return exists ? list : [...list, skillName]
    })
  }

  const handleRemoveSkill = (skillName) => {
    updateDraftSection('skills', (list) => list.filter((s) => s !== skillName))
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas">
        <div
          className="w-12 h-12 border-4 border-primary-500 border-t-transparent rounded-pill animate-spin"
          aria-hidden="true"
        />
      </div>
    )
  }

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas px-4">
        <div
          role="alert"
          className="w-full max-w-md rounded-panel border border-error/25 bg-error/10 p-6 text-error-ink shadow-soft-sm"
        >
          <h1 className="font-display text-title text-ink">Your profile could not be loaded</h1>
          <p className="mt-2 text-caption">{error}</p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="button"
              className="app-btn-primary app-btn-sm"
              onClick={() => {
                overview.reload()
                setResumeRevision((rev) => rev + 1)
              }}
            >
              Retry
            </button>
            <button
              type="button"
              className="app-btn-secondary app-btn-sm"
              onClick={() => navigate('/student/dashboard')}
            >
              Back to dashboard
            </button>
          </div>
        </div>
      </div>
    )
  }

  const mergedPersonalInfo = {
    name: profile.full_name || resumeData?.personal_info?.name || resumeData?.display_name || '',
    email: profile.email || resumeData?.personal_info?.email || '',
    phone: profile.phone || resumeData?.personal_info?.phone || '',
    location: profile.location || resumeData?.personal_info?.location || '',
  }
  const derivedCgpa =
    extractEducationCgpa(activeEducation) ??
    (activeEducation.length === 0 ? profile.cgpa : null)
  const { percentage: profileCompletion, missingItems } = getProfileCompletionBreakdown({
    personal_info: mergedPersonalInfo,
    skills: activeSkills,
    education: activeEducation,
    experience: activeExperience,
    cgpa: derivedCgpa,
  })

  return (
    <div className="min-h-screen bg-canvas text-ink font-body">
      {/* Main Content */}
      <div className={`max-w-7xl mx-auto px-6 pt-6 ${editing ? 'pb-28' : 'pb-12'}`}>
        <ProfileHeader
          profile={profile}
          editing={editing}
          isDirty={isDirty}
          savingProfile={savingProfile}
          onToggleEdit={toggleEditing}
          onSaveProfile={handleUpdateProfile}
          parseStatus={parseStatus}
          onOpenUploadModal={openUploadModal}
          completion={profileCompletion}
          missingItems={missingItems}
          onJumpToSection={handleJumpToSection}
          completionLoading={loading || loadingResumeData}
          onProfilePictureChange={(url) => {
            overview.setProfile((prev) => ({ ...prev, profile_picture_url: url }))
          }}
          toast={toast}
        />

        {/* Main Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-8">
          <ProfileSidebar />

          {/* Main Content — the page-level <main> lives in DashboardLayout, so
              this column is a plain region to avoid nested landmarks. */}
          <div className="lg:col-span-3 space-y-8">
            {editing && (
              <section
                aria-label="Quick-start resume templates and LinkedIn import"
                className="surface-card p-6 border-primary-500/25 bg-primary-500/[0.03]"
              >
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div>
                    <Heading level={2} className="text-body font-semibold text-ink flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                      Quick-Start Profile Setup
                    </Heading>
                    <p className="text-caption text-ink-muted mt-0.5">
                      Load a starter role template or import your LinkedIn PDF export to fill sections automatically.
                    </p>
                  </div>
                  <FileUploadButton
                    accept=".pdf"
                    onChange={handleLinkedInImport}
                    disabled={importingLinkedIn || savingProfile}
                    aria-label="Import LinkedIn PDF"
                    className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{importingLinkedIn ? 'Importing…' : 'Import LinkedIn PDF'}</span>
                  </FileUploadButton>
                </div>
                <div className="mt-3.5 flex flex-wrap items-center gap-2">
                  <span className="text-caption font-medium text-ink-muted mr-1">Starter templates:</span>
                  {STARTER_ROLE_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => applyStarterTemplate(tpl.id)}
                      disabled={savingProfile || importingLinkedIn}
                      className="rounded-pill border border-hairline bg-surface-raised px-3 py-1 text-caption font-medium text-ink transition-colors hover:border-primary-500 hover:text-primary-600 dark:hover:text-primary-400 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {tpl.label}
                    </button>
                  ))}
                </div>
              </section>
            )}

            <PersonalSection
              profile={profile}
              editing={editing}
              onChange={(field, value) =>
                overview.setProfile((prev) => ({ ...prev, [field]: value }))
              }
            />

            <JobPreferencesSection
              preferences={activeJobPreferences}
              editing={editing}
              onChange={(nextPrefs) =>
                updateDraftSection('job_preferences', () => normalizeJobPreferences(nextPrefs))
              }
            />

            <EducationSection
              education={activeEducation}
              editing={editing}
              onAdd={(entry) => updateDraftSection('education', (list) => [...list, entry])}
              onUpdate={(idx, entry) =>
                updateDraftSection('education', (list) =>
                  list.map((item, i) => (i === idx ? entry : item))
                )
              }
              onDelete={(idx) =>
                updateDraftSection('education', (list) => list.filter((_, i) => i !== idx))
              }
            />

            <ExperienceSection
              experience={activeExperience}
              editing={editing}
              onAdd={(entry) => updateDraftSection('experience', (list) => [...list, entry])}
              onUpdate={(idx, entry) =>
                updateDraftSection('experience', (list) =>
                  list.map((item, i) => (i === idx ? entry : item))
                )
              }
              onDelete={(idx) =>
                updateDraftSection('experience', (list) => list.filter((_, i) => i !== idx))
              }
            />

            <ResumeSection
              resumeData={resumeData}
              hasParsedResume={hasParsedResume}
              hasResumeFile={hasResumeFile || resumeLibrary.resumes.length > 0}
              loadingResumeData={loadingResumeData}
              parseStatus={parseStatus}
              onOpenUploadModal={openUploadModal}
              onOpenBuilderModal={() => setShowBuilderModal(true)}
              onStartManualBuild={() => startEditing()}
              onImportLinkedIn={handleLinkedInImport}
              importingLinkedIn={importingLinkedIn}
              editing={editing}
              summaryDraft={activeSummary}
              onSummaryChange={(value) => updateDraftSection('summary', () => value)}
              onEditSuggestion={handleJumpToSection}
              resumeLibrary={resumeLibrary}
              onRenameResume={handleRenameResume}
              onSetPrimaryResume={handleSetPrimaryResume}
              onDeleteResume={handleDeleteResume}
              scorecard={scorecard}
              selectedJobId={selectedJobId}
              onSelectJob={setSelectedJobId}
              recommendations={recommendations}
              onScorecardRetry={() => scorecard.refresh(selectedJobId || null)}
              preview={preview}
              showBackToDashboard={showBackToDashboard}
              scorecardHeadingRef={scorecardHeadingRef}
            />

            <SkillsSection
              skills={activeSkills}
              editing={editing}
              onAddSkill={handleAddSkill}
              onRemoveSkill={handleRemoveSkill}
            />

            <SecuritySection
              accountActive={accountActive}
              userEmail={userEmail || profile.email}
              pendingEmail={pendingEmail}
              isVerified={isVerified}
              hasPassword={hasPassword}
              loginMethod={loginMethod}
              googleLinked={googleLinked}
              onRefreshProfile={refreshProfile}
              toast={toast}
            />
          </div>
        </div>

        {/* Footer */}
        <footer className="mt-16 pt-8 border-t border-hairline text-center text-caption text-ink-subtle">
          <p>© 2026 CareerSync AI. Empowering students with intelligent guidance.</p>
        </footer>
      </div>

      {editing && (
        <div
          ref={editBarRef}
          role="region"
          aria-label={isDirty ? 'Unsaved profile changes' : 'Profile editing controls'}
          className="sticky bottom-0 z-30 border-t border-hairline bg-surface-raised/95 backdrop-blur shadow-soft-lg"
        >
          <div className="max-w-7xl mx-auto px-6 py-3.5 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span
                className={`w-2 h-2 rounded-pill shrink-0 ${isDirty ? 'bg-primary-500' : 'bg-ink-subtle/40'}`}
                aria-hidden="true"
              />
              <span className="text-body text-ink-muted">
                {savingProfile
                  ? 'Saving profile changes…'
                  : isDirty
                    ? `${dirtySections.length} ${dirtySections.length === 1 ? 'section' : 'sections'} edited · Unsaved changes`
                    : 'Editing profile · No changes yet'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={toggleEditing}
                disabled={savingProfile}
                className="app-btn-secondary app-btn-sm disabled:cursor-not-allowed disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveAndExportPdf}
                disabled={savingProfile}
                aria-busy={savingProfile}
                className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Save &amp; Export PDF</span>
              </button>
              <button
                type="button"
                onClick={handleUpdateProfile}
                disabled={savingProfile || !isDirty}
                aria-busy={savingProfile}
                className="app-btn-primary app-btn-sm disabled:cursor-not-allowed disabled:opacity-60"
              >
                Save Changes
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        isOpen={discardDialogOpen}
        title="Discard unsaved changes?"
        message={`You have unsaved changes in ${formatSectionList(dirtySections)}. Discarding will restore your previously saved profile.`}
        cancelLabel="Keep Editing"
        confirmLabel="Discard Changes"
        destructive
        onConfirm={handleConfirmDiscard}
        onClose={() => setDiscardDialogOpen(false)}
      />

      <ConfirmDialog
        isOpen={blocker.state === 'blocked'}
        title="Leave without saving?"
        message={`You have unsaved changes in ${formatSectionList(dirtySections)}. If you leave this page now, those edits will be lost.`}
        cancelLabel="Keep Editing"
        confirmLabel="Discard & Leave"
        destructive
        onConfirm={handleConfirmLeave}
        onClose={handleCancelLeave}
      />

      <ConfirmDialog
        isOpen={Boolean(pendingTemplate)}
        title="Replace current profile sections?"
        message={
          pendingTemplate
            ? `Applying the ${pendingTemplate.starter.label} starter template will replace your existing ${formatSectionList(pendingTemplate.populatedSections)} ${pendingTemplate.populatedSections.length === 1 ? 'draft' : 'drafts'}. Your personal contact details will not change.`
            : ''
        }
        cancelLabel="Keep Current Draft"
        confirmLabel="Replace Sections"
        destructive
        onConfirm={handleConfirmTemplateOverwrite}
        onClose={() => setPendingTemplate(null)}
      />

      {showUploadModal && (
        <Suspense fallback={null}>
          <ResumeUploadModal
            isOpen={showUploadModal}
            onClose={closeUploadModal}
            hasProfile={hasParsedResume}
            refreshResume={refreshResume}
            refreshRecommendations={refreshRecommendations}
            onLibraryUpdated={refreshLibraryAfterUpload}
            onUploadComplete={handleUploadComplete}
            currentParseUpdatedAt={resumeData?.parse_updated_at ?? null}
            fileInputId="resume-file"
            showLocationField={false}
            title={hasParsedResume ? 'Add Resume to Library' : 'Upload Resume'}
          />
        </Suspense>
      )}

      {showBuilderModal && (
        <Suspense fallback={null}>
          <ResumeBuilderModal
            isOpen={showBuilderModal}
            onClose={() => setShowBuilderModal(false)}
            profileSummary={activeSummary}
            profileSkills={activeSkills}
            profileExperience={activeExperience}
            profileProjects={serverProjects}
            profileEducation={activeEducation}
            profileCertifications={serverCertifications}
            defaultLabel={
              selectedJobId
                ? (() => {
                    const rec = recommendations.find(
                      (r) => String(r.job?.id || r.job_id) === String(selectedJobId)
                    )
                    const title = rec?.job?.title || rec?.title
                    return title ? `${title} Tailored Resume` : 'Tailored ATS Resume'
                  })()
                : 'Classic ATS Resume'
            }
            generating={resumeLibrary.generating}
            atCap={resumeLibrary.resumes.length >= resumeLibrary.maxResumes}
            maxResumes={resumeLibrary.maxResumes}
            onPreview={resumeLibrary.previewResume}
            onGenerate={handleGenerateResume}
          />
        </Suspense>
      )}

      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
