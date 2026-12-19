/**
 * External ATS descriptions are sanitized server-side with an allowlist
 * (p/br/lists/strong/em/headings and safe http(s)/mailto links). Internal job
 * descriptions keep the markdown renderer; this component only renders the
 * server-sanitized external HTML.
 */
export default function SanitizedJobHtml({ html, className = '' }) {
  if (!html) return null
  return (
    <div
      className={`space-y-3 [&_a]:font-medium [&_a]:text-primary-600 [&_a]:underline dark:[&_a]:text-primary-400 [&_h2]:text-title [&_h2]:font-semibold [&_h2]:text-ink [&_h3]:text-body-lg [&_h3]:font-semibold [&_h3]:text-ink [&_h4]:font-semibold [&_h4]:text-ink [&_li]:ml-5 [&_ol]:list-decimal [&_p]:text-body [&_p]:text-ink-muted [&_ul]:list-disc ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
