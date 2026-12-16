import React from 'react'
import { AlertTriangle, RefreshCw, Home, Bug } from 'lucide-react'

/**
 * Error Boundary component to catch and handle React errors gracefully
 * Provides fallback UI with error details and recovery options
 *
 * The fallback is an alert landmark: it is rendered with the app's design
 * tokens, receives focus on the heading when it appears, and reports errors
 * by copying diagnostics to the clipboard with a visible confirmation —
 * never window.alert() (the repo routes user-facing errors through the UI).
 */
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
      errorCount: 0,
      reportStatus: null,
    }
    this.headingRef = React.createRef()
  }

  static getDerivedStateFromError(_error) {
    // Update state so the next render will show the fallback UI
    return { hasError: true }
  }

  componentDidUpdate(prevProps, prevState) {
    // Move focus to the heading when the fallback first appears. Done in
    // componentDidUpdate (not componentDidCatch) so the heading is mounted.
    if (!prevState.hasError && this.state.hasError) {
      this.headingRef.current?.focus()
    }
  }

  componentDidCatch(error, errorInfo) {
    // Log error details to console (in production, send to error tracking service)
    console.error('ErrorBoundary caught an error:', error, errorInfo)

    this.setState((prevState) => ({
      error,
      errorInfo,
      errorCount: prevState.errorCount + 1,
      reportStatus: null,
    }))

    // In production, send to error tracking service like Sentry
    if (this.props.onError) {
      this.props.onError(error, errorInfo)
    }
  }

  handleReset = () => {
    this.setState({
      hasError: false,
      error: null,
      errorInfo: null,
      reportStatus: null,
    })

    if (this.props.onReset) {
      this.props.onReset()
    }
  }

  handleGoHome = () => {
    window.location.href = '/'
  }

  buildDiagnostics = () => {
    return JSON.stringify(
      {
        error: this.state.error?.toString(),
        stack: this.state.error?.stack,
        componentStack: this.state.errorInfo?.componentStack,
        timestamp: new Date().toISOString(),
        url: typeof window !== 'undefined' ? window.location.href : undefined,
        userAgent:
          typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
      },
      null,
      2,
    )
  }

  copyText = async (text) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }

    // Clipboard API unavailable (older browsers, non-secure context): fall
    // back to a temporary selection. Never throws to the caller.
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    try {
      return (
        typeof document.execCommand === 'function' &&
        document.execCommand('copy')
      )
    } finally {
      document.body.removeChild(area)
    }
  }

  handleReportError = async () => {
    const diagnostics = this.buildDiagnostics()
    console.log('Error Report:', diagnostics)

    let copied = false
    try {
      copied = await this.copyText(diagnostics)
    } catch {
      copied = false
    }

    this.setState({ reportStatus: copied ? 'copied' : 'failed' })
  }

  render() {
    if (this.state.hasError) {
      // Custom fallback UI from props
      if (this.props.fallback) {
        return this.props.fallback({
          error: this.state.error,
          errorInfo: this.state.errorInfo,
          resetError: this.handleReset,
        })
      }

      // Default fallback UI
      return (
        <div className="min-h-screen bg-canvas text-ink flex items-center justify-center p-4">
          <div
            role="alert"
            className="surface-card w-full max-w-2xl overflow-hidden p-6 sm:p-8"
          >
            {/* Header */}
            <div className="flex items-start gap-4">
              <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-pill bg-error/10 text-error">
                <AlertTriangle className="h-6 w-6" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="eyebrow">Something broke</p>
                <h1
                  ref={this.headingRef}
                  tabIndex={-1}
                  className="app-page-title mt-1 outline-none"
                >
                  Oops! Something went wrong
                </h1>
                <p className="app-page-subtitle">
                  Don&apos;t worry, we&apos;re here to help you get back on
                  track.
                </p>
              </div>
            </div>

            {/* Body */}
            <div className="mt-6 space-y-6">
              {/* Error Message */}
              <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                <h2 className="text-overline font-bold uppercase text-ink-subtle">
                  Error details
                </h2>
                <p className="mt-2 break-words font-mono text-caption text-ink-muted">
                  {this.state.error?.toString() || 'Unknown error occurred'}
                </p>
              </div>

              {/* Error Count Warning */}
              {this.state.errorCount > 1 && (
                <div className="rounded-card border border-warning/20 bg-warning/10 p-4">
                  <p className="text-caption font-semibold text-ink">
                    This error has occurred {this.state.errorCount} times.
                    Consider refreshing the page or going home.
                  </p>
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={this.handleReset}
                  className="app-btn-primary flex-1 min-w-[140px]"
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  Try Again
                </button>

                <button
                  type="button"
                  onClick={this.handleGoHome}
                  className="app-btn-secondary flex-1 min-w-[140px]"
                >
                  <Home className="h-4 w-4" aria-hidden="true" />
                  Go Home
                </button>

                <button
                  type="button"
                  onClick={this.handleReportError}
                  className="app-btn-secondary flex-1 min-w-[140px]"
                >
                  <Bug className="h-4 w-4" aria-hidden="true" />
                  Report Bug
                </button>
              </div>

              {/* Visible confirmation that replaces the old alert() */}
              <p
                role="status"
                aria-live="polite"
                className={`text-caption font-semibold ${
                  this.state.reportStatus === 'failed'
                    ? 'text-error-ink'
                    : 'text-success-ink'
                } ${this.state.reportStatus ? '' : 'sr-only'}`}
              >
                {this.state.reportStatus === 'copied'
                  ? 'Diagnostics copied to clipboard.'
                  : this.state.reportStatus === 'failed'
                    ? 'Could not copy automatically — the diagnostics are in the browser console.'
                    : ''}
              </p>

              {/* Stack Trace (Development Only) */}
              {process.env.NODE_ENV === 'development' &&
                this.state.error?.stack && (
                  <details className="rounded-card border border-hairline bg-surface-sunken p-4">
                    <summary className="cursor-pointer font-semibold text-ink-muted hover:text-ink">
                      Show Technical Details
                    </summary>
                    <pre className="mt-3 max-h-64 overflow-auto font-mono text-xs text-ink-muted">
                      {this.state.error.stack}
                    </pre>
                    {this.state.errorInfo?.componentStack && (
                      <pre className="mt-3 max-h-64 overflow-auto border-t border-hairline pt-3 font-mono text-xs text-ink-muted">
                        {this.state.errorInfo.componentStack}
                      </pre>
                    )}
                  </details>
                )}

              {/* Help Text */}
              <div className="border-t border-hairline pt-4 text-caption text-ink-muted">
                <p className="mb-2 font-semibold text-ink-muted">
                  If this problem persists, try:
                </p>
                <ul className="ml-2 list-inside list-disc space-y-1">
                  <li>Clearing your browser cache and cookies</li>
                  <li>Using a different browser</li>
                  <li>Checking your internet connection</li>
                  <li>Contacting support if the issue continues</li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}

export default ErrorBoundary

/**
 * Higher-order component to wrap any component with error boundary
 */
export function withErrorBoundary(Component, errorBoundaryProps = {}) {
  return function WithErrorBoundaryComponent(props) {
    return (
      <ErrorBoundary {...errorBoundaryProps}>
        <Component {...props} />
      </ErrorBoundary>
    )
  }
}
