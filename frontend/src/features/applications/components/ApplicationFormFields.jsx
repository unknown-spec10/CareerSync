import { STAGE_OPTIONS } from './ApplicationTracker'

const INPUT_CLASS =
  'w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40'

const READ_ONLY_STATUS_LABELS = {
  accepted: 'Accepted',
  declined: 'Offer declined',
  under_review: 'Under review',
  shortlisted: 'Shortlisted',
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
  children,
}) {
  const readOnlyLabel = readOnlyStatus ? READ_ONLY_STATUS_LABELS[readOnlyStatus] : null

  return (
    <form id={formId} onSubmit={onSubmit} className="flex flex-col gap-4">
      {showExternalFields && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${idPrefix}-job-title`} className="text-caption font-medium text-ink">
              Job Title
            </label>
            <input
              id={`${idPrefix}-job-title`}
              type="text"
              required
              maxLength={255}
              value={values.external_title}
              onChange={(e) => onFieldChange('external_title', e.target.value)}
              placeholder={placeholders.title}
              className={INPUT_CLASS}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${idPrefix}-company`} className="text-caption font-medium text-ink">
              Company
            </label>
            <input
              id={`${idPrefix}-company`}
              type="text"
              required
              maxLength={255}
              value={values.external_company}
              onChange={(e) => onFieldChange('external_company', e.target.value)}
              placeholder={placeholders.company}
              className={INPUT_CLASS}
            />
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${idPrefix}-stage`} className="text-caption font-medium text-ink">
            Stage
          </label>
          <select
            id={`${idPrefix}-stage`}
            value={values.status}
            onChange={(e) => onFieldChange('status', e.target.value)}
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
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${idPrefix}-interview-date`} className="text-caption font-medium text-ink">
            Interview Date
          </label>
          <input
            id={`${idPrefix}-interview-date`}
            type="date"
            value={values.interview_date}
            onChange={(e) => onFieldChange('interview_date', e.target.value)}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div className={`grid grid-cols-1 gap-4 ${showExternalFields ? 'sm:grid-cols-2' : ''}`}>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${idPrefix}-salary`} className="text-caption font-medium text-ink">
            Salary Range
          </label>
          <input
            id={`${idPrefix}-salary`}
            type="text"
            maxLength={120}
            value={values.salary_range}
            onChange={(e) => onFieldChange('salary_range', e.target.value)}
            placeholder="e.g. $135k - $155k"
            className={INPUT_CLASS}
          />
        </div>
        {showExternalFields && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${idPrefix}-url`} className="text-caption font-medium text-ink">
              External Job URL
            </label>
            <input
              id={`${idPrefix}-url`}
              type="url"
              maxLength={1000}
              value={values.external_url}
              onChange={(e) => onFieldChange('external_url', e.target.value)}
              placeholder="https://company.com/careers"
              className={INPUT_CLASS}
            />
          </div>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-notes`} className="text-caption font-medium text-ink">
          Student Notes
        </label>
        <textarea
          id={`${idPrefix}-notes`}
          rows={3}
          maxLength={5000}
          value={values.student_notes}
          onChange={(e) => onFieldChange('student_notes', e.target.value)}
          placeholder={placeholders.notes}
          className={INPUT_CLASS}
        />
      </div>
      {children}
    </form>
  )
}
