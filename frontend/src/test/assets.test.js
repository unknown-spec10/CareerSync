import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { vendorChunkFor } from '../../vendorChunks.mjs'

// F8c: the deploy cache and the first paint both depend on choices that the
// component tests cannot see — the vendor chunk split, the icon asset sizes and
// the nginx cache headers. These guards fail when one of them is undone.

const read = (file) => fs.readFileSync(path.resolve(file), 'utf8')

function pngInfo(file) {
  const bytes = fs.readFileSync(path.resolve(file))
  expect(bytes.subarray(1, 4).toString('ascii'), `${file} is not a PNG`).toBe('PNG')
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    bytes: bytes.length,
  }
}

const imageTags = (source) => source.match(/<img[\s\S]*?\/>/g) ?? []

describe('vendor chunks outlive the application code', () => {
  const moduleId = (...parts) => path.join(process.cwd(), 'node_modules', ...parts)
  const srcId = (...parts) => path.join(process.cwd(), 'src', ...parts)

  it('is wired into the Vite build without experimentalMinChunkSize', () => {
    const config = read('vite.config.mjs')
    expect(config).toMatch(/manualChunks:\s*vendorChunkFor/)
    // experimentalMinChunkSize merges tiny shared modules into unrelated lazy
    // chunks (Monaco grammars, Excalidraw helpers, VerifyCodePage, credits),
    // polluting public routes on cold load.
    expect(config).not.toMatch(/experimentalMinChunkSize/)
    expect(config).not.toMatch(/manualPureFunctions/)
  })

  it('splits React, React Router, axios, and Lucide icons into named vendor chunks', () => {
    // Returning users keep these hashes across a deploy; a single entry chunk
    // would re-download them every time the app code changes.
    expect(vendorChunkFor(moduleId('react', 'index.js'))).toBe('vendor-react')
    expect(vendorChunkFor(moduleId('react-dom', 'client.js'))).toBe('vendor-react')
    expect(vendorChunkFor(moduleId('scheduler', 'index.js'))).toBe('vendor-react')
    expect(vendorChunkFor(moduleId('react-router-dom', 'dist', 'index.js'))).toBe('vendor-router')
    expect(vendorChunkFor(moduleId('@remix-run', 'router', 'dist', 'router.js'))).toBe('vendor-router')
    expect(vendorChunkFor(moduleId('axios', 'index.js'))).toBe('vendor-axios')
    expect(vendorChunkFor(moduleId('lucide-react', 'dist', 'esm', 'icons', 'x.js'))).toBe('vendor-icons')
  })

  it('groups shared public-facing UI primitives into shared-ui', () => {
    expect(vendorChunkFor(srcId('shared', 'components', 'Modal.jsx'))).toBe('shared-ui')
    expect(vendorChunkFor(srcId('shared', 'components', 'FormField.jsx'))).toBe('shared-ui')
    expect(vendorChunkFor(srcId('shared', 'components', 'StatusBanner.jsx'))).toBe('shared-ui')
    expect(vendorChunkFor(srcId('shared', 'components', 'Spinner.jsx'))).toBe('shared-ui')
    expect(vendorChunkFor(srcId('shared', 'components', 'Toast.jsx'))).toBe('shared-ui')
    expect(vendorChunkFor(srcId('shared', 'components', 'Heading.jsx'))).toBe('shared-ui')
  })

  it('keeps route shells, feature modals, Monaco, and Excalidraw out of manual chunks', () => {
    expect(vendorChunkFor(srcId('app', 'App.jsx'))).toBeUndefined()
    // Lazy route-group shells stay in their own lazy chunks.
    expect(vendorChunkFor(srcId('shared', 'components', 'Navbar.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'Hero.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'Footer.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'DashboardLayout.jsx'))).toBeUndefined()
    // Eager shell wrappers and feature drawers/modals stay out of shared-ui.
    expect(vendorChunkFor(srcId('shared', 'components', 'ProtectedRoute.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'ErrorBoundary.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'LoadingTransition.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'CreditsDrawer.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'CoverLetterComposer.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'ResumeUploadModal.jsx'))).toBeUndefined()
    expect(vendorChunkFor(srcId('shared', 'components', 'HelpSupportModal.jsx'))).toBeUndefined()
    // Monaco and Excalidraw must stay behind lazy interview routes so Vite
    // never injects site-wide modulepreload tags into index.html.
    expect(vendorChunkFor(moduleId('monaco-editor', 'esm', 'vs', 'editor', 'editor.api.js'))).toBeUndefined()
    expect(vendorChunkFor(moduleId('@monaco-editor', 'react', 'dist', 'index.mjs'))).toBeUndefined()
    expect(vendorChunkFor(moduleId('@excalidraw', 'excalidraw', 'dist', 'prod', 'index.js'))).toBeUndefined()
  })
})

describe('the brand icon ships at the size it is drawn', () => {
  it('ships a 64 px logo and a 128 px touch icon', () => {
    expect(pngInfo('public/logo-64.png')).toMatchObject({ width: 64, height: 64 })
    expect(pngInfo('public/logo-128.png')).toMatchObject({ width: 128, height: 128 })
    // The original was 1024x1024 / 56,168 B and every use draws it at 28-40 px.
    for (const file of fs.readdirSync(path.resolve('public'))) {
      if (!/^logo.*\.png$/.test(file)) continue
      const info = pngInfo(path.join('public', file))
      expect(info.width, `${file} is wider than the largest rendered icon`).toBeLessThanOrEqual(128)
      expect(info.bytes, `${file} is too heavy for a 128 px icon`).toBeLessThan(20_000)
    }
  })

  it('points the favicon at the 64 px file and declares its size', () => {
    const html = read('index.html')
    expect(html).toMatch(/<link rel="icon"[^>]*sizes="64x64"[^>]*href="\/logo-64\.png"/)
    expect(html).toContain('href="/logo-128.png"')
    expect(html).not.toContain('href="/logo.png"')
  })

  it('uses the small asset in every inline brand mark', () => {
    const offenders = []
    for (const file of walk(path.resolve('src'))) {
      if (file.endsWith('.test.js') || file.endsWith('.test.jsx')) continue
      if (read(file).includes('"/logo.png"')) offenders.push(path.relative(process.cwd(), file))
    }
    expect(offenders, `Inline brand marks must use /logo-64.png:\n\n${offenders.join('\n')}`).toEqual([])
  })
})

function walk(directory, out = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.jsx?$/.test(entry.name)) out.push(full)
  }
  return out
}

describe('below-the-fold media is deferred', () => {
  // The three surfaces that render user or video imagery. The brand logo in the
  // same files is above the fold and stays eager; `width`/`height` reserve its
  // box either way.
  const FILES = [
    'src/features/learning/pages/LearningPathPage.jsx',
    'src/shared/components/DashboardLayout.jsx',
  ]

  it.each(FILES)('%s defers every non-brand image', (file) => {
    const tags = imageTags(read(file))
    const deferred = tags.filter((tag) => !tag.includes('src="/logo-64.png"'))
    expect(deferred.length, `${file} no longer renders a thumbnail or avatar`).toBeGreaterThan(0)

    for (const tag of deferred) {
      expect(tag, `${file}: ${tag}`).toContain('loading="lazy"')
      expect(tag, `${file}: ${tag}`).toContain('decoding="async"')
      expect(tag, `${file}: ${tag}`).toMatch(/width="\d+"/)
      expect(tag, `${file}: ${tag}`).toMatch(/height="\d+"/)
    }
  })

  it.each(FILES)('%s keeps the above-the-fold brand logo eager', (file) => {
    const brands = imageTags(read(file)).filter((tag) => tag.includes('src="/logo-64.png"'))
    for (const tag of brands) {
      expect(tag, `${file}: ${tag}`).not.toContain('loading="lazy"')
      expect(tag, `${file}: ${tag}`).toMatch(/width="\d+"/)
      expect(tag, `${file}: ${tag}`).toMatch(/height="\d+"/)
    }
  })
})

describe('hashed assets keep the immutable cache', () => {
  it('prefix-matches /assets/ so the media regex cannot win', () => {
    const nginx = read('nginx.conf')
    expect(nginx).toMatch(/location \^~ \/assets\/ \{/)
    // `^~` only matters while this block still promises the one-year cache.
    expect(nginx).toMatch(/location \^~ \/assets\/ \{[\s\S]*?max-age=31536000, immutable/)
  })

  it('compresses small assets down to 256 bytes or lower', () => {
    const nginx = read('nginx.conf')
    const match = nginx.match(/gzip_min_length\s+(\d+)\s*;/)
    expect(match, 'nginx.conf must set gzip_min_length').not.toBeNull()
    expect(Number(match[1])).toBeLessThanOrEqual(256)
  })
})

describe('inline theme guard and strict CSP stay in sync', () => {
  it('inlines the pre-paint theme guard and removes external Google Fonts links', () => {
    const html = read('index.html')
    expect(html).not.toContain('theme-init.js')
    expect(html).not.toContain('fonts.googleapis.com')
    expect(html).not.toContain('fonts.gstatic.com')
    expect(fs.existsSync(path.resolve('public/theme-init.js'))).toBe(false)
  })

  it('allowlists the exact inline script SHA-256 hash in all three nginx CSP blocks without unsafe-inline', () => {
    const html = read('index.html')
    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    expect(inlineScripts, 'index.html must contain exactly one inline theme script').toHaveLength(1)

    const scriptBody = inlineScripts[0][1]
    expect(scriptBody.length).toBeGreaterThan(0)
    const expectedHash = `'sha256-${crypto.createHash('sha256').update(scriptBody, 'utf8').digest('base64')}'`

    const nginx = read('nginx.conf')
    const cspHeaders = [...nginx.matchAll(/add_header\s+Content-Security-Policy\s+"([^"]+)"\s+always;/g)]
    expect(cspHeaders, 'nginx.conf must declare all three CSP header blocks').toHaveLength(3)

    for (const [, policy] of cspHeaders) {
      const scriptSrcMatch = policy.match(/(?:^|;\s*)script-src\s+([^;]+)/)
      expect(scriptSrcMatch, `missing script-src directive in CSP: ${policy}`).not.toBeNull()
      const scriptSrc = scriptSrcMatch[1]
      expect(scriptSrc).toContain(expectedHash)
      expect(scriptSrc).not.toContain("'unsafe-inline'")
    }
  })
})
