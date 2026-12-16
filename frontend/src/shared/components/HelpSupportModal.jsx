import { useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Check, Copy, Mail, Send } from 'lucide-react'
import Modal from './Modal'
import { SUPPORT_EMAIL, buildSupportMailto } from '../utils/support'

const TROUBLESHOOTING_STEPS = [
  'Refresh the page or clear your browser cache and cookies for this session.',
  'Try opening CareerSync in a private/incognito window or temporarily disable ad/script blockers.',
  'Check your internet connection and verify that you are still signed in.',
  'If one view is unresponsive, switch to another section from the sidebar and retry.',
]

async function copyTextToClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return true
  }

  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  try {
    return typeof document.execCommand === 'function' && document.execCommand('copy')
  } finally {
    document.body.removeChild(area)
  }
}

export default function HelpSupportModal({ isOpen, onClose }) {
  const location = useLocation()
  const [copyStatus, setCopyStatus] = useState(null)

  const handleCopyEmail = async () => {
    let copied = false
    try {
      copied = await copyTextToClipboard(SUPPORT_EMAIL)
    } catch {
      copied = false
    }
    setCopyStatus(copied ? 'copied' : 'failed')
  }

  const reportIssueHref = buildSupportMailto({
    subject: 'CareerSync Issue Report',
    route: `${location.pathname}${location.search}`,
  })

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        setCopyStatus(null)
        onClose()
      }}
      title="Help & Support"
      size="md"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={() => {
              setCopyStatus(null)
              onClose()
            }}
            className="app-btn-secondary app-btn-sm"
          >
            Close
          </button>
          <a
            href={reportIssueHref}
            className="app-btn-primary app-btn-sm inline-flex items-center gap-2"
          >
            <Send className="h-4 w-4" aria-hidden="true" />
            Report an Issue
          </a>
        </div>
      }
    >
      <div className="space-y-5">
        <p className="text-body text-ink-muted">
          Need help with your account, resume analysis, or mock interviews? Reach our
          support team directly or run through the quick checks below.
        </p>

        {/* Direct support email card */}
        <div className="rounded-card border border-hairline bg-surface-sunken p-4">
          <p className="text-overline font-bold uppercase tracking-[0.12em] text-ink-subtle">
            Contact Support
          </p>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
            <a
              href={`mailto:${SUPPORT_EMAIL}`}
              className="inline-flex items-center gap-2 font-body text-sm font-semibold text-primary-600 hover:underline dark:text-primary-400"
            >
              <Mail className="h-4 w-4 shrink-0" aria-hidden="true" />
              {SUPPORT_EMAIL}
            </a>
            <button
              type="button"
              onClick={handleCopyEmail}
              className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5"
            >
              {copyStatus === 'copied' ? (
                <>
                  <Check className="h-3.5 w-3.5 text-success-ink" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  Copy Email
                </>
              )}
            </button>
          </div>
          <p
            role="status"
            aria-live="polite"
            className={`mt-2 text-caption font-medium ${
              copyStatus === 'failed' ? 'text-error-ink' : 'text-success-ink'
            } ${copyStatus ? '' : 'sr-only'}`}
          >
            {copyStatus === 'copied'
              ? `${SUPPORT_EMAIL} copied to clipboard.`
              : copyStatus === 'failed'
                ? `Could not copy automatically. Email us at ${SUPPORT_EMAIL}.`
                : ''}
          </p>
        </div>

        {/* Troubleshooting checklist */}
        <div>
          <h3 className="font-body text-sm font-semibold text-ink">
            Quick troubleshooting checklist
          </h3>
          <ul className="mt-2.5 list-disc space-y-2 pl-5 text-caption leading-relaxed text-ink-muted">
            {TROUBLESHOOTING_STEPS.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        </div>
      </div>
    </Modal>
  )
}
