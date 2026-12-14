import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import api from '../../../shared/api/api'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import { calculateProfileCompletion } from '../utils/profileCompletion'
import { useProfileOverview } from '../hooks/useProfileOverview'
import { useResumeUpload } from '../hooks/useResumeUpload'
import { useScorecard } from '../hooks/useScorecard'
import { usePreviewToken } from '../hooks/usePreviewToken'
import ProfileHeader from '../components/ProfileHeader'
import ProfileSidebar from '../components/ProfileSidebar'
import PersonalSection from '../components/PersonalSection'
import EducationSection from '../components/EducationSection'
import ExperienceSection from '../components/ExperienceSection'
import ResumeSection from '../components/ResumeSection'
import SkillsSection from '../components/SkillsSection'
import SecuritySection from '../components/SecuritySection'

/**
 * My Profile — composition only.
 *
 * Data comes from `useProfileOverview` (identity, parsed resume,
 * scorecard job list), `useResumeUpload` (upload + parse poll),
 * `useScorecard` (job-keyed ATS grade) and `usePreviewToken` (preview token,
 * toggle, download). Every section below renders one of those and owns the
 * interaction state that only it reads.
 */
export default function StudentProfile() {
  const location = useLocation()
  const navigate = useNavigate()
  const toast = useToast()

  const [editing, setEditing] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [selectedJobId, setSelectedJobId] = useState('')

  const scorecardHeadingRef = useRef(null)
  const scrolledForHashRef = useRef(false)
  const focusedHeadingRef = useRef(false)

  // The personal draft is mutated on every keystroke, so Cancel must put back
  // the three fields the form owns — otherwise the disabled inputs keep showing
  // edits the user discarded, and the next Save would persist them. Only those
  // fields are snapshotted: the avatar and skills are written immediately and
  // are not part of this draft.
  const draftBeforeEditRef = useRef(null)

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
  } = overview.data
  const { loading, loadingResumeData, error } = overview

  const resumeUpload = useResumeUpload({
    refreshResume: overview.refreshResume,
    refreshRecommendations: overview.refreshRecommendations,
  })
  const { clearStatus } = resumeUpload

  // One hook backs two upload surfaces. Only the surface that started the
  // attempt renders its status, so a failure appears exactly once rather than
  // both in the header and in the Resume section.
  const [uploadSurface, setUploadSurface] = useState('resume')
  const uploadFromHeader = (input) => {
    setUploadSurface('header')
    return resumeUpload.upload(input)
  }
  const uploadFromResume = (...args) => {
    setUploadSurface('resume')
    return resumeUpload.upload(...args)
  }

  // Grading only starts once a parse has settled: `enabled` stays false while a
  // poll runs, and `resumeToken` is the payload that settles it.
  const scorecard = useScorecard({
    enabled: Boolean(resumeData) && !resumeUpload.parsing,
    jobId: selectedJobId,
    resumeToken: resumeData,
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
    enabled: hasParsedResume,
    resumeToken: resumeData,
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

  const handleUpdateProfile = async (e) => {
    e.preventDefault()
    clearStatus()
    // Two clicks used to send two PATCHes; guard both synchronously (ref) and
    // visually (state).
    if (savingProfileRef.current) return
    savingProfileRef.current = true
    setSavingProfile(true)
    const submitted = {
      full_name: profile.full_name,
      phone: profile.phone,
      location: profile.location,
    }
    try {
      await api.patch('/api/auth/profile', {
        name: submitted.full_name,
        phone: submitted.phone,
        location: submitted.location,
      })
      toast.success('Profile updated successfully')
      // The draft is now the server's copy: there is nothing to discard.
      draftBeforeEditRef.current = null
      setEditing(false)
      await overview.refreshProfile()
      // `/auth/me` has no `location` — it lives on the applicant row — so its
      // re-read re-seeds the draft from the stale resume fallback and drops
      // what was just saved. Re-read the resume too, then restore the values
      // the user submitted: no reload, and no flash back to the old location.
      try {
        await overview.refreshResume({ reportError: false })
      } catch (err) {
        // silent-ok: the PATCH already committed; the submitted draft below
        // stays on screen even if the follow-up read fails.
      }
      overview.setProfile((prev) => ({ ...prev, ...submitted }))
    } catch (err) {
      logApiFailure('Error updating profile:', err)
      toast.error('Failed to update profile')
    } finally {
      savingProfileRef.current = false
      setSavingProfile(false)
    }
  }

  // Edit starts a draft; Cancel discards it by restoring the snapshot taken
  // when editing began.
  const toggleEditing = () => {
    clearStatus()
    if (!editing) {
      draftBeforeEditRef.current = {
        full_name: profile.full_name,
        phone: profile.phone,
        location: profile.location,
      }
      setEditing(true)
      return
    }
    const snapshot = draftBeforeEditRef.current
    draftBeforeEditRef.current = null
    if (snapshot) overview.setProfile((prev) => ({ ...prev, ...snapshot }))
    setEditing(false)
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
              onClick={overview.reload}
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

  const parsedSkills = Array.isArray(resumeData?.skills)
    ? resumeData.skills
      .map((skill) => (typeof skill === 'string' ? skill : skill?.name))
      .filter(Boolean)
    : []
  const mergedSkills = parsedSkills.length > 0 ? parsedSkills : profile.skills
  const mergedPersonalInfo = {
    name: profile.full_name || resumeData?.personal_info?.name || resumeData?.display_name || '',
    email: profile.email || resumeData?.personal_info?.email || '',
    phone: profile.phone || resumeData?.personal_info?.phone || '',
    location: profile.location || resumeData?.personal_info?.location || '',
  }
  const profileCompletion = calculateProfileCompletion({
    personal_info: mergedPersonalInfo,
    skills: mergedSkills,
    education: resumeData?.education || [],
    experience: resumeData?.experience || [],
    projects: resumeData?.projects || [],
    certifications: resumeData?.certifications || [],
    cgpa: profile.cgpa,
    jee_rank: profile.jee_rank || resumeData?.jee_rank,
  })

  return (
    <div className="min-h-screen bg-canvas text-ink font-body">
      {/* Main Content */}
      <div className="max-w-7xl mx-auto px-6 pt-6 pb-12">
        <ProfileHeader
          profile={profile}
          editing={editing}
          savingProfile={savingProfile}
          onToggleEdit={toggleEditing}
          onSaveProfile={handleUpdateProfile}
          uploadingResume={resumeUpload.uploading}
          parsingResume={resumeUpload.parsing}
          onResumeUpload={uploadFromHeader}
          statusMessage={uploadSurface === 'header' ? resumeUpload.data.statusMessage : ''}
          statusType={resumeUpload.data.statusType}
          completion={profileCompletion}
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
            <PersonalSection
              profile={profile}
              editing={editing}
              onChange={(field, value) =>
                overview.setProfile((prev) => ({ ...prev, [field]: value }))
              }
            />

            <EducationSection education={resumeData?.education} editing={editing} />

            <ExperienceSection experience={resumeData?.experience} editing={editing} />

            <ResumeSection
              resumeData={resumeData}
              hasParsedResume={hasParsedResume}
              loadingResumeData={loadingResumeData}
              uploading={resumeUpload.uploading}
              parsing={resumeUpload.parsing}
              statusMessage={uploadSurface === 'resume' ? resumeUpload.data.statusMessage : ''}
              statusType={resumeUpload.data.statusType}
              onUpload={uploadFromResume}
              scorecard={scorecard}
              selectedJobId={selectedJobId}
              onSelectJob={setSelectedJobId}
              recommendations={recommendations}
              onScorecardRetry={() => scorecard.refresh(selectedJobId || null)}
              preview={previewSurface}
              showBackToDashboard={showBackToDashboard}
              scorecardHeadingRef={scorecardHeadingRef}
            />

            <SkillsSection skills={mergedSkills} />

            <SecuritySection accountActive={accountActive} toast={toast} />
          </div>
        </div>

        {/* Footer */}
        <footer className="mt-16 pt-8 border-t border-hairline text-center text-caption text-ink-subtle">
          <p>© 2026 CareerSync AI. Empowering students with intelligent guidance.</p>
        </footer>
      </div>
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
