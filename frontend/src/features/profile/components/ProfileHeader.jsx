import { useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { AlertTriangle, Camera, Edit2, Trash2, Upload, User } from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import secureStorage from '../../../shared/utils/secureStorage'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import Spinner from '../../../shared/components/Spinner'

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
  savingProfile,
  onToggleEdit,
  onSaveProfile,
  uploadingResume,
  parsingResume,
  onResumeUpload,
  statusMessage = '',
  statusType = 'info',
  completion,
  completionLoading,
  onProfilePictureChange,
  toast,
}) {
  const [uploadingAvatar, setUploadingAvatar] = useState(false)
  const [avatarDeleteDialogOpen, setAvatarDeleteDialogOpen] = useState(false)
  const [deletingAvatar, setDeletingAvatar] = useState(false)

  // Both upload controls are labels around a hidden file input. A `hidden`
  // input is out of the tab order, so the label is the keyboard-facing control:
  // it takes focus, has an accessible name, and forwards Enter/Space to the
  // input. Without this, keyboard users cannot reach either upload at all.
  const avatarInputRef = useRef(null)
  const resumeInputRef = useRef(null)
  const activateFileInput = (inputRef) => (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      inputRef.current?.click()
    }
  }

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

  const performAvatarDelete = async () => {
    try {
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
      setAvatarDeleteDialogOpen(false)
    } catch (err) {
      logApiFailure('Error deleting profile picture:', err)
      toast.error(getApiError(err, 'Failed to remove profile picture'))
    } finally {
      setDeletingAvatar(false)
    }
  }

  const buttonClass = 'app-btn-primary'

  return (
    <>
      <div className="mb-8">
        <div className="flex items-center justify-between mb-4">
          <div>
            <p className="eyebrow mb-2">Account</p>
            <h1 className="app-page-title">My Profile</h1>
            <p className="app-page-subtitle">Manage your academic and professional identity</p>
          </div>
          <div className="relative group w-20 h-20 flex-shrink-0">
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

            <div className="absolute inset-0 bg-black/60 rounded-pill opacity-0 group-hover:opacity-100 transition-opacity duration-200 flex items-center justify-center gap-2">
              <label
                role="button"
                tabIndex={0}
                aria-label="Upload Photo"
                onKeyDown={activateFileInput(avatarInputRef)}
                className="cursor-pointer p-1.5 bg-primary-600 text-white rounded-pill hover:bg-primary-700 transition focus:outline-none focus:ring-2 focus:ring-primary-500"
                title="Upload Photo"
              >
                <Camera className="w-4 h-4" aria-hidden="true" />
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleAvatarUpload}
                  className="hidden"
                  disabled={uploadingAvatar}
                />
              </label>
              {profile.profile_picture_url && (
                <button
                  type="button"
                  onClick={() => setAvatarDeleteDialogOpen(true)}
                  className="p-1.5 bg-error text-white rounded-pill hover:bg-error/90 transition"
                  title="Remove Photo"
                >
                  <Trash2 className="w-4 h-4" />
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

        {/* Action Buttons */}
        <div className="flex flex-wrap gap-3 mt-6">
          <motion.button
            whileHover={{ scale: 1.02 }}
            whileTap={{ scale: 0.98 }}
            onClick={onToggleEdit}
            className={`inline-flex items-center justify-center gap-2 whitespace-nowrap ${editing ? 'app-btn-secondary' : 'app-btn-primary'}`}
          >
            <Edit2 className="h-4 w-4 shrink-0" />
            {editing ? 'Cancel' : 'Edit Profile'}
          </motion.button>
          <label
            role="button"
            tabIndex={0}
            aria-label="Upload Resume"
            onKeyDown={activateFileInput(resumeInputRef)}
            className="app-btn-secondary inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap focus:outline-none focus:ring-2 focus:ring-primary-500"
          >
            {uploadingResume || parsingResume ? <Spinner className="h-4 w-4" /> : <Upload className="h-4 w-4 shrink-0" aria-hidden="true" />}
            <span>Upload Resume</span>
            <input
              ref={resumeInputRef}
              type="file"
              accept=".pdf,.docx,.txt"
              onChange={onResumeUpload}
              disabled={uploadingResume || parsingResume}
              hidden
            />
          </label>
          {editing && (
            <motion.button
              whileHover={{ scale: 1.02 }}
              onClick={onSaveProfile}
              disabled={savingProfile}
              aria-busy={savingProfile}
              className={`${buttonClass} disabled:cursor-not-allowed disabled:opacity-60`}
            >
              Save Changes
            </motion.button>
          )}
        </div>

        {/* Result of the header upload. The hook owns the message; this is the
            only surface rendering it for an attempt started here. */}
        {statusMessage && (
          <p
            role={statusType === 'error' ? 'alert' : 'status'}
            className={`mt-4 flex items-start gap-2 rounded-card border px-3 py-2 text-caption ${
              statusType === 'error'
                ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300'
                : 'border-hairline bg-surface-sunken text-ink-muted'
            }`}
          >
            {statusType === 'error' && <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span>{statusMessage}</span>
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
                <span className="app-label">Profile Completeness</span>
                <span className="text-title text-primary-600 dark:text-primary-400">{completion}%</span>
              </div>
              <div className="w-full bg-surface-sunken rounded-pill h-2 overflow-hidden">
                <div className="h-full bg-primary-500 rounded-pill" style={{ width: `${completion}%` }} />
              </div>
              <p className="text-caption text-ink-muted mt-2">
                Almost there! Complete the remaining sections to unlock personalized AI career roadmaps.
              </p>
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={avatarDeleteDialogOpen}
        title="Remove profile picture?"
        message="Your current profile picture will be removed and your initials avatar will be shown instead."
        confirmLabel="Remove"
        destructive
        loading={deletingAvatar}
        onConfirm={performAvatarDelete}
        onClose={() => !deletingAvatar && setAvatarDeleteDialogOpen(false)}
      />
    </>
  )
}
