/**
 * Failure-mode audit harness — READ-ONLY auditor. It changes no production file
 * and no existing test; it measures how each route in src/app/App.jsx behaves
 * when the backend is broken.
 *
 * Why: a report of one failure shown twice (inline role="alert" banner plus a
 * useToast toast) was fixed at the known sites, so this sweeps every route under
 * two scenarios and reports raw evidence:
 *   A server-500 : every /api/ request fulfils 500 with a unique detail string,
 *                  so duplicate rendering is countable.
 *   B net-abort  : every /api/ request aborts 'failed', surfacing unhandled
 *                  rejections and blank-page crashes.
 *
 * Recorded per route x scenario: occurrences (peak visible count of the unique
 * text in document.body.innerText, sampled every 150 ms — peak, not a final
 * snapshot, because toasts auto-dismiss after ~3 s and a late read would miss
 * the duplicates being hunted); inlineError (a visible [role="alert"]); toast
 * ({ open, text } for `.toast-region`); emptyStateWhileFailing ("No ... yet",
 * "No active", "Create Your Profile", ... visible during scenario A);
 * pageErrors; consoleErrors (deduped, capped at 3); rendered (#root > 200
 * chars); apiCalls and finalPath (0 calls = not applicable; a changed path means
 * redirected, which is not scored).
 *
 * Exit is always 0. Vite and Chromium are torn down in a finally block.
 * Usage: node scripts/audit-failure-modes.mjs
 *        AUDIT_DEBUG=1 prints body/toast text; AUDIT_ONLY=/jobs,/login narrows.
 */
import { chromium } from 'playwright'
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 3993
const BASE = `http://localhost:${PORT}`
const FAIL_TEXT = 'AUDIT_UNIQUE_FAILURE_TEXT'
const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64')
const USERS = {
  student: {
    id: 5,
    email: 'student@example.com',
    role: 'student',
    name: 'Maya Chen',
  },
  admin: {
    id: 1,
    email: 'admin@example.com',
    role: 'admin',
    name: 'Site Admin',
  },
}
// Mirrors src/app/App.jsx (lazy routes + catch-all). Role null = public route.
const ROUTES = [
  ['/', null],
  ['/login', null],
  ['/register', null],
  ['/verify-code', null],
  ['/forgot-password', null],
  ['/reset-password', null],
  ['/jobs', 'student'],
  ['/job/11', 'student'],
  ['/student/dashboard', 'student'],
  ['/student/ai-guru', 'student'],
  ['/student/profile', 'student'],
  ['/student/applications', 'student'],
  ['/results/app_1', 'student'],
  ['/dashboard/interview', 'student'],
  ['/dashboard/interview/sess-1', 'student'],
  ['/dashboard/interview/results/sess-1', 'student'],
  ['/dashboard/learning-path/lp1', 'student'],
  ['/dashboard/learning-paths', 'student'],
  ['/dashboard/credits/transactions', 'student'],
  ['/dashboard/upgrade', 'student'],
  ['/admin/dashboard', 'admin'],
  ['/admin/users', 'admin'],
  ['/admin/jobs', 'admin'],
  ['/definitely-not-a-route', null],
]
const SCENARIOS = [
  ['server-500', 11000],
  ['net-abort', 3500],
  ['unauthorized-401', 2500],
]
const EMPTY_RE =
  /\b(?:no\s+[a-z][\w'’-]*(?:\s+[a-z][\w'’-]*){0,3}\s+yet|nothing here|create your profile|no recommendations|no transactions|no active)\b/i
const ONLY = (process.env.AUDIT_ONLY || '').split(',').filter(Boolean)

async function startServer() {
  // A stray server on :3993 would answer the poll, be credited as "ready", then
  // die mid-sweep and turn every page into a phantom BLANK row. Refuse to start.
  if (
    await fetch(BASE)
      .then((r) => r.ok)
      .catch(() => false)
  ) {
    throw new Error(
      `port ${PORT} is already serving; stop that process so --strictPort can bind`,
    )
  }
  const proc = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    stdio: 'pipe',
    shell: true,
  })
  let exited = null
  let stderrTail = ''
  proc.on('exit', (code) => {
    exited = code
  })
  proc.stderr.on('data', (d) => {
    stderrTail = (stderrTail + String(d)).slice(-800)
    process.stderr.write(d)
  })
  // Poll HTTP instead of parsing the ANSI-colored stdout banner.
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = async () => {
      if (exited !== null)
        return reject(
          new Error(`vite exited (${exited}): ${stderrTail.trim()}`),
        )
      try {
        if ((await fetch(BASE)).ok) return resolve(proc)
      } catch {
        /* not up yet */
      }
      if (Date.now() - started > 60000)
        return reject(new Error('vite dev server timed out on :3993'))
      setTimeout(tick, 500)
    }
    tick()
  })
}

function killServer(proc) {
  if (!proc) return
  // `shell: true` means the pid is the shell, not vite: kill the tree first, or
  // proc.kill() orphans node/vite and leaves :3993 bound for the next run.
  if (process.platform === 'win32' && proc.pid) {
    try {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
      })
    } catch {
      /* best effort */
    }
  }
  try {
    proc.kill('SIGTERM')
  } catch {
    /* already gone */
  }
}

// In-page sampler: peaks survive toast auto-dismissal and keep running across
// React re-renders. A full navigation replaces it, so the final read falls back.
function installSampler(text) {
  window.__audit = { peak: 0, toastOpen: false, toastText: '', inline: false }
  const visible = (el) =>
    !!el &&
    el.getClientRects().length > 0 &&
    (!el.checkVisibility ||
      el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true }))
  const scan = () => {
    const state = window.__audit
    if (!state) return
    const body = document.body ? document.body.innerText : ''
    const count = body ? body.split(text).length - 1 : 0
    if (count > state.peak) state.peak = count
    const region = document.querySelector('.toast-region')
    if (region && (region.matches(':popover-open') || visible(region))) {
      state.toastOpen = true
      const toastText = (region.innerText || '').trim()
      if (toastText) state.toastText = toastText.slice(0, 160)
    }
    if ([...document.querySelectorAll('[role="alert"]')].some(visible))
      state.inline = true
  }
  scan()
  setInterval(scan, 150)
}

async function runScenario(browser, route, role, scenario, waitMs) {
  const context = await browser.newContext()
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = new Set()
  let apiCalls = 0
  page.on('pageerror', (err) =>
    pageErrors.push(String(err.message || err).slice(0, 200)),
  )
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.add(msg.text().slice(0, 200))
  })
  page.on('request', (req) => {
    try {
      if (new URL(req.url()).pathname.startsWith('/api/')) apiCalls += 1
    } catch {
      /* unparsable */
    }
  })

  const session = role
    ? {
        token: enc(
          'h.' + enc({ exp: Math.floor(Date.now() / 1000) + 3600 }) + '.s',
        ),
        user: enc(USERS[role]),
        login_time: enc(Date.now()),
        db_applicant_id: enc(7),
      }
    : null
  await page.addInitScript(
    ({ session }) => {
      if (session)
        for (const [k, v] of Object.entries(session))
          sessionStorage.setItem(`_secure_${k}`, v)
    },
    { session },
  )
  await page.addInitScript(installSampler, FAIL_TEXT)

  // Real API calls only: a '**/api/**' glob also catches Vite's module URL
  // /src/shared/api/api.js and mocks the app's own API client.
  const respond = {
    'server-500': (r) =>
      r.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ detail: FAIL_TEXT }),
      }),
    'net-abort': (r) => r.abort('failed'),
    'unauthorized-401': (r) =>
      r.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'AUDIT_UNAUTHORIZED' }),
      }),
  }[scenario]
  await page.route((url) => url.pathname.startsWith('/api/'), respond)

  let navFailed = null
  try {
    await page.goto(BASE + route, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    })
  } catch (err) {
    navFailed = String(err.message || err).slice(0, 120)
  }
  await page.waitForTimeout(waitMs)
  let snap = {
    peak: 0,
    toastOpen: false,
    toastText: '',
    inline: false,
    occurrences: 0,
    rootLen: 0,
    path: null,
    bodyText: '',
  }
  try {
    snap = await page.evaluate((text) => {
      const state = window.__audit || {
        peak: 0,
        toastOpen: false,
        toastText: '',
        inline: false,
      }
      const bodyText = document.body ? document.body.innerText : ''
      const last = bodyText ? bodyText.split(text).length - 1 : 0
      return {
        peak: state.peak,
        toastOpen: state.toastOpen,
        toastText: state.toastText,
        inline: state.inline,
        occurrences: Math.max(state.peak, last),
        rootLen: (document.querySelector('#root')?.innerHTML || '').length,
        path: window.location.pathname,
        bodyText: bodyText.slice(0, 4000),
      }
    }, FAIL_TEXT)
  } catch {
    /* context destroyed by a hard redirect; defaults stand */
  }
  await context.close().catch(() => {})

  const emptyMatch =
    scenario === 'server-500' ? snap.bodyText.match(EMPTY_RE) : null
  return {
    route,
    scenario,
    occurrences: snap.occurrences,
    inlineError: snap.inline,
    toast: { open: snap.toastOpen, text: snap.toastText },
    emptyStateWhileFailing: !!emptyMatch,
    emptyPhrase: emptyMatch ? emptyMatch[0].slice(0, 60) : '',
    rendered: snap.rootLen > 200,
    apiCalls,
    finalPath: snap.path,
    redirected: !!snap.path && snap.path !== route,
    excerpt: snap.bodyText.replace(/\s+/g, ' ').slice(0, 400),
    pageErrors: pageErrors.slice(0, 3),
    consoleErrors: [...consoleErrors].slice(0, 3),
    navFailed,
  }
}

const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const rank = (r) =>
  r.occurrences > 1 ? 0 : r.occurrences === 0 && r.rendered ? 1 : 2
function printTable(rows) {
  const width = [26, 10, 4, 6, 32, 8, 6, 4, 30, 30]
  const line = (c) =>
    `| ${c.map((v, i) => cell(v).padEnd(width[i])).join(' | ')} |`
  console.log(
    '\n### Failure-mode audit (duplicated first, then silent, then the rest)\n',
  )
  console.log(
    line([
      'route',
      'scenario',
      'occ',
      'inline',
      'toast',
      'empty',
      'render',
      'api',
      'pageErrors',
      'consoleErrors',
    ]),
  )
  console.log(`| ${width.map((w) => '-'.repeat(w)).join(' | ')} |`)
  for (const r of rows) {
    console.log(
      line([
        r.route,
        r.scenario,
        r.occurrences,
        r.inlineError ? 'yes' : '-',
        r.toast.open ? `yes "${short(r.toast.text, 22)}"` : 'no',
        r.emptyStateWhileFailing ? `YES "${r.emptyPhrase}"` : '-',
        r.navFailed ? 'LOADFAIL' : r.rendered ? 'ok' : 'BLANK',
        r.apiCalls,
        r.pageErrors.length ? short(r.pageErrors[0], 28) : '-',
        r.consoleErrors.length ? short(r.consoleErrors[0], 28) : '-',
      ]),
    )
  }
}

let server = null
let browser = null
const results = []
try {
  server = await startServer()
  console.error(`vite up on ${BASE}`)
  browser = await chromium.launch()
  for (const [route, role] of ROUTES) {
    if (ONLY.length && !ONLY.includes(route)) continue
    for (const [scenario, waitMs] of SCENARIOS) {
      const row = await runScenario(browser, route, role, scenario, waitMs)
      results.push(row)
      console.error(
        `${scenario.padEnd(10)} ${route.padEnd(38)} occ=${row.occurrences} inline=${row.inlineError ? 'y' : '-'} ` +
          `toast=${row.toast.open ? 'y' : '-'} empty=${row.emptyStateWhileFailing ? 'Y' : '-'} render=${row.rendered ? 'ok' : 'BLANK'} ` +
          `api=${row.apiCalls} pg=${row.pageErrors.length}${row.redirected ? ` -> ${row.finalPath}` : ''}`,
      )
      if (process.env.AUDIT_DEBUG)
        console.error(
          `    toast="${row.toast.text}"\n    text="${row.excerpt}"`,
        )
    }
  }
} catch (err) {
  console.error('AUDIT ABORTED:', err)
} finally {
  if (browser) await browser.close().catch(() => {})
  killServer(server)
}

results.sort(
  (a, b) =>
    rank(a) - rank(b) ||
    a.route.localeCompare(b.route) ||
    a.scenario.localeCompare(b.scenario),
)
printTable(results)

const scored = results.filter((r) => !r.navFailed)
const A = scored.filter((r) => r.scenario === 'server-500')
const B = scored.filter((r) => r.scenario === 'net-abort')
const C = scored.filter(
  (r) => r.scenario === 'unauthorized-401' && r.apiCalls > 0,
)
const outcome = (label, list) =>
  console.log(
    `- ${label}: ${list.length}${list.length ? ` -> ${list.map((r) => `${r.route} [${r.scenario}]`).join(', ')}` : ''}`,
  )
console.log(
  `\n### Summary (${results.length} route-scenario runs: ${ROUTES.length} routes x ${SCENARIOS.length} scenarios)\n`,
)
outcome(
  'duplicated message (occurrences > 1)',
  scored.filter((r) => r.occurrences > 1),
)
outcome(
  'empty state while failing (scenario A)',
  A.filter((r) => r.emptyStateWhileFailing),
)
outcome(
  'silent in A (no failure text, no alert, no toast; rendered, API called)',
  A.filter(
    (r) =>
      !r.occurrences &&
      !r.inlineError &&
      !r.toast.open &&
      r.rendered &&
      r.apiCalls > 0,
  ),
)
outcome(
  'silent in B (no failure text, no alert, no toast; rendered, API called)',
  B.filter(
    (r) =>
      !r.occurrences &&
      !r.inlineError &&
      !r.toast.open &&
      r.rendered &&
      r.apiCalls > 0,
  ),
)
outcome(
  'no signal at all (A/B only; no text, no alert, no toast)',
  scored.filter(
    (r) =>
      r.scenario !== 'unauthorized-401' &&
      r.apiCalls > 0 &&
      !r.occurrences &&
      !r.inlineError &&
      !r.toast.open,
  ),
)
outcome(
  'blank or crashed (#root <= 200 chars)',
  scored.filter((r) => !r.rendered),
)
outcome(
  'page load failed (harness/infrastructure, not a UX finding)',
  results.filter((r) => r.navFailed),
)
outcome(
  'unhandled page errors',
  scored.filter((r) => r.pageErrors.length > 0),
)
outcome(
  'redirected (final path changed; expected for 401)',
  scored.filter((r) => r.redirected),
)
outcome(
  '401 did not redirect to /login',
  C.filter((r) => r.finalPath !== '/login'),
)
console.log(
  `\nInline alert present in ${results.filter((r) => r.inlineError).length} runs; toast opened in ${results.filter((r) => r.toast.open).length} runs.`,
)
console.log(
  `\nRun command: node scripts/audit-failure-modes.mjs  (vite :3993, unique failure text "${FAIL_TEXT}")`,
)

// fetch() keep-alive sockets and the killed child's stdio pipes can keep Node's
// event loop alive after the audit is done, so flush stdout and exit explicitly.
await new Promise((resolve) => process.stdout.write('', resolve))
process.exit(0)
