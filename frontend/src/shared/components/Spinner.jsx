import { Loader2 } from 'lucide-react'

/**
 * Inline loading indicator for buttons and compact status rows.
 *
 * Buttons use this in place of their leading icon so the label text never
 * changes and the content stays centred at a fixed size.
 *
 * Decorative by design: every usage sits inside a control that is named by
 * visible text (and, on async submits, exposes `aria-busy`), so an extra
 * "Loading" label would duplicate the button's own name. The spin honours
 * reduced motion through the global rule in index.css, which slows looping
 * indicators instead of stopping them — a frozen spinner would read as a
 * hung request.
 */
export default function Spinner({ className = 'h-4 w-4' }) {
  return (
    <Loader2
      className={`${className} shrink-0 animate-spin`}
      aria-hidden="true"
    />
  )
}
