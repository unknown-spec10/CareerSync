import { useId, useState } from 'react'
import { AlertTriangle, Camera, Edit2, MapPin, PlusCircle, Trash2, Upload, User } from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import secureStorage from '../../../shared/utils/secureStorage'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import FileUploadButton from '../../../shared/components/FileUploadButton'
import ProgressBar from '../../../shared/components/ProgressBar'
import Spinner from '../../../shared/components/Spinner'

const getCompletionGuidance = (completion, missingCount) => {
  if (completion >= 100) {
    return 'Profile complete! Your profile is ready for personalized AI career roadmaps and job matches.'
  }
  if (completion >= 80) {
    if (missingCount > 0) {
      return `Almost there. Complete the remaining ${missingCount} ${missingCount === 1 ? 'item' : 'items'} to reach 100%.`
    }
    return 'Almost there. Complete the remaining details to reach 100%.'
  }
  if (completion >= 40) {
    return 'Good progress. Complete the remaining sections to improve your job matches and career roadmap.'
  }
  return 'Get started by adding your personal details, education, and key skills to unlock tailored matches.'
}

/**
 * Page header: identity avatar (upload/remove), the edit/save and upload-resume
 * actions, and the profile-completeness bar.
 *
 * Avatar mutations live here because they own a confirm dialog and a local
 * spinner; the resulting URL is pushed up so the shared profile state (and the
 * cached user in `secureStorage`) stays in step.
 */
export default function ProfileHeader({
  profile,
  editing,
  isDirty = true,
  savingProfile,
  onToggleEdit,
  onSaveProfile,
  uploadingResume = false,
  parsingResume = false,
  parseStatus = null,
  onOpenUploadModal,
  statusMessage = '',
  statusType = 'info',
  hasActiveUploadStatus = false,
  completion,
  missingItems = [],
  onJumpToSection,
  completionLoading,
  onProfilePictureChange,
  toast,
}) {
  const [uploadingAvatar, setUploadingAvatar] = useState(false)
  const [avatarDeleteDialogOpen, setAvatarDeleteDialogOpen] = useState(false)
  const [deletingAvatar, setDeletingAvatar] = useState(false)
  const [avatarDeleteError, setAvatarDeleteError] = useState('')
  const completenessLabelId = useId()

  const handleAvatarUpload = async (e) => {
    const file = e.target.files[0]
    if (!file) return

    setUploadingAvatar(true)
    const formData = new FormData()
    formData.append('file', file)

    try {
      const response = await api.post('/api/auth/profile/picture', formData, {
        headers: {
          'Content-Type': 'multipart/form-data',
        },
      })
      if (response.data && response.data.profile_picture_url) {
        onProfilePictureChange(response.data.profile_picture_url)

        // Update global secureStorage user info
        const storedUser = secureStorage.getItem('user')
        if (storedUser) {
          storedUser.profile_picture_url = response.data.profile_picture_url
          secureStorage.setItem('user', storedUser)
          window.dispatchEvent(new Event('userProfileUpdated'))
        }

        toast.success('Profile picture updated successfully')
      }
    } catch (err) {
      logApiFailure('Error uploading profile picture:', err)
      toast.error(getApiError(err, 'Failed to upload profile picture'))
    } finally {
      setUploadingAvatar(false)
    }
  }

  const openAvatarDeleteDialog = () => {
    setAvatarDeleteError('')
    setAvatarDeleteDialogOpen(true)
  }

  const closeAvatarDeleteDialog = () => {
    if (deletingAvatar) return
    setAvatarDeleteDialogOpen(false)
    setAvatarDeleteError('')
  }

  const performAvatarDelete = async () => {
    try {
      setAvatarDeleteError('')
      setDeletingAvatar(true)
      await api.delete('/api/auth/profile/picture')
      onProfilePictureChange('')

      // Update global secureStorage user info
      const storedUser = secureStorage.getItem('user')
      if (storedUser) {
        storedUser.profile_picture_url = ''
        secureStorage.setItem('user', storedUser)
        window.dispatchEvent(new Event('userProfileUpdated'))
      }

      toast.success('Profile picture removed')
      setAvatarDeleteError('')
      setAvatarDeleteDialogOpen(false)
    } catch (err) {
      logApiFailure('Error deleting profile picture:', err)
      setAvatarDeleteError(getApiError(err, 'Failed to remove profile picture'))
    } finally {
      setDeletingAvatar(false)
    }
  }

  const buttonClass = 'app-btn-primary'
  const isServerProcessing = parseStatus === 'processing'
  const isServerFailed = parseStatus === 'failed'
  const uploadBusy = uploadingResume || parsingResume || isServerProcessing

  const headerBanner = (() => {
    if (statusMessage) {
      return {
        tone: statusType || 'info',
        message: statusMessage,
        spinning: (uploadingResume || parsingResume) && statusType !== 'error',
      }
    }
    if (!hasActiveUploadStatus && isServerProcessing) {
      return {
        tone: 'info',
        message:
          'Resume parsing is in progress. Your existing profile remains visible until the update finishes.',
        spinning: true,
      }
    }
    if (!hasActiveUploadStatus && isServerFailed) {
      return {
        tone: 'error',
        message:
          'Your latest resume upload failed to parse. Previous profile data remains visible — upload a replacement file to try again.',
        spinning: false,
      }
    }
    return null
  })()

  return (
    <>
      <div className="mb-8">
        <div className="flex items-center justify-between mb-4">
          <div>
            <p className="eyebrow mb-2">Account</p>
            <h1 className="app-page-title">My Profile</h1>
            <p className="app-page-subtitle">Manage your academic and professional identity</p>
          </div>
          <div className="relative group w-20 h-20 shrink-0">
            <div className="w-full h-full rounded-pill overflow-hidden border-2 border-surface-raised shadow-soft bg-gradient-to-br from-primary-400 to-primary-600 flex items-center justify-center">
              {profile.profile_picture_url ? (
                <img
                  src={profile.profile_picture_url.startsWith("http") ? profile.profile_picture_url : `${api.defaults.baseURL || ""}${profile.profile_picture_url}`}
                  alt="Profile Avatar"
                  className="w-full h-full object-cover"
                />
              ) : (
                <User className="w-10 h-10 text-white" />
              )}
            </div>

            <div className="absolute inset-0 bg-black/60 rounded-pill opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-200 flex items-center justify-center gap-2">
              <FileUploadButton
                accept="image/*"
                onChange={handleAvatarUpload}
                disabled={uploadingAvatar}
                aria-label="Upload Photo"
                className="cursor-pointer p-1.5 bg-primary-600 text-white rounded-pill hover:bg-primary-700 transition focus:outline-none focus:ring-2 focus:ring-primary-500"
                title="Upload Photo"
              >
                <Camera className="w-4 h-4" aria-hidden="true" />
              </FileUploadButton>
              {profile.profile_picture_url && (
                <button
                  type="button"
                  onClick={openAvatarDeleteDialog}
                  aria-label="Remove Photo"
                  className="app-btn-danger h-auto p-1.5 rounded-pill"
                  title="Remove Photo"
                >
                  <Trash2 className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
            </div>

            {uploadingAvatar && (
              <div className="absolute inset-0 bg-black/40 rounded-pill flex items-center justify-center">
                <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-pill animate-spin"></div>
              </div>
            )}
          </div>
        </div>

        {/* Action Buttons & Saved Location */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={onToggleEdit}
              disabled={editing && savingProfile}
              className={`inline-flex items-center justify-center gap-2 whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-60 ${editing ? 'app-btn-secondary' : 'app-btn-primary'}`}
            >
              <Edit2 className="h-4 w-4 shrink-0" />
              {editing ? 'Cancel' : 'Edit Profile'}
            </button>
            <button
              type="button"
              onClick={onOpenUploadModal}
              disabled={uploadBusy}
              className="app-btn-secondary inline-flex items-center justify-center gap-2 whitespace-nowrap focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {uploadBusy ? <Spinner className="h-4 w-4" /> : <Upload className="h-4 w-4 shrink-0" aria-hidden="true" />}
              <span>Upload Resume</span>
            </button>
            {editing && (
              <button
                type="button"
                onClick={onSaveProfile}
                disabled={savingProfile || !isDirty}
                aria-busy={savingProfile}
                className={`${buttonClass} disabled:cursor-not-allowed disabled:opacity-60`}
              >
                Save Changes
              </button>
            )}
          </div>
          {profile.location && (
            <div className="inline-flex items-center gap-1.5 text-caption font-medium text-ink-muted">
              <MapPin className="h-4 w-4 shrink-0 text-ink-subtle" aria-hidden="true" />
              <span>{profile.location}</span>
            </div>
          )}
        </div>

        {/* Result of the header upload or active server parse state. */}
        {headerBanner && (
          <p
            role={headerBanner.tone === 'error' ? 'alert' : 'status'}
            className={`mt-4 flex items-start gap-2 rounded-card border px-3 py-2 text-caption ${
              headerBanner.tone === 'error'
                ? 'border-error/25 bg-error/10 text-error-ink'
                : headerBanner.tone === 'success'
                  ? 'border-success/25 bg-success/10 text-success-ink'
                  : 'border-primary-500/25 bg-primary-500/10 text-primary-700 dark:text-primary-300'
            }`}
          >
            {headerBanner.tone === 'error' ? (
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : headerBanner.spinning ? (
              <Spinner className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            ) : null}
            <span>{headerBanner.message}</span>
          </p>
        )}

        {/* Profile Completeness */}
        <div className="mt-6 pt-6 border-t border-hairline">
          {completionLoading ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="h-4 w-40 animate-pulse rounded-card bg-surface-sunken" />
                <div className="h-6 w-12 animate-pulse rounded-card bg-surface-sunken" />
              </div>
              <div className="h-2 w-full animate-pulse rounded-pill bg-surface-sunken" />
              <div className="h-4 w-3/4 animate-pulse rounded-card bg-surface-sunken" />
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between mb-2">
                <span id={completenessLabelId} className="app-label">Profile Completeness</span>
                <span className="text-title text-primary-600 dark:text-primary-400 tabular-nums">{completion}%</span>
              </div>
              <ProgressBar
                role="progressbar"
                value={completion}
                min={0}
                max={100}
                labelledBy={completenessLabelId}
                className="w-full bg-surface-sunken rounded-pill h-2 overflow-hidden"
                barClassName="h-full bg-primary-500 rounded-pill transition-all duration-300"
              />
              <p className="text-caption text-ink-muted mt-2">
                {getCompletionGuidance(completion, missingItems.length)}
              </p>
              {completion < 100 && missingItems.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 mt-3">
                  {missingItems.slice(0, 3).map((item, idx) => (
                    <button
                      key={item.id || `${item.anchor}-${item.label}`}
                      type="button"
                      onClick={() => onJumpToSection?.(item.anchor, item)}
                      className={`inline-flex items-center gap-1.5 rounded-card px-3 py-1.5 text-caption font-medium transition-colors ${
                        idx === 0
                          ? 'bg-primary-500/10 text-primary-700 hover:bg-primary-500/15 dark:text-primary-300'
                          : 'border border-hairline bg-surface-sunken text-ink hover:border-primary-500/40 hover:text-primary-700 dark:hover:text-primary-300'
                      }`}
                    >
                      <PlusCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {item.section ? `${item.label} (${item.section})` : item.label}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={avatarDeleteDialogOpen}
        title="Remove profile picture?"
        message="Your current profile picture will be removed and your initials avatar will be shown instead."
        error={avatarDeleteError}
        confirmLabel="Remove"
        destructive
        loading={deletingAvatar}
        onConfirm={performAvatarDelete}
        onClose={closeAvatarDeleteDialog}
      />
    </>
  )
}
