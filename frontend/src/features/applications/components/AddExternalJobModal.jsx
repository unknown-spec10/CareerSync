import { useEffect, useRef, useState } from 'react'
import api from '../../../shared/api/api'
import CoverLetterComposer from '../../../shared/components/CoverLetterComposer'
import LiveRegion from '../../../shared/components/LiveRegion'
import Modal from '../../../shared/components/Modal'
import { useBusyAction } from '../../../shared/hooks/useBusyAction'
import { getApiError } from '../../../shared/utils/apiError'
import { focusFirstInvalidField } from '../../../shared/utils/formA11y'
import { serializeInterviewDateTime } from '../../../shared/utils/calendarExport'
import ApplicationFormFields, {
  EMPTY_EXTERNAL_FORM,
  validateExternalUrl,
} from './ApplicationFormFields'

export default function AddExternalJobModal({ isOpen, onClose, onCreated }) {
  const [form, setForm] = useState(EMPTY_EXTERNAL_FORM)
  const [fieldErrors, setFieldErrors] = useState({})
  const [submitError, setSubmitError] = useState('')
  const [creating, setCreating] = useState(false)
  const [coverGenerating, setCoverGenerating] = useState(false)
  const [closeBlockedMessage, setCloseBlockedMessage] = useState('')
  const [prevOpen, setPrevOpen] = useState(isOpen)
  const titleRef = useRef(null)
  const companyRef = useRef(null)
  const urlRef = useRef(null)

  if (isOpen !== prevOpen) {
    setPrevOpen(isOpen)
    if (isOpen) {
      setForm(EMPTY_EXTERNAL_FORM)
      setFieldErrors({})
      setSubmitError('')
      setCloseBlockedMessage('')
      setCoverGenerating(false)
    }
  }

  const busy = creating || coverGenerating
  const cancelAction = useBusyAction(busy)
  const submitAction = useBusyAction(creating, { disabled: coverGenerating })
  const liveMessage =
    (busy ? closeBlockedMessage : '') ||
    (creating ? 'Adding external application…' : '')

  // Clear blocked-close notices once the work that blocked closing finishes so
  // a stale message is not re-announced when the modal is reopened.
  useEffect(() => {
    if (!busy) setCloseBlockedMessage('')
  }, [busy])

  const handleClose = () => {
    if (creating) {
      setCloseBlockedMessage('Submission in progress. Closing is paused until it finishes.')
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
    if (creating || coverGenerating) return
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

    setFieldErrors({})
    setSubmitError('')
    setCloseBlockedMessage('')
    setCreating(true)
    try {
      await api.post('/api/student/applications/external', {
        external_title: title,
        external_company: company,
        status: form.status || 'applied',
        interview_date: serializeInterviewDateTime(
          form.interview_date,
          form.interview_time
        ),
        salary_range: form.salary_range.trim() || null,
        external_url: form.external_url.trim() || null,
        student_notes: form.student_notes.trim() || null,
        cover_letter: form.cover_letter.trim() || null,
      })
      setForm(EMPTY_EXTERNAL_FORM)
      setFieldErrors({})
      setSubmitError('')
      onClose()
      await onCreated()
    } catch (err) {
      console.error(err)
      setSubmitError(
        getApiError(err, 'Failed to add external application. Please try again.')
      )
    } finally {
      setCreating(false)
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title="Add External Job"
      error={submitError}
      size="md"
      className="!max-w-[660px]"
      closeOnOverlayClick={!busy}
      footer={
        <div className="flex items-center justify-end gap-3">
          <button
            type="button"
            {...cancelAction.getButtonProps({ onClick: handleClose, onBlocked: handleClose })}
            className="app-btn-secondary app-btn-sm cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="add-external-job-form"
            {...submitAction.getButtonProps()}
            className="app-btn-primary app-btn-sm cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {creating ? 'Adding...' : 'Add Application'}
          </button>
        </div>
      }
    >
      <LiveRegion message={liveMessage} />
      <ApplicationFormFields
        formId="add-external-job-form"
        idPrefix="ext"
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
        showExternalFields
        placeholders={{
          title: 'e.g. Software Engineer',
          company: 'e.g. Stripe',
          notes: 'Interview prep topics, recruiter contact, or key requirements...',
        }}
      >
        <CoverLetterComposer
          showJobDescriptionInput
          jobTitle={form.external_title}
          companyName={form.external_company}
          value={form.cover_letter}
          onChange={(val) => setForm((prev) => ({ ...prev, cover_letter: val }))}
          disabled={creating || coverGenerating}
          onGeneratingChange={setCoverGenerating}
          rows={5}
          helperText="Draft, refine, and copy your cover letter for the external career portal, then save it with this application."
        />
      </ApplicationFormFields>
    </Modal>
  )
}
