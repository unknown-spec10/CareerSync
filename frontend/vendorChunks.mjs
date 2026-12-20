// Vendor and shared UI chunk rules for `vite.config.mjs`.
//
// These live outside the Vite config so they can be unit-tested: importing
// vite.config.mjs pulls Vite and esbuild into the jsdom test environment, where
// esbuild refuses to start.
//
// Core vendor packages (`react`, `react-router`, `axios`) and tree-shaken
// `lucide-react` icons live in long-lived named chunks, and shared public-facing
// UI primitives under `src/shared/components/` live in `shared-ui`. Rollup
// still tree-shakes `lucide-react` before assigning included icon modules to
// `vendor-icons`, so only icons actually imported by app code ship.
//
// Route-group shells (`Navbar`, `Hero`, `Footer`, `DashboardLayout`), eager
// app-shell wrappers (`ProtectedRoute`, `ErrorBoundary`, `LoadingTransition`),
// and feature-specific modals/drawers (`CreditsDrawer`, `CoverLetterComposer`,
// `ResumeUploadModal`, `HelpSupportModal`) are excluded from `shared-ui` so
// public routes never pull dashboard chrome or credits/API logic.
//
// Monaco (`monaco-editor`, `@monaco-editor/react`) and Excalidraw
// (`@excalidraw/excalidraw`) are deliberately absent: a manual chunk for them
// lands in `index.html` as a `modulepreload` on EVERY page (measured in the
// Phase 4 spike: 4.7 MB JS + CSS preloaded site-wide). Left to Rollup, they
// stay behind lazy interview routes and load strictly on demand.
const VENDOR_CHUNKS = [
  [/[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, 'vendor-react'],
  [/[\\/]node_modules[\\/](?:react-router|react-router-dom|@remix-run[\\/][^\\/]+)[\\/]/, 'vendor-router'],
  [/[\\/]node_modules[\\/]axios[\\/]/, 'vendor-axios'],
  [/[\\/]node_modules[\\/]lucide-react[\\/]/, 'vendor-icons'],
]

const SHARED_COMPONENT_RE = /(?:^|[\\/])src[\\/]shared[\\/]components[\\/]([^\\/]+)\.jsx$/

const SHARED_UI_EXCLUDED = new Set([
  'Navbar',
  'Hero',
  'Footer',
  'DashboardLayout',
  'ProtectedRoute',
  'ErrorBoundary',
  'LoadingTransition',
  'CreditsDrawer',
  'CoverLetterComposer',
  'ResumeUploadModal',
  'HelpSupportModal',
])

export function vendorChunkFor(id) {
  for (const [pattern, name] of VENDOR_CHUNKS) {
    if (pattern.test(id)) return name
  }
  const sharedMatch = SHARED_COMPONENT_RE.exec(id)
  if (sharedMatch && !SHARED_UI_EXCLUDED.has(sharedMatch[1])) {
    return 'shared-ui'
  }
  // Everything else — route pages, lazy shells, Monaco, and Excalidraw — stays
  // behind its natural Rollup lazy boundary.
  return undefined
}
