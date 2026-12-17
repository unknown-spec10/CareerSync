import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { FileText, Sparkles } from 'lucide-react'
import api from '../../../shared/api/api'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import { getApiError } from '../../../shared/utils/apiError'
import { useToast } from '../../../shared/hooks/useToast'
import { useStickyScrollPadding } from '../../../shared/hooks/useStickyScrollPadding'
import { ToastContainer } from '../../../shared/components/Toast'
import FileUploadButton from '../../../shared/components/FileUploadButton'
import {
  extractEducationCgpa,
  getProfileCompletionBreakdown,
} from '../utils/profileCompletion'
import { STARTER_ROLE_TEMPLATES } from '../utils/resumeTemplates'
import { hasParsedResumeData, useProfileOverview } from '../hooks/useProfileOverview'
import { useResumeUpload } from '../hooks/useResumeUpload'
import { useResumeLibrary } from '../hooks/useResumeLibrary'
import { useScorecard } from '../hooks/useScorecard'
import { usePreviewToken } from '../hooks/usePreviewToken'
import ProfileHeader from '../components/ProfileHeader'
import ProfileSidebar from '../components/ProfileSidebar'
import PersonalSection from '../components/PersonalSection'
import EducationSection from '../components/EducationSection'
import ExperienceSection from '../components/ExperienceSection'
import ResumeSection from '../components/ResumeSection'
import ResumeBuilderModal from '../components/ResumeBuilderModal'
import ResumeUploadModal from '../components/ResumeUploadModal'
import SkillsSection from '../components/SkillsSection'
import SecuritySection from '../components/SecuritySection'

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
  const [showUploadModal, setShowUploadModal] = useState(false)
  const [showBuilderModal, setShowBuilderModal] = useState(false)
  const [importingLinkedIn, setImportingLinkedIn] = useState(false)
  const [resumeRevision, setResumeRevision] = useState(0)

  const scorecardHeadingRef = useRef(null)
  const scrolledForHashRef = useRef(false)
  const focusedHeadingRef = useRef(false)
  const editBarRef = useRef(null)

  useStickyScrollPadding(editBarRef, { edge: 'bottom', enabled: editing })

  // Snapshot of personal fields taken when editing begins so Cancel discards
  // all unsaved personal and section edits cleanly.
  // The personal draft is mutated on every keystroke, so Cancel must restore it;
  // only the fields the form owns are snapshotted (avatar and skills are saved
  // immediately and are not part of this draft).
  const draftBeforeEditRef = useRef(null)
  const initialEditAppliedRef = useRef(false)

  // Synchronous in-flight guard: the state below drives the disabled UI, but a
  // ref is what stops a second submit that arrives before React re-renders.
  const savingProfileRef = useRef(false)

  const overview = useProfileOverview({ editing })
  const {
    profile,
    accountActive,
    resumeData,
    recommendations,
    hasParsedResume,
    hasResumeFile,
  } = overview.data
  const { loading, loadingResumeData, error } = overview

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
  const serverSummary = resumeData?.summary || ''

  const startEditing = useCallback(
    (starterTemplateId = null) => {
      draftBeforeEditRef.current = {
        full_name: profile.full_name,
        phone: profile.phone,
        location: profile.location,
      }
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
      })
      setEditing(true)
    },
    [
      profile.full_name,
      profile.phone,
      profile.location,
      serverSkills,
      serverEducation,
      serverExperience,
      serverSummary,
    ]
  )

  const applyStarterTemplate = (templateId) => {
    const starter = STARTER_ROLE_TEMPLATES.find((t) => t.id === templateId)
    if (!starter) return
    if (!editing) {
      startEditing(templateId)
    } else {
      setDraftSections({
        skills: [...starter.skills],
        education: starter.education.map((item) => ({ ...item })),
        experience: starter.experience.map((item) => ({ ...item })),
        summary: starter.summary,
      })
    }
    toast.success(`Loaded "${starter.label}" starter template — customize and save your profile.`)
  }

  const { refreshResume, refreshRecommendations } = overview
  const refreshResumeAfterUpload = useCallback(
    async (options) => {
      const data = await refreshResume(options)
      if (hasParsedResumeData(data)) {
        setResumeRevision((rev) => rev + 1)
      }
      return data
    },
    [refreshResume]
  )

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
      await refreshResume({ reportError: false })
      setResumeRevision((rev) => rev + 1)
    }, [refreshResume]),
  })

  const refreshLibraryAfterUpload = useCallback(
    () => resumeLibrary.refresh({ silent: true }),
    [resumeLibrary]
  )

  const resumeUpload = useResumeUpload({
    refreshResume: refreshResumeAfterUpload,
    refreshRecommendations,
    currentParseUpdatedAt: resumeData?.parse_updated_at ?? null,
    onLibraryUpdated: refreshLibraryAfterUpload,
  })
  const { clearStatus } = resumeUpload
  const parseStatus = resumeData?.parse_status ?? null
  const hasActiveUploadStatus = Boolean(resumeUpload.data.statusMessage)

  // One hook backs two upload surfaces. Only the surface that started the
  // attempt renders its status, so a failure appears exactly once rather than
  // both in the header and in the Resume section.
  const [uploadSurface, setUploadSurface] = useState('resume')

  const startResumeUpload = (surface, input, options) => {
    const fileInput = input?.target?.files ? input.target : null
    const file = fileInput ? fileInput.files[0] : input
    if (!file) return

    setUploadSurface(surface)
    return resumeUpload.upload(input, options)
  }

  const uploadFromHeader = (input) => startResumeUpload('header', input)
  const uploadFromResume = (input, options) => startResumeUpload('resume', input, options)

  const openUploadModal = () => {
    resumeUpload.reset()
    setUploadSurface('resume')
    setShowUploadModal(true)
  }

  const closeUploadModal = () => {
    setShowUploadModal(false)
  }

  const handleModalUploadSubmit = async ({ file, label, syncProfile }) => {
    setUploadSurface('resume')
    const fields = {}
    if (label) fields.label = label
    if (hasParsedResume) {
      fields.sync_profile = syncProfile ? 'true' : 'false'
    }
    await resumeUpload.upload(file, {
      fields,
      onParsed: () => {
        setShowUploadModal(false)
      },
    })
  }

  const handleRenameResume = async (uploadId, newLabel) => {
    clearStatus()
    const result = await resumeLibrary.renameResume(uploadId, newLabel)
    if (result.ok) {
      toast.success('Resume renamed')
      return true
    }
    toast.error(result.error)
    return false
  }

  const handleSetPrimaryResume = async (uploadId) => {
    clearStatus()
    const result = await resumeLibrary.setPrimaryResume(uploadId)
    if (result.ok) {
      toast.success('Primary resume updated')
    } else {
      toast.error(result.error)
    }
  }

  const handleDeleteResume = async (item) => {
    clearStatus()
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
    clearStatus()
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

    clearStatus()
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
      await Promise.all([
        overview.refreshProfile(),
        resumeLibrary.refresh({ silent: true }),
      ])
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
    enabled: !resumeUpload.parsing,
    jobId: selectedJobId,
    resumeToken: resumeRevision,
  })

  const isResumeHash = location.hash === '#resume'
  const showBackToDashboard = isResumeHash || location.state?.from === '/student/dashboard'

  useEffect(() => {
    scrolledForHashRef.current = false
    focusedHeadingRef.current = false
  }, [location.hash, location.key])

  useEffect(() => {
    if (!isResumeHash || loading || loadingResumeData || scrolledForHashRef.current) return
    const resumeSection = document.getElementById('resume')
    if (!resumeSection) return
    scrolledForHashRef.current = true
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (typeof resumeSection.scrollIntoView === 'function') {
      resumeSection.scrollIntoView({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start',
      })
    }
  }, [isResumeHash, loading, loadingResumeData])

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
  // Opening the preview is a new profile action: any error latched by an
  // earlier upload must not still be announced as the result of this one.
  const previewSurface = {
    ...preview,
    toggle: async (...args) => {
      clearStatus()
      return preview.toggle(...args)
    },
  }

  const activeSkills = editing && draftSections ? draftSections.skills : serverSkills
  const activeEducation = editing && draftSections ? draftSections.education : serverEducation
  const activeExperience = editing && draftSections ? draftSections.experience : serverExperience
  const activeSummary =
    editing && draftSections && draftSections.summary !== undefined
      ? draftSections.summary
      : serverSummary

  const saveProfileDraft = async ({ openExportAfter = false } = {}) => {
    clearStatus()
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
      skills: activeSkills,
      education: activeEducation,
      experience: activeExperience,
      ...(activeSummary !== serverSummary ? { summary: activeSummary } : {}),
    }
    try {
      const response = await api.patch('/api/student/profile', payload)
      toast.success('Profile updated successfully')
      draftBeforeEditRef.current = null
      setDraftSections(null)
      setEditing(false)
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

      if (savedData?.applicant_id && typeof savedData.applicant_id === 'string') {
        overview.refreshRecommendations(savedData.applicant_id)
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

  // Edit starts a draft; Cancel discards it by restoring the snapshot taken
  // when editing began.
  const toggleEditing = () => {
    clearStatus()
    if (!editing) {
      startEditing()
      return
    }
    const snapshot = draftBeforeEditRef.current
    draftBeforeEditRef.current = null
    if (snapshot) overview.setProfile((prev) => ({ ...prev, ...snapshot }))
    setDraftSections(null)
    setEditing(false)
    if (autoEditRequested) {
      setSearchParams({}, { replace: true })
    }
  }

  const handleJumpToSection = (anchor) => {
    clearStatus()
    if (!editing) {
      startEditing()
    }
    const targetId = typeof anchor === 'string' ? anchor.replace(/^#/, '') : ''
    if (!targetId) return
    const sectionEl = document.getElementById(targetId)
    if (!sectionEl || typeof sectionEl.scrollIntoView !== 'function') return
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    sectionEl.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'start',
    })
  }

  const updateDraftSection = (sectionKey, updater) => {
    setDraftSections((prev) => {
      const base = prev || {
        skills: [...serverSkills],
        education: serverEducation.map((item) => ({ ...item })),
        experience: serverExperience.map((item) => ({ ...item })),
        summary: serverSummary,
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
          savingProfile={savingProfile}
          onToggleEdit={toggleEditing}
          onSaveProfile={handleUpdateProfile}
          uploadingResume={resumeUpload.uploading}
          parsingResume={resumeUpload.parsing}
          parseStatus={parseStatus}
          onResumeUpload={uploadFromHeader}
          statusMessage={uploadSurface === 'header' ? resumeUpload.data.statusMessage : ''}
          statusType={resumeUpload.data.statusType}
          hasActiveUploadStatus={hasActiveUploadStatus}
          completion={profileCompletion}
          missingItems={missingItems}
          onJumpToSection={handleJumpToSection}
          completionLoading={loading || loadingResumeData}
          onProfilePictureChange={(url) => {
            clearStatus()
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
                    <h3 className="text-body font-semibold text-ink flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                      Quick-Start Profile Setup
                    </h3>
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
              uploading={resumeUpload.uploading}
              parsing={resumeUpload.parsing}
              parseStatus={parseStatus}
              statusMessage={uploadSurface === 'resume' ? resumeUpload.data.statusMessage : ''}
              statusType={resumeUpload.data.statusType}
              hasActiveUploadStatus={hasActiveUploadStatus}
              onUpload={uploadFromResume}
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
              preview={previewSurface}
              showBackToDashboard={showBackToDashboard}
              scorecardHeadingRef={scorecardHeadingRef}
            />

            <SkillsSection
              skills={activeSkills}
              editing={editing}
              onAddSkill={handleAddSkill}
              onRemoveSkill={handleRemoveSkill}
            />

            <SecuritySection accountActive={accountActive} toast={toast} />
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
          aria-label="Unsaved profile changes"
          className="sticky bottom-0 z-30 border-t border-hairline bg-surface-raised/95 backdrop-blur shadow-soft-lg"
        >
          <div className="max-w-7xl mx-auto px-6 py-3.5 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span
                className="w-2 h-2 rounded-pill bg-primary-500 shrink-0"
                aria-hidden="true"
              />
              <span className="text-body text-ink-muted">
                {savingProfile ? 'Saving profile changes…' : 'Editing profile · Unsaved changes'}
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
                disabled={savingProfile}
                aria-busy={savingProfile}
                className="app-btn-primary app-btn-sm disabled:cursor-not-allowed disabled:opacity-60"
              >
                Save Changes
              </button>
            </div>
          </div>
        </div>
      )}

      <ResumeUploadModal
        isOpen={showUploadModal}
        onClose={closeUploadModal}
        hasProfile={hasParsedResume}
        uploading={resumeUpload.uploading}
        parsing={resumeUpload.parsing}
        statusMessage={showUploadModal ? resumeUpload.data.statusMessage : ''}
        statusType={resumeUpload.data.statusType}
        onSubmit={handleModalUploadSubmit}
        title={hasParsedResume ? 'Add Resume to Library' : 'Upload Resume'}
      />

      <ResumeBuilderModal
        isOpen={showBuilderModal}
        onClose={() => setShowBuilderModal(false)}
        profileSummary={activeSummary}
        profileSkills={activeSkills}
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
        onGenerate={handleGenerateResume}
      />

      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
