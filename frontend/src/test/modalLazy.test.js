/**
 * Static guard: closed modals on JobsPage and StudentProfile must stay behind
 * React.lazy boundaries and conditional mounts, and PendingApplyPrompt must
 * stay role-gated for students in AppShell.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(process.cwd(), 'src')
const JOBS_PAGE = path.join(ROOT, 'features/jobs/pages/JobsPage.jsx')
const BYPASS_MODAL = path.join(ROOT, 'features/jobs/components/BypassModal.jsx')
const COOLDOWN_TIMER = path.join(ROOT, 'features/jobs/components/CooldownTimer.jsx')
const STUDENT_PROFILE = path.join(ROOT, 'features/profile/pages/StudentProfile.jsx')
const APP = path.join(ROOT, 'app/App.jsx')
const PENDING_APPLY_PROMPT = path.join(ROOT, 'features/jobs/components/PendingApplyPrompt.jsx')

const read = (file) => fs.readFileSync(file, 'utf8')

describe('JobsPage closed modals stay lazily loaded and conditionally mounted', () => {
  it('imports CooldownTimer from CooldownTimer.jsx without statically importing BypassModal', () => {
    const source = read(JOBS_PAGE)
    expect(source).toMatch(/^import\s+\{\s*CooldownTimer\s*\}\s+from\s+['"]\.\.\/components\/CooldownTimer['"]/m)
    expect(source).not.toMatch(/^import\b[^\n]*BypassModal\b[^\n]*from\s+['"]\.\.\/components\/BypassModal['"]/m)
    expect(fs.existsSync(COOLDOWN_TIMER)).toBe(true)
    expect(read(BYPASS_MODAL)).toMatch(/from\s+['"]\.\/CooldownTimer['"]/)
  })

  it('loads BypassModal, ApplyReviewModal, ResumeUploadModal, and Modal via React.lazy', () => {
    const source = read(JOBS_PAGE)
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(['"]\.\.\/components\/BypassModal['"]\)\)/)
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(['"]\.\.\/components\/ApplyReviewModal['"]\)\)/)
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(['"]\.\.\/\.\.\/\.\.\/shared\/components\/ResumeUploadModal['"]\)\)/)
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(['"]\.\.\/\.\.\/\.\.\/shared\/components\/Modal['"]\)\)/)

    expect(source).not.toMatch(/^import\s+BypassModal\b/m)
    expect(source).not.toMatch(/^import\s+ApplyReviewModal\b/m)
    expect(source).not.toMatch(/^import\s+ResumeUploadModal\b/m)
    expect(source).not.toMatch(/^import\s+Modal\b/m)
  })

  it('conditionally mounts every modal inside Suspense fallback={null}', () => {
    const source = read(JOBS_PAGE)
    expect(source).toMatch(/\{selectedJob\s*&&\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<Modal\b/s)
    expect(source).toMatch(/\{showUploadModal\s*&&\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<ResumeUploadModal\b/s)
    expect(source).toMatch(/\{showBypassModal\s*&&\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<BypassModal\b/s)
    expect(source).toMatch(/\{applyReviewJob\s*&&\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<ApplyReviewModal\b/s)
    expect(source).toMatch(/\{showSaveSearchModal\s*&&\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<Modal\b/s)
  })
})

describe('StudentProfile closed modals stay lazily loaded and conditionally mounted', () => {
  it('loads ResumeBuilderModal and ResumeUploadModal via React.lazy without static imports', () => {
    const source = read(STUDENT_PROFILE)
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(['"]\.\.\/components\/ResumeBuilderModal['"]\)\)/)
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(['"]\.\.\/\.\.\/\.\.\/shared\/components\/ResumeUploadModal['"]\)\)/)

    expect(source).not.toMatch(/^import\s+ResumeBuilderModal\b/m)
    expect(source).not.toMatch(/^import\s+ResumeUploadModal\b/m)
    expect(source).not.toMatch(/resumeTailoring/)
  })

  it('conditionally mounts ResumeUploadModal and ResumeBuilderModal inside Suspense fallback={null}', () => {
    const source = read(STUDENT_PROFILE)
    expect(source).toMatch(/\{showUploadModal\s*&&\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<ResumeUploadModal\b/s)
    expect(source).toMatch(/\{showBuilderModal\s*&&\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<ResumeBuilderModal\b/s)
  })
})

describe('PendingApplyPrompt stays role-gated in AppShell with defense-in-depth', () => {
  it('gates PendingApplyPrompt behind user?.role === "student" in App.jsx', () => {
    const source = read(APP)
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(['"]\.\.\/features\/jobs\/components\/PendingApplyPrompt['"]\)\)/)
    expect(source).toMatch(
      /\{user\?\.role\s*===\s*['"]student['"]\s*&&\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<PendingApplyPrompt\s*\/>\s*<\/Suspense>\s*\)\}/s
    )
  })

  it('retains internal student role guard inside PendingApplyPrompt.jsx', () => {
    const source = read(PENDING_APPLY_PROMPT)
    expect(source).toMatch(/if\s*\(!user\s*\|\|\s*user\.role\s*!==\s*['"]student['"]\)\s*return/)
  })
})
