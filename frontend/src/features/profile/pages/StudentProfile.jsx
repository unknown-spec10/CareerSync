import { useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { useNavigate } from 'react-router-dom'
import api from '../../../shared/api/api'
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
import CreditsSection from '../components/CreditsSection'
import SecuritySection from '../components/SecuritySection'

/**
 * My Profile — composition only.
 *
 * Data comes from `useProfileOverview` (identity, parsed resume, credits,
 * scorecard job list), `useResumeUpload` (upload + parse poll),
 * `useScorecard` (job-keyed ATS grade) and `usePreviewToken` (preview token,
 * toggle, download). Every section below renders one of those and owns the
 * interaction state that only it reads.
 */
export default function StudentProfile() {
  const navigate = useNavigate()
  const toast = useToast()

  const [editing, setEditing] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [selectedJobId, setSelectedJobId] = useState('')

  // Synchronous in-flight guard: the state below drives the disabled UI, but a
  // ref is what stops a second submit that arrives before React re-renders.
  const savingProfileRef = useRef(false)

  const overview = useProfileOverview({ toast, editing })
  const {
    profile,
    accountActive,
    resumeData,
    creditInfo,
    recommendations,
    hasParsedResume,
  } = overview.data
  const { loading, loadingResumeData, error } = overview

  const resumeUpload = useResumeUpload({
    refreshResume: overview.refreshResume,
    refreshRecommendations: overview.refreshRecommendations,
  })

  // Grading only starts once a parse has settled: `enabled` stays false while a
  // poll runs, and `resumeToken` is the payload that settles it.
  const scorecard = useScorecard({
    enabled: Boolean(resumeData) && !resumeUpload.parsing,
    jobId: selectedJobId,
    resumeToken: resumeData,
  })

  const preview = usePreviewToken({
    enabled: hasParsedResume,
    resumeToken: resumeData,
    filename: resumeData?.resume_filename,
  })

  const handleUpdateProfile = async (e) => {
    e.preventDefault()
    // Two clicks used to send two PATCHes; guard both synchronously (ref) and
    // visually (state).
    if (savingProfileRef.current) return
    savingProfileRef.current = true
    setSavingProfile(true)
    try {
      await api.patch('/api/auth/profile', {
        name: profile.full_name,
        phone: profile.phone,
        location: profile.location,
      })
      toast.success('Profile updated successfully')
      setEditing(false)
      overview.refreshProfile()
    } catch (err) {
      console.error('Error updating profile:', err)
      toast.error('Failed to update profile')
    } finally {
      savingProfileRef.current = false
      setSavingProfile(false)
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas">
        <motion.div
          animate={{ rotate: 360 }}
          transition={{ duration: 2, repeat: Infinity }}
          className="w-12 h-12 border-4 border-primary-500 border-t-transparent rounded-pill"
        />
      </div>
    )
  }

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas px-4">
        <div
          role="alert"
          className="w-full max-w-md rounded-panel border border-red-200 bg-red-50 p-6 text-red-700 shadow-soft-sm dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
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
          onToggleEdit={() => setEditing(!editing)}
          onSaveProfile={handleUpdateProfile}
          uploadingResume={resumeUpload.uploading}
          parsingResume={resumeUpload.parsing}
          onResumeUpload={resumeUpload.upload}
          completion={profileCompletion}
          completionLoading={loading || loadingResumeData}
          onProfilePictureChange={(url) =>
            overview.setProfile((prev) => ({ ...prev, profile_picture_url: url }))
          }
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
              statusMessage={resumeUpload.data.statusMessage}
              statusType={resumeUpload.data.statusType}
              onUpload={resumeUpload.upload}
              scorecard={scorecard}
              selectedJobId={selectedJobId}
              onSelectJob={setSelectedJobId}
              recommendations={recommendations}
              onScorecardRetry={() => scorecard.refresh(selectedJobId || null)}
              preview={preview}
            />

            <SkillsSection skills={mergedSkills} />

            <CreditsSection
              creditInfo={creditInfo}
              creditsError={overview.creditsError}
              loadingCredits={overview.loadingCredits}
              onRetryCredits={overview.refreshCredits}
              onViewHistory={() => navigate('/dashboard/credits/transactions')}
            />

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
