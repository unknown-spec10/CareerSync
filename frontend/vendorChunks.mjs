// Vendor chunk rules for `vite.config.mjs`.
//
// These live outside the Vite config so they can be unit-tested: importing
// vite.config.mjs pulls Vite and esbuild into the jsdom test environment, where
// esbuild refuses to start.
//
// Only packages the first paint loads belong here. framer-motion is deliberately
// absent — the eager shell imports `MotionConfig` from it, so a manual chunk of
// the package would pull the whole ~110 kB runtime into the first download.
// Lucide is absent for the same reason: a `lucide-react` chunk is loaded whole
// by the shell, including the icons only the admin routes use, whereas Rollup's
// per-icon shared chunks stay per route.
//
// Monaco is deliberately absent for the opposite reason: a manual chunk for
// it lands in index.html as a modulepreload on EVERY page (measured in the
// Phase 4 spike: 4.7 MB JS + CSS preloaded site-wide). Left to Rollup it
// stays inside the lazy workspace route's own chunk and loads on demand.
const VENDOR_CHUNKS = [
  [/[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, 'vendor-react'],
  [
    /[\\/]node_modules[\\/](?:react-router|react-router-dom|@remix-run[\\/][^\\/]+)[\\/]/,
    'vendor-router',
  ],
  [/[\\/]node_modules[\\/]axios[\\/]/, 'vendor-axios'],
]

export function vendorChunkFor(id) {
  for (const [pattern, name] of VENDOR_CHUNKS) {
    if (pattern.test(id)) return name
  }
  // Everything else — app code, lazily imported pages and Lucide's per-icon
  // chunks — stays where Rollup put it.
  return undefined
}
