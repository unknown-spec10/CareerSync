/**
 * Loading transition overlay for page navigation.
 *
 * F8b: this overlay is part of the entry chunk, so it animates in CSS only —
 * the fade comes from `.app-loading-*`, the ring spins with Tailwind's
 * `animate-spin`. The reduced-motion base layer in `app/index.css` stops the
 * fade and slows the spin, so no JS animation runtime is needed for the shell.
 */
export const LoadingTransition = ({ isLoading }) => {
  if (!isLoading) return null

  return (
    <div
      role="status"
      className="app-loading-overlay fixed inset-0 z-50 flex items-center justify-center bg-canvas backdrop-blur-sm"
    >
      <div className="text-center">
        <div
          aria-hidden="true"
          className="mx-auto mb-4 h-16 w-16 animate-spin rounded-pill border-4 border-hairline border-t-primary-600"
        />
        <p className="app-loading-label text-ink-muted font-medium">
          Loading...
        </p>
      </div>
    </div>
  )
}

export default LoadingTransition
