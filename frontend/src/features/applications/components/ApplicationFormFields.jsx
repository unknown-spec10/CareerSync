import FormField from '../../../shared/components/FormField'
import { STAGE_OPTIONS } from './ApplicationTracker'
import { getLocalTimeZoneAbbr } from '../../../shared/utils/calendarExport'

const INPUT_CLASS =
  'w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40'
const LABEL_CLASS = 'mb-1.5 block text-caption font-medium text-ink'

const READ_ONLY_STATUS_LABELS = {
  accepted: 'Accepted',
  declined: 'Offer declined',
  under_review: 'Under review',
  shortlisted: 'Shortlisted',
}

export const EMPTY_EXTERNAL_FORM = {
  external_title: '',
  external_company: '',
  status: 'applied',
  interview_date: '',
  interview_time: '',
  salary_range: '',
  external_url: '',
  student_notes: '',
  cover_letter: '',
}

export function validateExternalUrl(value) {
  const trimmed = String(value || '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Enter a full http(s) URL (for example https://company.com/careers).'
    }
    return ''
  } catch {
    return 'Enter a full http(s) URL (for example https://company.com/careers).'
  }
}

export default function ApplicationFormFields({
  formId,
  idPrefix,
  values,
  onFieldChange,
  onSubmit,
  showExternalFields = true,
  readOnlyStatus,
  disableWithdrawn = false,
  placeholders = {},
  fieldErrors = {},
  fieldRefs = {},
  noValidate = false,
  children,
}) {
  const readOnlyLabel = readOnlyStatus ? READ_ONLY_STATUS_LABELS[readOnlyStatus] : null
  const change = (field) => (e) => onFieldChange(field, e.target.value)
  const timeZoneAbbr = String(getLocalTimeZoneAbbr() || '').trim()
  const timeZoneBadgeId = timeZoneAbbr ? `${idPrefix}-interview-timezone` : undefined

  return (
    <form
      id={formId}
      onSubmit={onSubmit}
      noValidate={noValidate}
      className="flex flex-col gap-4"
    >
      {showExternalFields && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField
            ref={fieldRefs.external_title}
            id={`${idPrefix}-job-title`}
            label="Job Title"
            labelClassName={LABEL_CLASS}
            type="text"
            required
            aria-required="true"
            maxLength={255}
            value={values.external_title}
            onChange={change('external_title')}
            error={fieldErrors.external_title}
            placeholder={placeholders.title}
            className={INPUT_CLASS}
          />
          <FormField
            ref={fieldRefs.external_company}
            id={`${idPrefix}-company`}
            label="Company"
            labelClassName={LABEL_CLASS}
            type="text"
            required
            aria-required="true"
            maxLength={255}
            value={values.external_company}
            onChange={change('external_company')}
            error={fieldErrors.external_company}
            placeholder={placeholders.company}
            className={INPUT_CLASS}
          />
        </div>
      )}

      <FormField
        id={`${idPrefix}-stage`}
        as="select"
        label="Stage"
        labelClassName={LABEL_CLASS}
        value={values.status}
        onChange={change('status')}
        className={INPUT_CLASS}
      >
        {readOnlyLabel && <option value={readOnlyStatus}>{readOnlyLabel}</option>}
        {STAGE_OPTIONS.map((option) => (
          <option
            key={option.value}
            value={option.value}
            disabled={disableWithdrawn && option.value === 'withdrawn'}
          >
            {option.label}
          </option>
        ))}
      </FormField>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <FormField
          id={`${idPrefix}-interview-date`}
          label="Interview Date"
          labelClassName={LABEL_CLASS}
          type="date"
          value={values.interview_date}
          onChange={change('interview_date')}
          className={INPUT_CLASS}
        />
        <div>
          <label htmlFor={`${idPrefix}-interview-time`} className={LABEL_CLASS}>
            Interview Time <span className="font-normal text-ink-subtle">(optional)</span>
          </label>
          <div className="flex items-center gap-2">
            <input
              id={`${idPrefix}-interview-time`}
              type="time"
              aria-describedby={timeZoneBadgeId}
              value={values.interview_time ?? ''}
              onChange={change('interview_time')}
              className={INPUT_CLASS}
            />
            {timeZoneAbbr && (
              <span
                id={timeZoneBadgeId}
                data-testid={`${idPrefix}-interview-timezone`}
                title={`Local timezone (${timeZoneAbbr})`}
                className="shrink-0 rounded-card border border-hairline bg-surface-sunken px-2.5 py-2 text-caption font-medium text-ink-muted"
              >
                <span className="sr-only">Local timezone: </span>
                {timeZoneAbbr}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className={`grid grid-cols-1 gap-4 ${showExternalFields ? 'sm:grid-cols-2' : ''}`}>
        <FormField
          id={`${idPrefix}-salary`}
          label="Salary Range"
          labelClassName={LABEL_CLASS}
          type="text"
          maxLength={120}
          value={values.salary_range}
          onChange={change('salary_range')}
          placeholder="e.g. $135k - $155k"
          className={INPUT_CLASS}
        />
        {showExternalFields && (
          <FormField
            ref={fieldRefs.external_url}
            id={`${idPrefix}-url`}
            label="External Job URL"
            labelClassName={LABEL_CLASS}
            type="url"
            maxLength={1000}
            value={values.external_url}
            onChange={change('external_url')}
            error={fieldErrors.external_url}
            placeholder="https://company.com/careers"
            className={INPUT_CLASS}
          />
        )}
      </div>

      <FormField
        id={`${idPrefix}-notes`}
        as="textarea"
        label="Student Notes"
        labelClassName={LABEL_CLASS}
        rows={3}
        maxLength={5000}
        value={values.student_notes}
        onChange={change('student_notes')}
        placeholder={placeholders.notes}
        className={INPUT_CLASS}
      />
      {children}
    </form>
  )
}
