/**
 * Build-graph regression guard: public routes must not statically import
 * Monaco, Excalidraw, credits, or unrelated lazy route chunks.
 *
 * Source-level guards (`monacoLazy.test.js`) cannot detect Rollup cross-chunk
 * merging (such as `experimentalMinChunkSize` folding shared icons or helpers
 * into unrelated dynamic chunks). This test runs a real Vite build with
 * `--manifest` into a temp directory and walks the emitted static import graph.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const FRONTEND_ROOT = process.cwd()
const VITE_BIN = path.join(FRONTEND_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')

function runViteBuild(outDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [VITE_BIN, 'build', '--config', 'vite.config.mjs', '--manifest', '--outDir', outDir],
      {
        cwd: FRONTEND_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    )
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      output += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(output)
      else reject(new Error(`vite build exited with code ${code}\n${output}`))
    })
  })
}

const PUBLIC_ENTRIES = [
  'index.html',
  'src/shared/components/Navbar.jsx',
  'src/shared/components/Footer.jsx',
  'src/shared/components/Hero.jsx',
  'src/features/jobs/pages/JobsPage.jsx',
  'src/features/auth/pages/LoginPage.jsx',
  'src/features/auth/pages/RegisterPage.jsx',
]

const FORBIDDEN_PATTERNS = [
  { label: 'Monaco editor / grammar', pattern: /monaco-editor|monacoSetup|EditorPane|DebriefCodeViewer|basic-languages/i },
  { label: 'Excalidraw / browser-fs-access', pattern: /excalidraw|browser-fs-access|file-open|file-save|directory-open/i },
  { label: 'Credits chunk', pattern: /(?:^|[\\/])credits(?:\.js|-)|CreditsDrawer|TransactionHistoryPage|UpgradePage/i },
  {
    label: 'Unrelated lazy route',
    pattern:
      /VerifyCodePage|ResetPasswordPage|ForgotPasswordPage|CancelAccountDeletionPage|NoPortalPage|DashboardLayout|StudentDashboard|StudentProfile|InterviewSessionPage|InterviewPage|InterviewResultsPage|AiGuruPage|LearningPathPage|MyLearningPathsPage|MyApplicationsPage|AdminDashboardPage|AdminUsersPage|AdminJobsPage|ResultsPage/i,
  },
]

function resolveEntryKey(manifest, entryKey) {
  if (manifest[entryKey]) return entryKey
  // Vite may emit a hoisted dynamic entry under an underscore-prefixed key
  // (e.g. `_JobsPage-<hash>.js`) while keeping its route `name`.
  const base = path.basename(entryKey).replace(/\.(jsx|js)$/, '')
  const match = Object.entries(manifest).find(
    ([, entry]) => entry?.isDynamicEntry && entry?.name === base
  )
  return match ? match[0] : entryKey
}

function staticImportClosure(manifest, entryKey) {
  const startKey = resolveEntryKey(manifest, entryKey)
  expect(manifest[startKey], `manifest is missing expected entry "${entryKey}"`).toBeDefined()
  const visited = new Set()
  const stack = [startKey]
  while (stack.length > 0) {
    const key = stack.pop()
    if (visited.has(key)) continue
    visited.add(key)
    const entry = manifest[key]
    if (!entry) continue
    for (const importedKey of entry.imports || []) {
      stack.push(importedKey)
    }
  }
  return [...visited].map((key) => ({
    key,
    file: manifest[key]?.file ?? key,
  }))
}

describe('built public route static import graph stays unpolluted', () => {
  let outDir = ''
  let buildOutput = ''
  let manifest = null
  let builtIndexHtml = ''

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'careersync-chunk-graph-'))
    buildOutput = await runViteBuild(outDir)
    manifest = JSON.parse(fs.readFileSync(path.join(outDir, '.vite', 'manifest.json'), 'utf8'))
    builtIndexHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8')
  }, 600_000)

  afterAll(() => {
    if (outDir && fs.existsSync(outDir)) {
      fs.rmSync(outDir, { recursive: true, force: true })
    }
  })

  it('builds with zero circular chunk dependency warnings', () => {
    expect(buildOutput).not.toMatch(/circular chunk/i)
  })

  it('emits tree-shaken vendor-icons and shared-ui chunks', () => {
    const files = Object.values(manifest).map((entry) => entry.file)
    const iconsFile = files.find((f) => /(?:^|\/)vendor-icons-/.test(f))
    const sharedUiFile = files.find((f) => /(?:^|\/)shared-ui-/.test(f))
    expect(iconsFile, 'expected a vendor-icons chunk in Vite manifest').toBeDefined()
    expect(sharedUiFile, 'expected a shared-ui chunk in Vite manifest').toBeDefined()

    // Tree-shaking keeps vendor-icons small (only imported icons, not the full ~1+ MB library).
    const iconsBytes = fs.statSync(path.join(outDir, iconsFile)).size
    expect(iconsBytes).toBeLessThan(120_000)
  })

  it('never injects Monaco or Excalidraw modulepreload links into index.html', () => {
    const preloads = [...builtIndexHtml.matchAll(/<link[^>]*rel="modulepreload"[^>]*>/gi)].map((m) => m[0])
    expect(preloads.length).toBeGreaterThan(0)
    for (const tag of preloads) {
      expect(tag, `unexpected Monaco/Excalidraw modulepreload in index.html: ${tag}`).not.toMatch(
        /monaco|excalidraw|DebriefCodeViewer|EditorPane/i
      )
    }
  })

  it.each(PUBLIC_ENTRIES)('%s has zero polluted chunks in its static import closure', (entryKey) => {
    const closure = staticImportClosure(manifest, entryKey)
    const offenders = []
    for (const { key, file } of closure) {
      for (const { label, pattern } of FORBIDDEN_PATTERNS) {
        if (pattern.test(key) || pattern.test(file)) {
          offenders.push(`${label}: ${key} -> ${file}`)
        }
      }
    }
    expect(
      offenders,
      `Polluted static imports reachable from ${entryKey}:\n${offenders.join('\n')}`
    ).toEqual([])
  })
})
