import DatePicker from './DatePicker'

/**
 * App-themed calendar start/end date fields shared by education and experience.
 *
 * Values stay ISO `YYYY-MM-DD`, and an ongoing entry stores the sentinel
 * `Present` in the end-date field.
 */
export default function DateRangeFields({
  idPrefix,
  startDate,
  endDate,
  endPresent,
  presentLabel = 'Present (currently ongoing)',
  onStartChange,
  onEndChange,
  onEndPresentChange,
  endError,
  endRef,
}) {
  const startId = `${idPrefix}-start-date`
  const endId = `${idPrefix}-end-date`
  const presentId = `${idPrefix}-end-present`

  return (
    <>
      <DatePicker
        id={startId}
        label="Start Date"
        value={startDate}
        onChange={onStartChange}
      />
      <div>
        <DatePicker
          ref={endRef}
          id={endId}
          label="End Date"
          value={endPresent ? '' : endDate}
          min={startDate}
          disabled={endPresent}
          onChange={onEndChange}
          error={endError}
        />
        <label
          htmlFor={presentId}
          className="mt-2 flex items-center gap-2 text-caption text-ink-muted"
        >
          <input
            id={presentId}
            type="checkbox"
            checked={endPresent}
            onChange={(e) => onEndPresentChange(e.target.checked)}
            className="app-checkbox"
          />
          <span>{presentLabel}</span>
        </label>
      </div>
    </>
  )
}
