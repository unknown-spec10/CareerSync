import { useEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import api from '../../../shared/api/api'
import CoverLetterComposer from '../../../shared/components/CoverLetterComposer'
import LiveRegion from '../../../shared/components/LiveRegion'
import Modal from '../../../shared/components/Modal'
import { useBusyAction } from '../../../shared/hooks/useBusyAction'
import { getApiError } from '../../../shared/utils/apiError'
import { focusFirstInvalidField } from '../../../shared/utils/formA11y'
import {
  serializeInterviewDateTime,
  toDateInputValue,
  toTimeInputValue,
} from '../../../shared/utils/calendarExport'
import ApplicationFormFields, {
  EMPTY_EXTERNAL_FORM,
  validateExternalUrl,
} from './ApplicationFormFields'
import CalendarExportActions from './CalendarExportActions'

function buildDetailForm(app) {
  if (!app) return EMPTY_EXTERNAL_FORM
  const normalized = String(app.status || 'applied').toLowerCase()
  const mappedStatus =
    normalized === 'interview'
      ? 'interviewing'
      : normalized === 'reviewing'
        ? 'under_review'
        : normalized
  return {
    external_title: app.job_title || app.title || '',
    external_company: app.company || app.company_name || '',
    status: mappedStatus,
    interview_date: toDateInputValue(app.interview_date),
    interview_time: toTimeInputValue(app.interview_date),
    salary_range: app.salary_range || '',
    external_url: app.external_url || '',
    student_notes: app.student_notes || '',
    cover_letter: app.cover_letter || '',
  }
}

export default function ApplicationDetailsModal({
  target,
  deletingExternal,
  onClose,
  onRequestDelete,
  onSaved,
}) {
  const [form, setForm] = useState(() => buildDetailForm(target))
  const [fieldErrors, setFieldErrors] = useState({})
  const [submitError, setSubmitError] = useState('')
  const [saving, setSaving] = useState(false)
  const [coverGenerating, setCoverGenerating] = useState(false)
  const [closeBlockedMessage, setCloseBlockedMessage] = useState('')
  const [prevTarget, setPrevTarget] = useState(target)
  const titleRef = useRef(null)
  const companyRef = useRef(null)
  const urlRef = useRef(null)

  if (target !== prevTarget) {
    setPrevTarget(target)
    if (target) {
      setForm(buildDetailForm(target))
      setFieldErrors({})
      setSubmitError('')
      setCloseBlockedMessage('')
      setCoverGenerating(false)
    }
  }

  const isExternal = Boolean(target && (target.is_external || target.job_id == null))
  const normalizedStatus = String(target?.status || 'applied').toLowerCase()
  const isTerminalForWithdraw = ['accepted', 'declined', 'rejected'].includes(normalizedStatus)
  const calendarInterviewDate = serializeInterviewDateTime(
    form.interview_date,
    form.interview_time
  )
  const calendarApplication =
    target && calendarInterviewDate
      ? {
          ...target,
          job_title: isExternal ? form.external_title : target.job_title || target.title,
          company: isExternal ? form.external_company : target.company || target.company_name,
          interview_date: calendarInterviewDate,
          student_notes: form.student_notes,
          external_url: isExternal ? form.external_url : target.external_url,
        }
      : null

  const busy = saving || deletingExternal || coverGenerating
  const deleteAction = useBusyAction(deletingExternal, {
    disabled: saving || coverGenerating,
  })
  const cancelAction = useBusyAction(busy)
  const saveAction = useBusyAction(saving, {
    disabled: deletingExternal || coverGenerating,
  })
  const liveMessage =
    (busy ? closeBlockedMessage : '') ||
    (saving ? 'Saving application details…' : '')

  // Clear blocked-close notices once the work that blocked closing finishes so
  // a stale message is not re-announced when the modal is reopened.
  useEffect(() => {
    if (!busy) setCloseBlockedMessage('')
  }, [busy])

  const handleClose = () => {
    if (saving) {
      setCloseBlockedMessage('Saving changes. Closing is paused until it finishes.')
      return
    }
    if (deletingExternal) {
      setCloseBlockedMessage('Deleting application. Closing is paused until it finishes.')
      return
    }
    if (coverGenerating) {
      setCloseBlockedMessage('Cover letter draft in progress. Closing is paused until it finishes.')
      return
    }
    setFieldErrors({})
    setSubmitError('')
    setCloseBlockedMessage('')
    onClose()
  }

  const handleFieldChange = (field, value) => {
    setForm((prev) => ({
      ...prev,
      [field]: value,
      ...(field === 'interview_date' && !value ? { interview_time: '' } : {}),
    }))
    if (fieldErrors[field]) {
      setFieldErrors((prev) => ({ ...prev, [field]: '' }))
    }
    if (submitError) setSubmitError('')
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!target || saving || deletingExternal || coverGenerating) return

    const currentStatus = String(target.status || 'applied').toLowerCase()
    const normalizedCurrentStatus =
      currentStatus === 'interview'
        ? 'interviewing'
        : currentStatus === 'reviewing'
          ? 'under_review'
          : currentStatus
    const payload = {
      status: form.status || normalizedCurrentStatus,
      interview_date: serializeInterviewDateTime(
        form.interview_date,
        form.interview_time
      ),
      salary_range: form.salary_range.trim() || null,
      student_notes: form.student_notes.trim() || null,
    }
    if (isExternal) {
      const title = form.external_title.trim()
      const company = form.external_company.trim()
      const nextErrors = {}
      if (!title) nextErrors.external_title = 'Please enter a job title.'
      if (!company) nextErrors.external_company = 'Please enter a company name.'
      const urlError = validateExternalUrl(form.external_url)
      if (urlError) nextErrors.external_url = urlError
      if (Object.keys(nextErrors).length > 0) {
        setFieldErrors(nextErrors)
        setSubmitError('')
        focusFirstInvalidField(
          {
            external_title: titleRef,
            external_company: companyRef,
            external_url: urlRef,
          },
          nextErrors
        )
        return
      }
      payload.external_title = title
      payload.external_company = company
      payload.external_url = form.external_url.trim() || null
    }
    payload.cover_letter = form.cover_letter.trim() || null

    setFieldErrors({})
    setSubmitError('')
    setCloseBlockedMessage('')
    setSaving(true)
    try {
      await api.patch(`/api/student/applications/${target.application_id}`, payload)
      setFieldErrors({})
      setSubmitError('')
      onClose()
      await onSaved()
    } catch (err) {
      console.error(err)
      setSubmitError(
        getApiError(err, 'Failed to save application details. Please try again.')
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      isOpen={Boolean(target)}
      onClose={handleClose}
      title={`Application Details — ${target?.company || target?.job_title || 'Application'}`}
      error={submitError}
      size="md"
      className="!max-w-[660px]"
      closeOnOverlayClick={!busy}
      footer={
        <div className="flex items-center justify-between gap-3">
          <div>
            {isExternal && (
              <button
                type="button"
                {...deleteAction.getButtonProps({
                  onClick: () => onRequestDelete(target),
                })}
                className="inline-flex items-center gap-1.5 rounded-card border border-error/40 px-3 py-2 text-caption font-medium text-error-ink transition-colors hover:bg-error/10 cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                Delete
              </button>
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              {...cancelAction.getButtonProps({ onClick: handleClose, onBlocked: handleClose })}
              className="app-btn-secondary app-btn-sm cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="application-details-form"
              {...saveAction.getButtonProps()}
              className="app-btn-primary app-btn-sm cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </div>
      }
    >
      <LiveRegion message={liveMessage} />
      <ApplicationFormFields
        formId="application-details-form"
        idPrefix="detail"
        values={form}
        onFieldChange={handleFieldChange}
        fieldErrors={fieldErrors}
        fieldRefs={{
          external_title: titleRef,
          external_company: companyRef,
          external_url: urlRef,
        }}
        noValidate
        onSubmit={handleSubmit}
        showExternalFields={isExternal}
        readOnlyStatus={normalizedStatus}
        disableWithdrawn={isTerminalForWithdraw}
        placeholders={{
          notes: 'Focus areas, interview feedback, or follow-up tasks...',
        }}
      >
        {calendarApplication && (
          <div className="rounded-card border border-hairline bg-surface-sunken px-3 py-2.5">
            <CalendarExportActions application={calendarApplication} />
          </div>
        )}
        <CoverLetterComposer
          jobId={isExternal ? null : target?.job_id ?? null}
          showJobDescriptionInput={isExternal}
          jobTitle={form.external_title}
          companyName={form.external_company}
          value={form.cover_letter}
          onChange={(val) => {
            setForm((prev) => ({ ...prev, cover_letter: val }))
            if (submitError) setSubmitError('')
          }}
          disabled={saving || deletingExternal || coverGenerating}
          onGeneratingChange={setCoverGenerating}
          rows={5}
          helperText={
            isExternal
              ? 'Draft, refine, and copy your cover letter for the external career portal, then save it with this application.'
              : 'Draft or refine your cover letter and save it with this application.'
          }
        />
      </ApplicationFormFields>
    </Modal>
  )
}
