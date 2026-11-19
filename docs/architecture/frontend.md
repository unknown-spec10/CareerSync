# Frontend

> Scope: the React 18 + Vite 5 single-page app in `frontend/` — layout, routing and role gating, the
> shared API client, SSE consumption, UI state conventions, and the Vitest suite.
> Source of truth: `frontend/src/app/App.jsx`, `frontend/src/shared/api/api.js`,
> `frontend/src/test/setup.js`.

JavaScript and JSX only — there is no TypeScript and no PropTypes.

## Responsibilities

- Render two role-gated experiences (student, admin) behind one `react-router-dom` tree.
- Keep every HTTP call behind a single axios instance so auth headers, 401 handling and retries are
  implemented once.
- Consume backend SSE streams with `fetch` + `ReadableStream`, and abandon an interview with a
  beacon when a tab closes.
- Present loading, error and empty states, and report errors through toasts.
- Run a jsdom Vitest suite that mocks the HTTP boundary instead of component internals.

## File map

| Path | Role |
|---|---|
| `frontend/src/app/main.jsx` | React root: mounts `App` into `#root` (no `StrictMode`) |
| `frontend/src/app/App.jsx` | ErrorBoundary + Router, route table, page-vs-dashboard shell, theme, auth warm-up |
| `frontend/src/app/DashboardRouter.jsx` | `/dashboard` → role-specific dashboard redirect |
| `frontend/src/app/index.css` | Tailwind entry and component classes used by pages |
| `frontend/index.html`, `frontend/public/theme-init.js` | Shell HTML: `color-scheme` meta, fonts, and the blocking pre-paint theme script (a file, not inline, because the deployed CSP is `script-src 'self'`) |
| `frontend/src/shared/api/api.js` | axios instance, base-URL resolution, `apiUrl`, interceptors, retry wiring |
| `frontend/src/shared/utils/apiRetry.js` | `retryRequest` / `makeRetryable` exponential backoff |
| `frontend/src/shared/utils/apiError.js` | `getApiError(err, fallback)` → backend `detail` |
| `frontend/src/shared/utils/authToken.js` | In-memory JWT holder, sessionStorage as restore mirror |
| `frontend/src/shared/utils/secureStorage.js` | base64 sessionStorage store, legacy migration, 8 h session window |
| `frontend/src/shared/utils/navigation.js` | `getDashboardPath(role)` mapping |
| `frontend/src/shared/utils/sanitize.js` | `safeUrlTransform` for markdown links, email validation |
| `frontend/src/shared/hooks/useToast.js` | Toast queue (success/error/warning/info) |
| `frontend/src/shared/hooks/useCachedQuery.js` | Server-state cache: `useCachedQuery(key, fetcher, { ttlMs })`, `invalidate(key)`, `clearQueryCache()`, plus the `CACHE_KEYS` registry (the only place the keys and TTLs are defined). One entry per key with in-flight de-duplication, so a mutation on one page updates the persistent shell. Currently owns `credits` (30 s TTL) and `user` (5 min). |
| `frontend/src/shared/hooks/useTheme.js` | Theme preference (`system`/`light`/`dark`): `.dark` class, `<meta name="color-scheme">`, localStorage, cross-tab sync |
| `frontend/src/shared/hooks/useDialog.js` | Opens a native `<dialog>` with `showModal()`, maps `close` back to React, light-dismiss fallback |
| `frontend/src/shared/hooks/useDocumentTitle.js` | Sets the per-route `document.title` (`"<Page> · CareerSync AI"`) |
| `frontend/src/shared/utils/logout.js` | The single logout path: memory token, session mirror and axios header |
| `frontend/src/shared/components/ProtectedRoute.jsx` | Auth, expiry and role gate |
| `frontend/src/shared/components/DashboardLayout.jsx` | Sidebar shell, credit wallet, notifications, logout |
| `frontend/src/shared/components/ErrorBoundary.jsx` | The only class component; catches render errors |
| `frontend/src/shared/components/Toast.jsx` | `Toast` and `ToastContainer` (popover region + live region) |
| `frontend/src/shared/components/StatusBadge.jsx`, `EmptyState.jsx` | The two status/empty primitives: `StatusBadge` (`variant` admin/lane/compact × five tones) and `EmptyState` (icon/title/description/action). Admin and lane call sites go through them; a status vocabulary is passed in, never re-declared |
| `frontend/src/shared/api/endpoints.js` | The registry for the six non-axios endpoints (three SSE streams, `sendBeacon`, the OAuth redirect, the preview-token URL). A drift analyzer cannot see a `fetch`/`sendBeacon` call written inline; it can see this file |
| `frontend/src/shared/components/Modal.jsx`, `ConfirmDialog.jsx`, `SafeMarkdown.jsx` | Native `<dialog>` primitives and sanitized markdown |
| `frontend/src/features/interview/` | Example feature layout: `pages/`, `components/`, `hooks/`, `utils/` |
| `frontend/src/features/profile/` | `StudentProfile.jsx` is composition only (~240 lines); data lives in `hooks/` (`useProfileOverview`, `useResumeUpload`, `useScorecard`, `usePreviewToken`) and the rendered sections in `components/`. It used to be a single 1,400-line page with 30 `useState` and two `exhaustive-deps` suppressions. |
| `frontend/src/features/applications/` | `MyApplicationsPage.jsx` owns fetching and the status write; `frontend/src/features/applications/components/ApplicationTracker.jsx` is the presentational five-lane board (it also exports `LANES`/`mapStatusToColumn`, which the page reuses so the board and the summary counts cannot diverge). |
| `frontend/src/test/setup.js` | Vitest setup: jest-dom, framer-motion passthrough, browser API stubs |
| `frontend/vite.config.mjs` | Dev server, API base resolution, env injection |
| `frontend/vitest.config.mjs` | Test-only config: jsdom, globals, `@` alias |
| `frontend/Dockerfile`, `frontend/nginx.conf` | Build-time API base, SPA fallback, CSP origin |

Feature directories today: `admin`, `applications`, `auth`, `credits`, `dashboard`, `interview`,
`jobs`, `learning`, `profile`, `recommendations`, `resume`.

## How it works

1. **Boot** — `frontend/src/app/main.jsx` calls `createRoot(...).render(<App />)` with no
   `StrictMode`. `App` wraps `ErrorBoundary` → `MotionConfig reducedMotion="user"` →
   `BrowserRouter` → `AppContent`, and calls `useTheme()` so the theme applies on every route, auth
   screens included. The theme preference is `system` (follow the OS, store nothing), `light` or
   `dark`; it is reflected onto two surfaces at once — the `.dark` class that Tailwind reads, and
   `<meta name="color-scheme">`, which themes everything the browser paints itself (scrollbars,
   form controls, pickers). `index.html` carries the same meta plus a tiny pre-paint script so a
   stored override never flashes the wrong scheme, and `index.css` maps the meta back onto the CSS
   `color-scheme` property (author CSS beats the meta's presentational hint).
2. **Auth warm-up** — a mount effect runs `secureStorage.migrateFromLocalStorage()` (moves legacy
   `localStorage` token/user/`db_applicant_id` into the session store) and seeds
   `api.defaults.headers.common['Authorization']` from `getAuthToken()` so the first request after a
   reload is authenticated.
3. **Route table** — declared inline in `AppContent` (`frontend/src/app/App.jsx`). Public: `/`,
   `/login`, `/register`, `/verify-code`, `/forgot-password`, `/reset-password`, `/jobs`,
   `/job/:jobId`. `/resend-verification` and `/verify-email` are not separate screens: the first
   redirects to `/verify-code`, and the second is gone (its backend endpoint is permanently 410).
   `VerifyCodePage` is the single verification screen — email + code + resend with the email
   carried in the query string, so it survives a refresh and can be linked from the login
   "email not verified" error. An unknown URL renders an inline not-found screen.
4. **Student routes** — each is wrapped in `<ProtectedRoute allowedRoles={['student']}>`:
   `/student/dashboard`, `/student/intelligence`, `/student/profile`, `/student/applications`,
   `/results/:applicantId`, `/dashboard/interview`, `/dashboard/interview/:sessionId`,
   `/dashboard/interview/results/:sessionId`, `/dashboard/learning-path/:pathId`,
   `/dashboard/learning-paths`, `/dashboard/credits/transactions`, `/dashboard/upgrade`.
5. **Admin routes** — `/admin/dashboard`, `/admin/users`, `/admin/jobs` plus `/admin/*`, which
   redirects to `/admin/dashboard`. `/dashboard` renders `DashboardRouter`, which reads the stored
   user and navigates to `getDashboardPath(user.role)` (`/student/dashboard` or `/admin/dashboard`),
   clearing the session if the stored user is unusable.
6. **Shell choice** — `isDashboardPath` is true for `/student*`, `/admin*`, `/dashboard*`,
   `/results*`, and for `/jobs` / `/job/*` when a user is stored; those render inside
   `DashboardLayout`. Auth screens hide the `Navbar`; the `Footer` only appears outside the dashboard.
7. **Gating** — `frontend/src/shared/components/ProtectedRoute.jsx` checks, in order:
   `checkSessionValidity()` (an 8 h `login_time` window), presence of token and user, JWT `exp`
   decoded from the payload, and role membership. Failure redirects to `/login` or to the user's own
   dashboard; while checking it renders `LoadingTransition`.
8. **Layout data** — `DashboardLayout` builds role-specific nav (7 student links, 3 admin links),
   fetches `GET /api/credits/balance` for students and re-polls it every 30 s for the wallet, derives
   notifications client-side (welcome, low credits, application count), and logs out by clearing
   storage and deleting the axios default header.
9. **Base URL** — `API_BASE_URL` in `frontend/src/shared/api/api.js` is
   `import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_URL || ''`.
   `apiUrl(path)` prefixes that base for anything not already absolute and strips trailing slashes.
   **Every raw `fetch`, SSE request and beacon must use `apiUrl`**: in production nginx serves
   `index.html` for unknown relative paths, so a bare `/api/...` fetch would fetch HTML, not JSON.
10. **Request interceptor** — attaches `Authorization: Bearer <token>` from `getAuthToken()` and
    deletes `Content-Type` when the body is `FormData` so the browser can set the boundary.
11. **401 handling** — the response interceptor first preserves an interview URL in
    `sessionStorage['post_login_redirect']` (read by `frontend/src/features/auth/pages/LoginPage.jsx`
    after login), then clears the token and session store and hard-redirects to `/login` unless
    already on `/login` or `/register`. 404, 429 and 5xx are logged only.
12. **Retries** — `makeRetryable(api, {maxRetries: 3, retryableStatuses: [408, 429, 500, 502, 503,
    504]})` from `frontend/src/shared/utils/apiRetry.js` retries with a 1 s → 10 s exponential delay,
    guarded by a `_retry` flag and a network-error code list.
13. **Errors in components** — `getApiError(err, fallback)` returns `err.response?.data?.detail` or the
    fallback. Hooks return `{success: false, error}` (or `{error}`) rather than throwing, and pages
    show the message as a toast or an inline state.
14. **SSE consumption** — three call sites use `fetch(apiUrl(...), {headers: {Authorization: ...}})`,
    then `response.body.getReader()` and `TextDecoder`. Each chunk is split on `\n`; only lines
    starting `data: ` are parsed, `[DONE]` is skipped, `{token}` is appended to the buffer and
    `{error}` becomes the error state. Heartbeat `: ping` comments are ignored by construction.
15. **SSE call sites** — hint: `frontend/src/features/interview/hooks/useInterviewSession.js`
    (`streamHint`); per-question feedback: the `QuestionAccordion` inside
    `frontend/src/features/interview/pages/InterviewResultsPage.jsx`, which aborts an in-flight stream
    with an `AbortController` on close; skill-gap analysis:
    `frontend/src/features/interview/components/SkillGapModal.jsx`, which strips markdown fences and
    `JSON.parse`s the accumulated buffer.
16. **Beacon** — `useInterviewSession.abandonSession()` calls
    `navigator.sendBeacon(apiUrl('/api/interview/abandon-beacon/<id>?abandon_token=<token>'))` on the
    `pagehide` event, because a beacon cannot send an `Authorization` header. `beforeunload` only
    prompts when an `interview_draft_*` localStorage key exists. The explicit Quit button instead uses
    axios `POST /api/interview/abandon/<id>` and does not navigate away if that call fails.
17. **Voice** — `frontend/src/features/interview/hooks/useAudioRecorder.js` caps a recording at
    `MAX_RECORD_SECONDS = 55` (under the 60 s axios timeout) and posts the blob to
    `/api/interview/transcribe`; a browser without `SpeechRecognition` loses live captions only, and
    the page says so instead of failing silently.
18. **Loading, empty, error** — `SkeletonLoader` for first paint of data-heavy pages, `Spinner` or an
    inline ring for in-flight submits, and card-style empty states (no sessions, no answers, no
    notifications). `useResultsPolling` bounds its own waiting: 2 s base interval growing to a 10 s
    cap, at most 60 attempts or 5 minutes, and a `processing` payload never overwrites rendered
    results.
19. **Toasts** — `useToast` returns the queue plus `success/error/warning/info`; the page that owns the
    hook must render `<ToastContainer toasts={...} removeToast={...} />`, which is why
    `SkillGapModal` renders its own. Toasts default to 3 s and dismiss on a timer or the close button;
    the timer pauses while focus is inside a toast. The stack is one `popover="manual"` element
    (top layer, no light dismiss) wrapped in an always-present live region, with `ariaNotify()` used
    where the browser has it. The stack is not shown while a modal `<dialog>` is open: queued toasts
    appear when the dialog closes, so a toast never stacks over a dialog the user is reading.
20. **Overlays** — every blocking overlay is a native `<dialog>` opened with `showModal()`, via
    `useDialog`: `Modal` (and therefore `ConfirmDialog`, the job-detail dialog, the resume-upload
    dialog, the AI-refresh dialog, the skill-gap analysis dialog and the learning-path video
    lightbox), the admin users drawer and the dashboard's mobile navigation. `Modal` supports a
    pinned `footer` for action rows that must stay visible while the body scrolls. The browser
    supplies the top layer, inert background, focus containment, Esc/back-gesture dismissal and focus
    return, so there is no `role="dialog"`, `aria-modal`, focus trap or `body` overflow lock in
    application code. Scroll containment and the entry/exit transitions are CSS in `index.css`
    (`dialog:modal`, `::backdrop`, `@starting-style`, `transition-behavior: allow-discrete`).
    `closedby` provides light dismiss (`any`), no dismiss (`none`), or Esc-only (`closerequest`); `ConfirmDialog` maps `closeOnOverlayClick={false}` to `none` and `closeOnEscape` is the separate opt-in, and where the attribute is unsupported `useDialog`
    reproduces it from pointer press/release. Non-modal surfaces (the notification panel) use the
    Popover API instead of a dialog.
21. **Feature placement** — new UI goes in a feature directory such as
    `frontend/src/features/interview/`: a page in `pages/`, a reusable piece in `components/`, data
    loading in `hooks/`, feature-only HTTP wrappers in `api/`. A page becomes reachable only when
    `frontend/src/app/App.jsx` imports it and adds a route; feature-agnostic pieces belong in
    `frontend/src/shared/`.
22. **Imports** — application code uses relative paths (`../../../shared/api/api`). The `@` → `src`
    alias is declared only in `frontend/vitest.config.mjs`, so application code must never import it.
23. **Server state** — a read that more than one surface needs goes through
    `shared/hooks/useCachedQuery.js`; the writing surface calls `invalidate(key)` after a successful
    mutation, and **every session-end path** calls `endSession()` (`shared/utils/session.js`) — `logout()`, the 401 interceptor, and each `ProtectedRoute` expiry branch — which clears both caches along with the token. Cache keys are identity-scoped (`epoch:identity:key`), so a missed clear cannot serve one account's entry to another. Do not add a second fetch of an owned key
    (`credits`, `user`) — that is how the header wallet and the upgrade page used to disagree.
24. **Overlays** — every blocking overlay is `Modal`/`ConfirmDialog` (native `<dialog>`, focus trap,
    Esc, focus return). No hand-rolled `fixed inset-0` dialogs: the two that existed in the interview
    flow are gone, and they were the only dialogs a keyboard user could not operate. `closedby`
    decides dismissal: `closeOnOverlayClick={false}` means no backdrop and no Esc (used for the
    destructive quit), and `closeOnEscape` is the separate opt-in.
25. **Buttons and labels** — every `<button>` carries an explicit `type` (`button` unless it
    submits), and every `<label>` is associated via `htmlFor`/`id` or wraps its control.
    `src/test/buttonType.test.js` fails the suite on the next untyped button.
26. **Page titles** — route→title lives in one map, `src/shared/utils/routeTitles.js`; do not
    maintain a second copy in a layout or a dashboard.
27. **End-to-end** — `npm run test:e2e` runs the Playwright smoke spec (`e2e/`) against
    `E2E_BASE_URL` (default `http://127.0.0.1:3000`); it self-skips when no server is reachable, so
    it is safe in a bare checkout. It is not part of `npm test`.

## Demo honesty rules

This is a demo profile: seeded SQLite, a demo account, no billing. The UI must not imply
otherwise. These rules are enforced by review, and several are covered by tests.

- **No invented numbers.** No usage counts, placement rates, "trusted by N" claims, testimonials,
  university logos or salary figures. Pricing and quotas mirror the real values in
  `backend/app/config.py` (`CREDIT_CONFIG`, `DEFAULT_WEEKLY_CREDITS`) and plan switching is labelled
  as a demo action that takes no payment.
- **No copy for features that do not exist.** Coding questions, micro-practice sessions, the
  employer portal, RAG/`/ask` and payments are unimplemented (see
  [status.md](../reference/status.md)); they must not appear in pricing tables or feature lists.
- **A failed read is an error, never an empty state.** Each data surface tracks
  `loading | success | empty | error`; `error` renders a visible `role="alert"` card with a retry.
  `getApiError` normalises every backend `detail` shape (string, Pydantic array, nested object) to
  one string so an error can never crash the page or render as `[object Object]`.
- **One channel per failure — never both.** When the surface can show the failure inline (a load
  banner, a form alert, a dialog's own error area), that is the only channel: no toast with the same
  text. A toast is used only when there is no inline surface (fire-and-forget actions, validation
  inside a drawer form, background refresh, success confirmation). Toasts never appear over an open
  modal: `ToastContainer` defers them until the dialog closes. Both rules are covered by tests
  (`AdminUsersPage`, `LoginPage`) that assert the message renders **exactly once**.
- **Never infer a positive judgement from missing data.** A missing ATS score renders an em dash,
  not a default score; a failed skill-gap summary says so instead of claiming proficiency.
- **Vendor and model names stay out of the DOM.** Provider names belong in logs and docs, not in
  badges or toasts.



| Name | Default | Effect |
|---|---|---|
| `VITE_API_BASE_URL` | unset | First choice for the API base; read by `vite.config.mjs` and `api.js` |
| `VITE_API_URL` | unset | Fallback name for the same value (used by `frontend/Dockerfile`) |
| (resolved base) | `http://localhost:8000` | What `vite.config.mjs` injects for both names when neither is set |
| Dev server port | `3000` | `vite.config.mjs` `server.port`; proxies `/api`, `/upload`, `/parse` to the base |
| Container port | `8080` | nginx listener; Cloud Run sets `PORT` in the environment, not the bundle |
| Docker build arg | `VITE_API_URL` | Baked into the bundle at build time; also fills `__API_ORIGIN__` in the CSP |

Runtime constants that behave like configuration:

| Constant | Value | Where |
|---|---|---|
| axios timeout | 60 s | `frontend/src/shared/api/api.js` |
| retry count / statuses | 3 / 408, 429, 500, 502, 503, 504 | `frontend/src/shared/api/api.js` |
| retry delay | 1 s doubling to a 10 s cap | `frontend/src/shared/utils/apiRetry.js` |
| session window | 8 h from `login_time` | `frontend/src/shared/utils/secureStorage.js` |
| recording cap | 55 s | `frontend/src/features/interview/hooks/useAudioRecorder.js` |
| results polling | 2 s → 10 s, 60 attempts / 5 min | `frontend/src/features/interview/hooks/useResultsPolling.js` |

## Failure UX invariants

These are enforced by review, by `src/test/uiFeedback.test.js`, and by the two auditors in
[testing.md](../operations/testing.md) (`npm run audit:feedback`, `npm run audit:failures`).

1. **One channel per failure.** If the surface can show the failure inline (banner, form alert, dialog
   error area), that is the only channel — no toast with the same text. A toast is used only when there
   is no inline surface. Toasts de-duplicate identical text and never appear over an open modal.
2. **An error state must be rendered.** A `useState` error value that is written but never read is a
   defect (the `dead-error-state` rule): the user sees a screen with no explanation.
3. **A failed read is never an empty state.** Empty states ("No applications yet", "No sessions",
   zeroed counters) render only after a *successful* empty response; while a read has failed the error
   card is the only body content.
4. **`role="alert"` on every inline error**, with the backend detail and a Retry action.
5. **Distinguish "not found" from "could not load".** A 404 renders a not-found screen; a network or
   5xx failure renders an error screen with Retry. A server outage must never read as a missing record.
6. **Do not navigate away on a load failure.** The user stays on the page with a Retry; only auth
   failures (401) redirect.
7. **A console-only catch must justify itself.** `// silent-ok: <reason>` inside the catch is the
   only way to acknowledge one; the guard fails the build on an unmarked bare `console.*` catch. The
   marker is for teardown, local-storage fallbacks and optional enrichment — never for a read whose
   result the user is waiting on.

## Contracts & invariants

- `frontend/src/shared/api/api.js` is the only axios instance. Feature `api/` modules import it.
- Any non-axios network call (fetch, SSE, beacon) goes through `apiUrl()`; a relative URL is a bug in
  production, not a shortcut.
- The JWT is read through `frontend/src/shared/utils/authToken.js`. `secureStorage` is base64, not
  encryption, and sessionStorage is the restore mirror — not a security boundary.
- 401 handling is centralised: no page implements its own logout-and-redirect.
- Hooks return result objects, never throw; components translate them into toasts or inline states.
- Tests mock `frontend/src/shared/api/api.js`; a test that mocks a hook or a component is testing a
  different contract and is called out below.
- No TypeScript, no PropTypes, no path alias in application code; default exports for pages and
  components, named exports for hooks and utilities.

## Design system

- **One token layer.** Colour lives as CSS variables on `:root` and `.dark` in
  `frontend/src/app/index.css` and is exposed through `tailwind.config.js` (`canvas`, `surface-raised`,
  `surface-sunken`, `surface-overlay`, `hairline`, `hairline-strong`, `ink`, `ink-muted`, `ink-subtle`,
  `primary`, `success`, `warning`, `error`). Components use those tokens, not raw palette steps. There
  is **no** `.dark <utility>` override blanket: dark mode is the token layer plus per-component
  `dark:` variants where a literal colour is genuinely needed (status chips).
- **No invented shades.** `tailwind.config.js` defines only real Tailwind steps for the brand ramps.
  A class like `text-red-650` does not exist and silently emits nothing — do not reintroduce one.
- **Type and shape.** `text-overline` / `text-caption` / `text-body` / `text-body-lg` / `text-title`
  / `text-display-*` are the scale; avoid `text-[11px]`/`text-[9px]` (9–10 px is below comfortable
  legibility). `rounded-pill` (not `rounded-full`) is the pill radius; `rounded-card` and
  `rounded-panel` are the surface radii.
- **Fonts.** Two families only: Hanken Grotesk (`font-display`) and Inter (`font-body`), both loaded
  in `frontend/index.html`; `font-mono` maps to the system mono stack. `body` sets the base family.
- **Primitives.** Buttons `app-btn-primary|secondary|sm`, inputs `app-input|app-input-sm|app-textarea`,
  surfaces `surface-card|surface-card-interactive`, layout `landing-shell|landing-section`,
  `app-page-title|app-page-subtitle|app-section-title|app-label`.
- **Overlays.** Every blocking overlay is a native `<dialog>` through `Modal` (see item 20); nothing
  hand-rolls `fixed inset-0`, `role="dialog"`, a focus trap or a body scroll lock.

## Network layer rules

- **Retries never duplicate a write.** `shared/utils/apiRetry.js` retries GET/HEAD/OPTIONS and 429
  (the server did not process the request). A POST/PATCH/PUT/DELETE is not retried unless it opts in
  with `{ retryable: true }` and the server treats it idempotently — a timed-out
  `POST /api/interview/start` may already have charged, so a retry would create a second session.
- **One read per screen.** `shared/api/api.js` wraps the adapter to coalesce identical concurrent
  GETs and to serve a repeated GET from a 2 s read-through cache. Cache-busting `?t=`/`?_=` params
  are ignored in the key; **any write clears the cache**, so a read after a mutation is fresh.
  `{ cacheFor: 0 }` opts a GET out, and requests with an `AbortSignal` always bypass both.
- **Polling pauses when the tab is hidden** (`document.visibilityState`) and refreshes once on return.

## Performance

- Routes are code-split: `frontend/src/app/App.jsx` imports pages with `React.lazy()` inside a
  single `<Suspense fallback={<LoadingTransition isLoading />}>`; the landing page, `Navbar`,
  `Footer`, `DashboardLayout`, `ProtectedRoute` and `DashboardRouter` stay eager. The build emits
  one chunk per page (22 chunks) with an ~400 kB entry instead of a single ~880 kB bundle.
- Route titles come from `useDocumentTitle` (`frontend/src/shared/hooks/useDocumentTitle.js`) driven
  by a pathname map in `App.jsx`, so tabs, history and screen readers get a real title.
- Images in the shell carry explicit dimensions; a missing logo/avatar falls back to local initials
  or an icon tile rather than a third-party avatar service.

## Accessibility

- A "Skip to main content" link is the first focusable element, targeting `#main-content`.
- Exactly one `<main>` landmark per route: `App.jsx` provides it outside the dashboard shell,
  `DashboardLayout` provides it inside (page components must not add another).
- Paged/streaming surfaces use `role="status"` + `aria-live="polite"` (transcription status,
  streaming hints and feedback, analysis-ready notice); failures use `role="alert"`.
- The base `:focus-visible` ring is an outline plus offset — it must not set `border-radius`, which
  visibly deformed pill controls while focused.
- Reduced motion is honoured in CSS (loops stop, active-work spinners slow down, spatial movement is
  removed) and in framer-motion via `MotionConfig reducedMotion="user"` in `App.jsx`.

## Known gaps

- `frontend/src/features/interview/pages/InterviewSessionPage.test.jsx` mocks the
  `useInterviewSession` hook and `useAudioRecorder`, not the HTTP boundary — the one test that departs
  from the convention.
- Three SSE call sites read `secureStorage.getItem('token')` directly instead of `getAuthToken()`,
  which `frontend/src/shared/utils/authToken.js` documents as the only sanctioned reader.
- The `recommendations` feature has only a hook (`frontend/src/features/recommendations/hooks/`) and no
  page; it is consumed by other features rather than routed to.
- **Demo artefacts left in the backend.** Activating "Pro" still writes a `bonus` credit transaction,
  and `backend/app/email_verification.py` still builds `/verify-email` links for a function with no
  callers (the frontend route no longer exists).
- **No visual-regression check.** `frontend/scripts/screenshot.mjs` was fixed to intercept only
  `/api/` paths, but nothing compares its output between commits.

## Where to change it

| Task | File |
|---|---|
| Add or re-gate a route | `frontend/src/app/App.jsx` |
| Change role → dashboard mapping | `frontend/src/shared/utils/navigation.js` |
| Change auth/expiry gating | `frontend/src/shared/components/ProtectedRoute.jsx` |
| Change sidebar navigation, wallet, or logout | `frontend/src/shared/components/DashboardLayout.jsx` |
| Change a colour, radius or type token | `frontend/src/app/index.css` (`:root` / `.dark`) + `tailwind.config.js` |
| Open a new modal or drawer | `frontend/src/shared/components/Modal.jsx` + `frontend/src/shared/hooks/useDialog.js` |
| Add a route title | `frontend/src/app/App.jsx` title map + `useDocumentTitle` |
| Change the theme model (system/light/dark) | `frontend/src/shared/hooks/useTheme.js` + `frontend/public/theme-init.js` |
| Change base-URL resolution, auth headers, 401 behaviour | `frontend/src/shared/api/api.js` |
| Change retry policy | `frontend/src/shared/utils/apiRetry.js` |
| Change API base or dev proxy | `frontend/vite.config.mjs`, `frontend/Dockerfile`, `frontend/nginx.conf` |
| Change test environment or framer-motion passthrough | `frontend/vitest.config.mjs`, `frontend/src/test/setup.js` |
| Add a feature | a new directory under `frontend/src/features/`, plus a route in `frontend/src/app/App.jsx` |
