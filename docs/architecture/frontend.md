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
- Consume backend SSE streams with `fetch` + `shared/api/streamNamedSse.js`; abandoning an
  interview is explicit (Quit), never inferred from an unload that may be a reload.
- Present loading, error and empty states, and report errors through toasts.
- Run a jsdom Vitest suite that mocks the HTTP boundary instead of component internals.

## File map

| Path | Role |
|---|---|
| `frontend/src/app/main.jsx` | React root: mounts `App` into `#root` (no `StrictMode`) |
| `frontend/src/app/App.jsx` | ErrorBoundary + Router, route table, page-vs-dashboard shell, theme, auth warm-up |
| `frontend/src/app/DashboardRouter.jsx` | `/dashboard` → role-specific dashboard redirect |
| `frontend/src/app/index.css` | Tailwind entry, self-hosted Hanken Grotesk & Inter (`@fontsource/*`) imports, and component classes used by pages |
| `frontend/index.html` | Shell HTML: `color-scheme` meta and the minified inline pre-paint theme guard, allowlisted by its exact `'sha256-...'` digest in `frontend/nginx.conf` `script-src` (no `'unsafe-inline'`) |
| `frontend/src/shared/api/api.js` | axios instance, base-URL resolution, `apiUrl`, interceptors, retry wiring |
| `frontend/src/shared/api/streamNamedSse.js` | The SSE transport for live-interview streams (`liveTurn`, `liveCopilot`). Posts through `endpointUrl` and `authHeaders`, decodes the `ReadableStream` with `TextDecoder({ stream: true })`, splits frames on blank lines, parses `event:`/`data:` JSON payloads, ignores heartbeat comments, retries once on 401 via `tryRefreshAccessToken` (or falls back to ending the session), and propagates server error details on non-OK responses |
| `frontend/src/shared/utils/apiRetry.js` | `retryRequest` / `makeRetryable` exponential backoff |
| `frontend/src/shared/utils/apiError.js` | `getApiError(err, fallback)` → backend `detail` |
| `frontend/src/shared/utils/authToken.js` | In-memory JWT holder, sessionStorage as restore mirror |
| `frontend/src/shared/utils/secureStorage.js` | base64 sessionStorage store, legacy migration, 8 h session window |
| `frontend/src/shared/utils/navigation.js` | `getDashboardPath(role)` mapping plus safe post-login return-URL validation and role-bounded storage helpers |
| `frontend/src/shared/utils/sanitize.js` | Email validation (`sanitizeEmail`) |
| `frontend/src/shared/utils/clipboard.js` | `copyTextToClipboard(text)` shared copy helper: modern Clipboard API with a temporary-textarea `execCommand('copy')` fallback; never throws, resolves true/false, used by debrief reference/code copy, cover-letter composer, application tracker, support/report-bug actions and live-interview notes |
| `frontend/src/shared/utils/downloadBlob.js` | `downloadBlob(blob, filename)` shared file-download helper: creates an object URL, appends a temporary anchor, clicks it and removes the anchor in `finally`, deferring `revokeObjectURL` by a `setTimeout(..., 0)` so asynchronous browser downloads are not cancelled; a click exception propagates after cleanup while the URL is still revoked. Used by Debrief markdown export, SecuritySection data export and `usePreviewToken` downloads |
| `frontend/src/shared/utils/calendarExport.js` | Interview date/time helpers (`parseInterviewDate`, `serializeInterviewDateTime`, `isInterviewInPast`), Google Calendar and RFC 5545 `.ics` builders (`buildGoogleCalendarUrl`, `buildInterviewIcs`, `downloadInterviewIcs`, `foldIcsLine` at 75 UTF-8 octets per content line), and date-bucketed bell reminders (`buildInterviewReminder`: today/tomorrow/within-48h with date-scoped IDs, static interviewing-status fallback when undated, >48h or past) |
| `frontend/src/shared/hooks/useBusyAction.js` | Shared busy-action focus helper: keeps async buttons focusable with `aria-disabled`/`aria-busy` instead of native disabled, blocks duplicate clicks/form submits synchronously, and calls optional `onBlocked` handlers so blocked-close announcements work |
| `frontend/src/shared/hooks/useCopyStatus.js` | Shared copy-status helper (`copied`/`failed` state, timer cleanup and `reset()`) used by Debrief and CoverLetterComposer with a shared LiveRegion |
| `frontend/src/shared/hooks/useToast.js` | Toast queue (success/error/warning/info) |
| `frontend/src/shared/hooks/useCachedQuery.js` | Server-state cache: `useCachedQuery(key, fetcher, { ttlMs })`, `invalidate(key)`, `clearQueryCache()`, plus the `CACHE_KEYS` registry (the only place the keys and TTLs are defined). One entry per key with in-flight de-duplication, so a mutation on one page updates the persistent shell. Failed entries are not auto-retried on render; an explicit `fetchCachedQuery(..., { force: true })` (preserving the API error detail) or a consumer fetch pass retries them and clears the error. Owns `credits` (30 s), `user` (5 min), `applications` (60 s), `studentApplicant`/`studentProfile`/`studentResumes`/`resumeScorecard` (2 min), `dashboardRecommendations`/`liveInterviewHistory` (60 s) and `notifications` (30 s). |
| `frontend/src/shared/api/queries.js` | The shared reads (`loadCurrentUser`, `loadCredits`, `loadApplications`, profile/applicant/scorecard/recommendations/interview-history reads, and `loadNotifications`) each resolving a defined value and routing failures through one `readFailure` policy. `loadApplications` is the **only** caller of `GET /api/student/applications/jobs` and normalises `Array \| {applications} \| {jobs}` to an array; `src/test/applicationReadOwner.test.js` fails the suite if any other non-test source names the URL. `loadNotifications` normalises `{notifications, unread_count}` from `GET /api/student/notifications`. |
| `frontend/src/shared/hooks/useTheme.js` | Theme preference (`system`/`light`/`dark`): `.dark` class, `<meta name="color-scheme">`, localStorage, cross-tab sync |
| `frontend/src/shared/hooks/useDialog.js` | Opens a native `<dialog>` with `showModal()`, maps `close` back to React, light-dismiss fallback. The `close` handler ignores an event delivered while the element is open: under StrictMode the teardown's `close()` queues an event that arrives after the effects re-open the dialog, which used to dismiss the Job Details dialog on its own; a real Esc/backdrop dismissal still reaches the owner |
| `frontend/src/shared/hooks/useDocumentTitle.js` | Sets the per-route `document.title` (`"<Page> · CareerSync AI"`) |
| `frontend/src/shared/utils/logout.js` | The single logout path: memory token, session mirror and axios header |
| `frontend/src/shared/components/ProtectedRoute.jsx` | Auth, expiry and role gate |
| `frontend/src/shared/components/DashboardLayout.jsx` | Sidebar shell, credit wallet, persisted job-alert notification panel (cached `notifications` read with unread count and mark-read calls) merged with client-derived notices (welcome, low-credit, and one per interviewing application keyed by `application_id`; healthy-credit quota and generic pipeline counts are omitted), logout. Reminder buckets refresh at local midnight and on tab visibility, Mark read re-announces through a reset LiveRegion, and shared reads refetch when the tab returns. Anonymous and employer sessions get the public `Navbar`/read-only UX while Apply stays role-gated |
| `frontend/src/shared/components/ErrorBoundary.jsx` | The only class component; catches render errors |
| `frontend/src/shared/components/Toast.jsx` | `Toast` and `ToastContainer` (popover region + live region); defers over open `<dialog>`s both at toast creation and when a dialog opens later, pausing the dismissal timer until dialogs close |
| `frontend/src/shared/components/Heading.jsx` | Semantic heading primitive (`level` 1-6 required); `variant="section"` is reserved for `h2` and rejected on deeper levels; shared typography variants (`page`/`section`/`card`/`subsection`). `eslint.config.mjs` adds static guardrails for raw h1/h3-h6 `.app-section-title`, raw h2-h6 `.app-page-title` (including template literals and dynamic class expressions), dynamic Heading `variant`, and dynamic `level` paired with `variant="section"` |
| `frontend/src/shared/components/Tabs.jsx` | Composable accessible `Tabs`/`TabList`/`Tab`/`TabPanel` primitive: roving tabindex, arrow/Home/End keyboard navigation, and `aria-controls` emitted only on the selected tab (or when a caller passes an explicit `controls`, including `null` to suppress it) so unmounted inactive `TabPanel`s never leave dangling references |
| `frontend/src/shared/components/LiveRegion.jsx` | Central polite/assertive live-region announcer (debounce support) used by debrief, interview, AI Guru, Evaluating, notifications and busy-action flows; keeps the node mounted for reliable registration and suppresses initial-mount announcements unless `announceOnMount` is set |
| `frontend/src/shared/components/Disclosure.jsx` | Composable disclosure context/trigger/panel (`useDisclosure`): stable panel ID; `aria-expanded` always, `aria-controls` only while the panel is mounted/expanded so a collapsed unmounted panel never leaves a dangling reference |
| `frontend/src/shared/components/Tooltip.jsx` | Shared portal tooltip for collapsed sidebar controls (hover/focus/Escape, viewport clamping, scroll-aware); returns non-element children untouched when disabled/empty and opens if an already-focused trigger becomes enabled |
| `frontend/src/shared/components/RadioCardGroup.jsx` | Native radio-input card group used by `CreateLearningPathDrawer` and `ResumeBuilderModal` (arrow-key/checked semantics without custom radio roles) |
| `frontend/src/shared/components/Drawer.jsx` | Shared native-`<dialog>` drawer wrapper with modal semantics, focus return and explicit dismissal controls; used by `CreateLearningPathDrawer`, `AdminJobReviewDrawer`, `AdminUsersPage` and the mobile navigation in `DashboardLayout` |
| `frontend/src/shared/components/CoverLetterComposer.jsx` | Shared editable cover-letter field with AI draft/regenerate (`POST /api/student/cover-letter/generate`, per-click idempotency key, 2 credits, tone/length controls, optional external job description), copy via shared clipboard, generation-in-flight callback/disabled state and inline error preservation |
| `frontend/src/shared/hooks/usePopover.js` | Progressive-enhancement non-modal popover hook (native `popover="auto"` + `popovertarget`, fallback `hidden`/Escape/outside-pointer). Exposes `aria-expanded`/`aria-controls` and `role="region"`; Escape closes without stealing focus from outside the popover/trigger and only restores focus when focus was inside |
| `frontend/src/shared/components/StatusBadge.jsx`, `EmptyState.jsx`, `ErrorNotice.jsx` | The status/empty/error primitives: `StatusBadge` (`size` xs/sm/md × five tones), `EmptyState` (icon/title/description/action) and `ErrorNotice` (title/message + optional Retry; every page uses it instead of hand-rolling the error banner). Admin and lane call sites go through them; a status vocabulary is passed in, never re-declared |
| `frontend/src/shared/api/endpoints.js` | The registry for the five non-axios endpoints (two live-interview SSE streams, the OAuth redirect, the resume preview and download URLs). A drift analyzer cannot see a `fetch` call written inline; it can see this file |
| `frontend/src/shared/components/Modal.jsx`, `ConfirmDialog.jsx` | Native `<dialog>` primitives |
| `frontend/src/features/interview/` | Example feature layout: `pages/`, `components/`, `hooks/`, `audio/` (TTS adapter) |
| `frontend/src/features/profile/` | `StudentProfile.jsx` is composition; data lives in `hooks/` (`useProfileOverview`, `useResumeUpload`, `useResumeLibrary`, `useScorecard`, `usePreviewToken`) and the rendered sections in `components/`, including `ResumeBuilderModal.jsx` (ATS template/override builder backed by `POST /api/student/resumes/generate`), LinkedIn PDF import, and `SecuritySection.jsx` (bounded data export, the 7-day scheduled-deletion/cancel flow, and verified primary email change for password accounts with an OAuth-only notice that hides the form). The dashboard's upload modal reuses `useResumeUpload`: a queued parse is reported as in progress, a duplicate is reported as already on file, a failed parse (`ok:false`, `status`/`parse_status:'failed'`) is an inline error that keeps the file selected, and only a fresh profile that carries parsed data reports success. The modal starts a clean attempt on every open/close, and the profile inputs clear after reading the file so the same file can be retried. `useScorecard` gives each request a generation and an `AbortController`, so a response from a previous job or a paused parse cannot overwrite the current score. `usePreviewToken` mints the short-lived purpose-bound iframe token with normal Bearer auth and performs downloads as a Bearer blob GET, leaving the URL grant preview-only. Profile editing uses shared dirty-state utilities and a router blocker: `?setup=manual`/`?edit=true` enter edit mode directly, dirty in-app/Back navigation and browser unload prompt for confirmation, saving/discarding clears the deep-link query, and `discardEdits` is separate from the route-leave `setSearchParams` exit so `blocker.proceed()` is not raced. `useResumeLibrary` surfaces the API error detail and clears it on retry; `useStudentResumes` preserves the chosen resume and loaded list while the apply modal is closed or a transient refresh fails. |
| `frontend/src/features/applications/` | `MyApplicationsPage.jsx` derives the lanes/activity/summary from the shared `applications` read (internal and external rows) and owns status, tracking-field, external-create/edit and delete writes (invalidate + one re-read); it does not fetch the list itself. `frontend/src/features/applications/components/ApplicationTracker.jsx` is the presentational five-lane board (it also exports `LANES`/`mapStatusToColumn`, which the page reuses so the board and the summary counts cannot diverge). `ApplicationFormFields.jsx` is the shared create/details form built on `FormField` (inline `aria-invalid`/`aria-describedby` errors, focus-first-invalid). It also hosts the shared `CoverLetterComposer` in the Add External Job and Application Details modals, validates external URLs as http(s) client-side (matching the backend), and allows `cover_letter` edits on internal as well as external rows; copy actions use `shared/utils/clipboard.js`. |
| `frontend/src/features/jobs/` | Every job description on the board (including its detail modal), on `/job/:id` and in the card is rendered by one component, `frontend/src/features/jobs/components/JobDescription.jsx`: it parses `#`–`###` headings, `**bold**`, `` `code` ``, protocol-allowlisted links (`http`/`https`/root-relative only), `- `/`* ` and ordered list items, `>` blockquotes and blank-line paragraphs into React elements, and every other construct — images, code fences, tables, raw HTML, unsafe hrefs — stays literal text. Its default `baseHeadingLevel` is 3 (clamped 1-6; nested headings shift to h4-h6) so a job description fits under a page/detail h2; callers can lower/raise the base for different hierarchies. It is the only markdown path in the app; its test fails if a job surface stops using it. `JobsPage.jsx` also owns student saved searches (`/api/student/saved-searches` list/create/apply/alert-toggle/delete), and `FilterBar.jsx` renders those controls (saved-searches popover on `usePopover`); the Save Search modal keeps API failures inline in `Modal`'s error banner, reopens clean, shows comma-separated keywords as `Skills (all required)` tags, and filters job skills with capped comma-token matching. `ApplyReviewModal` embeds the same `CoverLetterComposer`; generating disables modal submit/close, and errors render once in `Modal`'s in-body `role="alert"` banner (`submitError`), never as a duplicate toast. |
| `frontend/src/test/setup.js` | Vitest setup: jest-dom, browser API stubs |
| `frontend/vite.config.mjs`, `frontend/vendorChunks.mjs` | Dev server, API base resolution, env injection, and the vendor chunk split (the rules live in `vendorChunks.mjs` so they can be unit-tested) |
| `frontend/vitest.config.mjs` | Test-only config: jsdom, globals, `@` alias. Vitest is pinned to 3.x while the app builds on Vite 5 (`^5.1.4`): Vitest 4 requires Vite ≥6 internally, which would install a second, nested Vite 8 beside the app's Vite 5. The full suite is green on Vitest 3.x (1167 tests across 123 files, Dec 2026); 3.x is the coherent pairing until the app's Vite major moves, at which point Vitest 4 should be restored with it |
| `frontend/Dockerfile`, `frontend/nginx.conf` | Build-time API base, SPA fallback, CSP origin |

Feature directories today: `admin`, `applications`, `auth`, `credits`, `dashboard`, `interview`,
`jobs`, `learning`, `profile`, `recommendations`, `resume`.

## How it works

1. **Boot** — `frontend/src/app/main.jsx` calls `createRoot(...).render(<App />)` with no
   `StrictMode`. `App` wraps `ErrorBoundary` → `BrowserRouter` → `AppContent`, and calls `useTheme()`
   so the theme applies on every route, auth
   screens included. The theme preference is `system` (follow the OS, store nothing), `light` or
   `dark`; it is reflected onto two surfaces at once — the `.dark` class that Tailwind reads, and
   `<meta name="color-scheme">`, which themes everything the browser paints itself (scrollbars,
   form controls, pickers). `index.html` carries the same meta plus a tiny pre-paint script so a
   stored override never flashes the wrong scheme, and `index.css` maps the meta back onto the CSS
   `color-scheme` property (author CSS beats the meta's presentational hint). `MotionConfig` is the
   config-only export (≈0.6 kB gzip): the shell itself animates in CSS, so the `motion.*` runtime
   stays out of the entry chunk. See [Performance](#performance).
2. **Auth warm-up** — a mount effect runs `secureStorage.migrateFromLocalStorage()` (moves legacy
   `localStorage` token/user/`db_applicant_id` into the session store) and seeds
   `api.defaults.headers.common['Authorization']` from `getAuthToken()` so the first request after a
   reload is authenticated.
3. **Route table** — declared inline in `AppContent` (`frontend/src/app/App.jsx`). Public: `/`, `/login`, `/register`, `/verify-code`, `/forgot-password`, `/reset-password`, `/cancel-account-deletion` (the emailed account-deletion cancellation landing page, which only calls the API after an explicit button click), `/jobs`, `/job/:jobId`. `/resend-verification` and `/verify-email` are not separate screens: the first redirects to `/verify-code`, and the second is gone (its backend endpoint is permanently 410). `VerifyCodePage` is the single verification screen - email + code + resend with the email carried in the query string, so it survives a refresh and can be linked from the login "email not verified" error. An unknown URL renders an inline not-found screen.
   `/login`, `/register`, `/verify-code`, `/forgot-password`, `/reset-password`, `/jobs`,
   `/job/:jobId`. `/resend-verification` and `/verify-email` are not separate screens: the first
   redirects to `/verify-code`, and the second is gone (its backend endpoint is permanently 410).
   `VerifyCodePage` is the single verification screen — email + code + resend with the email
   carried in the query string, so it survives a refresh and can be linked from the login
   "email not verified" error. An unknown URL renders an inline not-found screen.
4. **Student routes** — each is wrapped in `<ProtectedRoute allowedRoles={['student']}>`:
   `/student/dashboard`, `/student/ai-guru`, `/student/profile`, `/student/applications`,
   `/results/:applicantId`, `/dashboard/interview`, `/dashboard/interview/:sessionId`,
   `/dashboard/interview/results/:sessionId`, `/dashboard/learning-path/:pathId`,
   `/dashboard/learning-paths`, `/dashboard/credits/transactions`, `/dashboard/upgrade`.
5. **Admin routes** — `/admin/dashboard`, `/admin/users`, `/admin/jobs` plus `/admin/*`, which
   redirects to `/admin/dashboard`. `/dashboard` renders `DashboardRouter`, which reads the stored
   user and navigates to `getDashboardPath(user.role)` (`/student/dashboard` or `/admin/dashboard`),
   clearing the session if the stored user is unusable. A signed-in role this demo has no portal for
   (`employer`) resolves to **`/no-portal`**: login, the guard and `DashboardRouter` all use
   `getDashboardPath`, and the page states that no employer portal exists and offers sign-out and the
   public job board. It is authenticated but role-agnostic, and renders inside the normal `<main>`,
   not the dashboard shell.
6. **Shell choice** — `isDashboardPath` is true for `/student*`, `/admin*`, `/dashboard*`,
   `/results*`, and for `/jobs` / `/job/*` when a user is stored; those render inside
   `DashboardLayout`. Auth screens hide the `Navbar`; the `Footer` only appears outside the dashboard.
7. **Gating** — `frontend/src/shared/components/ProtectedRoute.jsx` checks, in order:
   `checkSessionValidity()` (an 8 h `login_time` window), presence of token and user, JWT `exp`
   decoded from the payload, and role membership. Before redirecting to login, it saves the requested
   in-app path via `savePostLoginRedirect()` (rejecting unsafe or auth-loop paths): expired sessions
   (8 h timeout, expired JWT, or malformed token) redirect to `/login?reason=session_expired`, while
   signed-out deep links redirect to `/login`. Wrong-role visitors redirect to their own dashboard; a
   role with no portal resolves to `/no-portal` (never a student route its guard would reject and
   leave blank); while checking it renders `LoadingTransition`.
8. **Layout data** — `DashboardLayout` builds role-specific nav in three student groups (Overview,
   Job search, Practice — 6 links; Profile is reached from the user card, which keeps the list inside
   the sidebar's visible area) and 3 admin links,
   reads the student wallet from the shared `credits` cache entry (`GET /api/credits/balance` through
   `loadCredits`; see item 23 — there is no timer poll: a credit mutation invalidates the key and a
   hidden tab revalidates it once when it becomes visible), opens the **credits drawer**
   (`shared/components/CreditsDrawer.jsx`) from that wallet, which owns every balance state — ready,
   first-read loading, failed read with Retry, and the 404 onboarding case — plus the plan, the
   per-action costs and the last four ledger rows, loads persisted job alerts through the shared
   `notifications` cache entry (`GET /api/student/notifications`, server `unread_count`; mark-one/mark-all
   mutations refresh it), combines them with client-derived welcome/low-credit/application notices, and logs out by clearing
   storage and deleting the axios default header.
9. **Base URL** — `API_BASE_URL` in `frontend/src/shared/api/api.js` is
   `import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_URL || ''`.
   `apiUrl(path)` prefixes that base for anything not already absolute and strips trailing slashes.
   **Every raw `fetch`, SSE request and beacon must use `apiUrl`**: in production nginx serves
   `index.html` for unknown relative paths, so a bare `/api/...` fetch would fetch HTML, not JSON.
10. **Request interceptor** — attaches `Authorization: Bearer <token>` from `getAuthToken()` and
    deletes `Content-Type` when the body is `FormData` so the browser can set the boundary.
11. **401 handling** — the response interceptor preserves the current safe in-app URL in
    `sessionStorage['post_login_redirect']` via `savePostLoginRedirect()` (consumed by
    `frontend/src/features/auth/pages/LoginPage.jsx` via `consumePostLoginRedirect(user.role)` after
    login, falling back to `getDashboardPath` if disallowed for the signed-in role), then clears the
    token and session store and hard-redirects to `/login?reason=session_expired` unless already on
    `/login` or `/register`. `LoginPage` reads `reason=session_expired`, strips the query parameter,
    and renders a single inline `role="alert"` warning banner that clears on submit or error. **One
    401 is not a session expiry:** a 401 from
    `PATCH /api/auth/change-password` is the form's wrong-current-password check (the backend answers
    **400**; the interceptor keeps an older backend's 401 from signing the user out), so the form
    shows it inline and the session stays. 404, 429 and 5xx are logged only.
12. **Retries** — `makeRetryable(api, {maxRetries: 3, retryableStatuses: [408, 429, 500, 502, 503,
    504]})` from `frontend/src/shared/utils/apiRetry.js` retries with a 1 s → 10 s exponential delay,
    guarded by a `_retry` flag and a network-error code list.
13. **Errors in components** — `getApiError(err, fallback)` returns `err.response?.data?.detail` or the
    fallback. Hooks return `{success: false, error}` (or `{error}`) rather than throwing, and pages
    show the message as a toast or an inline state.
14. **SSE consumption** — the live interview's two streams (interviewer turn, copilot) go
    through `shared/api/streamNamedSse.js`: POST via the `shared/api/endpoints.js` registry
    (`liveTurn`/`liveCopilot`) with the bearer header, `fetch` + ReadableStream split on blank
    lines, `event:`/`data:` JSON frames, heartbeat `: ping` comments ignored. On a 401 the
    helper tries the refresh seam once and retries once; with no refresh endpoint in this
    codebase it falls back to the interceptor behaviour above (preserve the interview URL,
    end the session).
15. **SSE call sites** — interviewer turn and copilot in
    `frontend/src/features/interview/hooks/useLiveInterview.js`, each behind its own
    `AbortController` (barge-in aborts the turn stream and stops TTS together; queued replies
    flush after the stream closes).
16. **Abandon is explicit, never on unload** - the lobby's in-progress banner defaults to
    **Resume** and offers **Abandon & start new**, which uses axios
    `POST /api/live-interview/<id>/abandon`; the banner names the active role, mode and paused
    state and warns that the 10 credits already charged for that session are forfeited. A reload
    leaves the session CREATED/ACTIVE/PAUSED server-side. `InterviewSessionPage.jsx` hydrates the
    exact route session with `GET /api/live-interview/{sessionId}` through
    `useLiveInterview().fetchSession`, shows loading/retry/error/unavailable states, redirects terminal
    evaluating/ready sessions to results, and offers the caller's other active session when the requested
    one is missing or abandoned; the lobby still uses `GET /api/live-interview/active` (a CREATED
    session is auto-started on resume, a paused one opens the paused overlay). The workspace debounces
    CODE_SNAPSHOT autosave, retries a failed
    save, keeps a localStorage draft with unload `pagehide` keepalive, offers explicit Pause/Resume
    controls, and blocks sends/edits/executions once the time-limit or phase wrap-up dialog opens.
17. **Role-first lobby, three modes** — `Lobby.jsx` leads with the role (a `?job=` deep link, the
    resume's `target_role`, a catalog pick or free text), then the interview type, then the ranked
    recommendation and only then the setup form; changing either re-reads
    `GET /api/live-interview/problems` and re-ranks. `useLiveInterview` owns `mode`, `role`,
    `ranked`, `roles` and `needsProfile`, and `join()` sends the role with the create so the session
    is *for* it. Before any resume exists the applicant row does not, so the routes 404:
    `needsProfile` turns that into the "Add your resume to start" state with Start disabled, not an
    empty bank. A pacing 429 on a turn (the server rejects it before storing) rolls back the
    optimistic candidate bubble and returns the text to the composer, with the server's detail
    shown in the transcript's notice.
    Coding sessions mount `EditorPane` behind `lazy()` — Monaco is its own chunk, requested only
    when a coding workspace renders, never on a discussion session (pinned by
    `src/test/monacoLazy.test.js`). Discussion sessions mount `ScratchpadPane` instead: one
    textarea whose value rides the existing 20-second dirty `CODE_SNAPSHOT` with
    `language: "notes"`, with the language picker, Run drawer and Copilot tab absent.
    `Debrief`/`InterviewResultsPage` read `mode` and `role` from the poll payload, render the
    mode's rubric keys and label the learning-path CTA with the interviewed role. Behavioral
    (STAR) sessions use story notes in the same scratchpad/notes surface, show the behavioral
    rubric (`STAR Story Structure`, `Ownership & Impact`, `Reflection & Growth`,
    `Communication`), and never expose a Reference tab; coding/discussion debriefs render
    curated reference solutions in a `Tabs`-based Reference panel (language switch,
    side-by-side compare, shared-clipboard copy, Markdown export), and `debriefExport`
    suppresses reference content for behavioral builds even if a stale payload carries one.
    The lobby disables Start until the `/active` resumable check settles and offers Retry if
    that check fails, refreshes the banner instead of navigating when a server-reused
    active/paused session comes back from join, and re-syncs `/active` on abandon 404/409;
    `Evaluating` leaves 401 to the global redirect and stops polling on other terminal 4xx
    statuses with an inline recovery view.
18. **Voice** — `frontend/src/features/interview/hooks/useAudioRecorder.js` caps a recording at
    `MAX_RECORD_SECONDS = 55` (under the 60 s axios timeout) and posts the blob to
    `/api/interview/transcribe`; a browser without `SpeechRecognition` loses live captions only, and
    the page says so instead of failing silently.
19. **Loading, empty, error** — `SkeletonLoader` for first paint of data-heavy pages, `Spinner` or an
    inline ring for in-flight submits, and card-style empty states (no sessions, no answers, no
    notifications). `useResultsPolling` bounds its own waiting: a doubling interval (2 s, 4 s, 8 s)
    held at the 10 s cap, at most 60 attempts or 5 minutes, a `processing` payload that never
    overwrites rendered results, and a chain held while the tab is hidden that resumes with one read.
    `JobDetailsPage` keeps its two reads independent: the job paints the page as soon as it
    resolves, a **404 renders the not-found card** (a missing record is not a transient failure),
    and only a network/5xx failure renders the Retry card, while the student-profile read feeds the
    skill-match annotations in its own effect — its failure renders a separate `role="alert"` notice
    with a Retry, clears the match data rather than claiming a count, and never replaces the job.
    Both reads carry an `AbortController` plus a generation guard keyed on the job id, so a late
    response for a job the user has already left cannot overwrite the current one.
19. **Toasts** — `useToast` returns the queue plus `success/error/warning/info`; the page that owns the
    hook must render `<ToastContainer toasts={...} removeToast={...} />`. Toasts default to 3 s and
    dismiss on a timer or the close button; the timer pauses while focus is inside a toast. The stack
    is one `popover="manual"` element (top layer, no light dismiss) wrapped in an always-present live
    region, with `ariaNotify()` used where the browser has it. The stack is not shown while any modal
    `<dialog>` is open: toasts raised during a dialog stay queued, and a toast already on screen
    when a dialog opens is deferred/hidden and its timer paused; it appears/reappears once every
    dialog closes, so a toast never stacks over a dialog the user is reading. A component that owns its own queue *and* lives inside a dialog must
    not report there — the container would be deferred by the open dialog and unmounted with it.
    `SkillGapModal` therefore renders the paid "Build learning pathway" success and failure inline in
    its dialog body (`role="status"` / `role="alert"`) instead of raising a toast.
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
    reproduces it from pointer press/release. Non-modal surfaces use `usePopover` (the notification bell and saved-searches filter popover):
    native `popover="auto"` with a fallback, `role="region"`/`aria-expanded`/`aria-controls`,
    and scoped Escape focus restoration. `Drawer` wraps the shared native-dialog drawer used by
    `CreateLearningPathDrawer`; `RadioCardGroup` replaces custom radio roles with native radio
    inputs; `Disclosure` wires disclosure triggers/panels and omits `aria-controls` while the
    panel is unmounted; `Tooltip` portals collapsed-sidebar hints with hover/focus/Escape and
    focus-while-disabled handling; `Heading` requires explicit levels and forbids
    `variant="section"` below `h2`; `Modal` renders a persistent in-body `role="alert"` error
    banner (scrolled into view with reduced-motion-aware behavior).
21. **Resilience and support** - `ErrorBoundary` catches render failures with a role-aware
    recovery path, inline mode inside `DashboardLayout`, and a Report Bug clipboard action plus
    prefilled support email; `DashboardLayout` keys the boundary on `pathname + search` so query-only
    navigation resets it. `HelpSupportModal` is available from the desktop sidebar and mobile drawer
    footer, offers `support@careersync.com` copy/mailto actions, and `shared/utils/support.js`
    prefills only pathname (query strings and stacks are omitted) with raw and encoded body caps.
    Public-board sticky filter scroll padding falls back to the document root when no
    `ScrollableRegion` wraps the page; `DatePicker` is a labeled modal dialog with an inert
    background and Tab trap, and `ResumeUploadModal` shares the protected-master-profile opt-in.
22. **Feature placement** - new UI goes in a feature directory such as
    `frontend/src/features/interview/`: a page in `pages/`, a reusable piece in `components/`, data
    loading in `hooks/`, feature-only HTTP wrappers in `api/`. A page becomes reachable only when
    `frontend/src/app/App.jsx` imports it and adds a route; feature-agnostic pieces belong in
    `frontend/src/shared/`.
22. **Imports** — application code uses relative paths (`../../../shared/api/api`). The `@` → `src`
    alias is declared only in `frontend/vitest.config.mjs`, so application code must never import it.
23. **Server state** — a read that more than one surface needs goes through
    `shared/hooks/useCachedQuery.js`; the request (and its failure policy) lives in
    `shared/api/queries.js`; the writing surface calls `invalidate(key)` after a successful
    mutation, including both interview credit charges (`POST /api/live-interview/sessions` and
    `POST /api/interview/generate-learning-path/{session_id}`), so the shell wallet re-reads
    instead of serving the pre-charge balance. **Every session-end path** calls `endSession()`
    (`shared/utils/session.js`) — `logout()`, the 401 interceptor (except the change-password
    credential check above), and each `ProtectedRoute`
    expiry branch — which clears both caches along with the token. Cache keys are identity-scoped
    (`epoch:identity:key`), so a missed clear cannot serve one account's entry to another. Do not
    add a second fetch of an owned key
    (`credits`, `user`, `applications`) — that is how the header wallet and the upgrade page used to
    disagree, and how a status write used to leave the layout bell and the job board's Applied badges
    stale. The applications list has one owner: `loadApplications` in `shared/api/queries.js`, pinned
    by `src/test/applicationReadOwner.test.js`; every consumer (layout bell, job board, job details,
    dashboard, My Applications) reads it through the cache and the apply/status writes invalidate it.
    An apply invalidates it on every outcome, not only on success: a duplicate answers **409**, so the
    rejected apply re-reads the shared list, and if that re-read also fails the job stays marked
    applied from page state (cleared by the next successful read) instead of leaving a button whose
    only possible answer is another 409. A failed cache entry is not retried automatically by `useCachedQuery`; imperative callers use `fetchCachedQuery(..., { force: true })` and recommendation fetch passes retry previously errored profile/applicant enrichment reads so skills/city recover instead of staying blank. Profile loading tracks a sticky silent-refresh suppression flag that resets when the cached error clears.
24. **Overlays** - drawers and non-modal disclosure use the shared `Drawer` and `usePopover` primitives; every blocking overlay is `Modal`/`ConfirmDialog` (native `<dialog>`, focus trap,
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
  as a demo action that takes no payment. That honesty starts at the entry point: the header link is
  **"See plans"** (not "Upgrade Pro"), because there is no purchase to make, and it is not rendered
  at all for a student whose `credits.is_premium` is true — the drawer's "Change plan" is their path
  to downgrade.
- **No copy for features that do not exist.** Coding questions, micro-practice sessions, the
  employer portal, RAG/`/ask`, payments and email/push notification delivery are unimplemented (see
  [status.md](../reference/status.md)); they must not appear in pricing tables or feature lists.
- **A failed read is an error, never an empty state.** Each data surface tracks
  `loading | success | empty | error`; `error` renders a visible `role="alert"` card with a retry.
  `getApiError` normalises every backend `detail` shape (string, Pydantic array, nested object) to
  one string so an error can never crash the page or render as `[object Object]`.
- **One channel per failure — never both.** When the surface can show the failure inline (a load
  banner, a form alert, a dialog's own error area), that is the only channel: no toast with the same
  text. A toast is used only when there is no inline surface (fire-and-forget actions, validation
  inside a drawer form, background refresh, success confirmation). Toasts are deferred while a
  native `<dialog>` is open and their timer starts on mount, so a failure inside a dialog must use
  an inline `role="alert"` in that dialog (paid bypass, learning-path delete, admin credit adjust)
  — never a toast, and never closing the modal on error. Both rules are covered by tests
  (`AdminUsersPage`, `BypassModal`, `LoginPage`) that assert the message renders **exactly once**.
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
| debrief polling | sequential 1.5 s ticks after each response settles, 130 s timeout | `frontend/src/features/interview/components/Evaluating.jsx` |

## Failure UX invariants

These are enforced by review, by `src/test/uiFeedback.test.js`, and by the two auditors in
[testing.md](../operations/testing.md) (`npm run audit:feedback`, `npm run audit:failures`).

1. **One channel per failure.** If the surface can show the failure inline (banner, form alert, dialog
   error area), that is the only channel — no toast with the same text. A toast is used only when there
   is no inline surface. A dialog's own action reports inside the dialog (`role="alert"` for failure,
   `role="status"` for success), because a toast is deferred while the dialog is open and lost when it
   unmounts. Toasts de-duplicate identical text and never appear over an open modal.
2. **An error state must be rendered.** A `useState` error value that is written but never read is a
   defect (the `dead-error-state` rule): the user sees a screen with no explanation.
3. **A failed read is never an empty state.** Empty states ("No applications yet", "No sessions",
   zeroed counters) render only after a *successful* empty response. While the *first* read has failed
   the error card is the only body content; a failed *re-read* renders its `role="alert"` banner above
   the last successful value, which stays on screen — blanking a rendered board would throw away data
   the user already had. Retry refetches in place in both cases.
4. **`role="alert"` on every inline error**, with the backend detail and a Retry action.
5. **Distinguish "not found" from "could not load".** A 404 renders a not-found screen; a network or
   5xx failure renders an error screen with Retry. A server outage must never read as a missing record.
6. **Do not navigate away on a load failure.** The user stays on the page with a Retry; only auth
   failures (401) redirect. A wrong current password on the change-password form is a form error,
   not an auth failure: the route answers 400 and the form renders it inline.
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
- **Avatars render from a public URL.** `profile_picture_url` is the absolute
  `GET /api/media/avatar/{user_id}` URL and goes straight into an `<img src>` (`DashboardLayout`,
  `ProfileHeader`), which cannot send the bearer header — so that one route is unauthenticated and
  publicly cacheable. It only resolves `avatars/<user_id>/…` keys and returns an SVG placeholder
  when nothing is stored; every other storage read (resumes, `/static/`) stays authenticated.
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
  `app-page-title|app-page-subtitle|app-section-title|app-label`. Headings use the shared
  `Heading` component at an explicit level (no skipped levels; `variant="section"` is only
  valid on `h2`). No hand-rolled `fixed inset-0` dialogs; overlays use `Modal`/`ConfirmDialog`
  or the shared `Drawer`/`usePopover` primitives.
- **Overlays.** Every blocking overlay is a native `<dialog>` through `Modal` (see item 20); nothing
  hand-rolls `fixed inset-0`, `role="dialog"`, a focus trap or a body scroll lock.

## Network layer rules

- **Retries never duplicate a write.** `shared/utils/apiRetry.js` retries GET/HEAD/OPTIONS and 429
  (the server did not process the request). A POST/PATCH/PUT/DELETE is not retried unless it opts in
  with `{ retryable: true }` and the server treats it idempotently — a timed-out
  paid `POST` (e.g. live-session create) may already have charged, so a retry must rely on
  the server's reuse/idempotency rather than blindly re-posting.
- **One read per screen.** `shared/api/api.js` wraps the adapter to coalesce identical concurrent
  GETs and to serve a repeated GET from a 2 s read-through cache. Cache-busting `?t=`/`?_=` params
  are ignored in the key; **any write clears the cache**, so a read after a mutation is fresh.
  `{ cacheFor: 0 }` opts a GET out, and requests with an `AbortSignal` always bypass both.
- **Polling pauses when the tab is hidden** (`document.visibilityState`) and refreshes once on return.

## Performance

- Routes are code-split: `frontend/src/app/App.jsx` imports pages with `React.lazy()` inside a
  single `<Suspense fallback={<LoadingTransition isLoading />}>`; the landing page, `Navbar`,
  `Footer`, `DashboardLayout`, `ProtectedRoute` and `DashboardRouter` stay eager. The build emits
  one chunk per lazily imported page (23 `React.lazy` entries) instead of a single bundle.
- **The landing page has one entry point:** the hero banner's **Get Started Free** button. The
  shared `Navbar` and `Footer` suppress their Log In / Sign Up / Create Account controls on `/`,
  and the hero no longer renders an email capture form or pricing CTAs. Those controls remain on
  every other public page. `View Demo` and `Start Practice` use the same handler as the hero CTA.
- **framer-motion is gone from the codebase.** The four shell components (`App`, `Hero`,
  `Navbar`, `LoadingTransition`) and every page used to import `motion`/`AnimatePresence` for mount
  fades, a menu panel and card enter/exit. All of it is now CSS: `.app-reveal` (staggered with
  `--reveal-delay`), `.app-collapse`, `.app-loading-overlay` and `.app-loading-label` in
  `frontend/src/app/index.css`; spinners use Tailwind's `animate-spin`; the ATS dial transitions
  `stroke-dashoffset`. The dependency is uninstalled — there is no `motion.*` chunk left to load,
  and `frontend/src/test/shellChunk.test.js` fails if a source file imports it again or if
  `package.json` declares it. The mobile menu stays mounted and closes by collapsing its grid row,
  so both directions animate; `inert` keeps the closed panel out of the tab
  order. `frontend/src/test/shellChunk.test.js` walks the static import graph from `App.jsx` and
  fails if any framer-motion export other than `MotionConfig` becomes reachable from the entry.
- **Vendor and shared UI code sits in explicit long-lived chunks.** `frontend/vendorChunks.mjs`
  (wired into `vite.config.mjs` as `build.rollupOptions.output.manualChunks`) splits core packages
  and shared primitives into dedicated chunks: `react` + `react-dom` + `scheduler` in
  `vendor-react`, `react-router` + `react-router-dom` + `@remix-run` in `vendor-router`, `axios` in
  `vendor-axios`, tree-shaken `lucide-react` icons in `vendor-icons`, and shared public-facing UI
  primitives under `frontend/src/shared/components/` in `shared-ui`. A deploy that only changes
  route code leaves the vendor and icon URLs cached in returning browsers. Route-group shells
  (`Navbar`, `Hero`, `Footer`, `DashboardLayout`), eager app-shell wrappers (`ProtectedRoute`,
  `ErrorBoundary`, `LoadingTransition`), and feature drawers/modals (`CreditsDrawer`,
  `CoverLetterComposer`, `ResumeUploadModal`, `HelpSupportModal`) stay excluded from `shared-ui` so
  public routes never pull dashboard chrome or credits logic. `monaco-editor`,
  `@monaco-editor/react`, and `@excalidraw/excalidraw` also remain excluded from `manualChunks` so
  they stay behind lazy interview routes and Vite never injects them as site-wide `modulepreload`
  links in `index.html`. Rollup's `output.experimentalMinChunkSize` and
  `treeshake.manualPureFunctions` are intentionally not used because merging tiny shared modules
  caused Rollup to fold icons and helpers into unrelated Monaco grammar, Excalidraw, and lazy route
  chunks. `frontend/src/test/assets.test.js` pins the `vendorChunkFor` rules and nginx gzip
  threshold, and `frontend/src/test/chunkGraph.test.js` builds with `--manifest` to fail if any
  of the checked public route entries' static import closures pulls Monaco, Excalidraw,
  `credits`, or forbidden lazy chunks. The accepted trade-off is that all tree-shaken Lucide
  icons used anywhere in the app share one eager `vendor-icons` chunk (an icon used only on a
  lazy route is still fetched when a public route needs any icon), and `shared-ui` groups
  non-denylisted shared components; keep heavy new shared components in the denylist or lazy.
  Measured local production manifest on 2026-12-20: `vendor-icons` **46,156 B** raw and
  `shared-ui` **36,153 B** raw.
- **The logo ships at the size it is drawn.** The source art was 1024×1024 / **56,168 B** and was
  used as the favicon and in eight inline brand marks drawn at 28–40 px.
  `frontend/public/logo-64.png` (**3,401 B**) is the favicon (`sizes="64x64"`) and every inline
  brand mark, `frontend/public/logo-128.png` (**6,618 B**) is the apple-touch-icon, and the 1024 px
  file is gone. Every inline `<img>` also carries `width`/`height`, so the box is reserved before
  the image decodes. Per-page icon bytes: **56,168 → 3,401** (−52,767 B, −94%).
- **Below-the-fold media is deferred.** Course and stage thumbnails and the shell avatars carry
  `loading="lazy" decoding="async"` plus intrinsic dimensions; the above-the-fold brand logo stays
  eager. There were zero `loading="lazy"` attributes in `src/` before this.
- **`/assets/` keeps the immutable cache for imported media too, and nginx compresses small assets.**
  `frontend/nginx.conf` uses `location ^~ /assets/`; without the `^~` modifier the image/font regex
  location below it wins for hashed `.png`/`.svg`/`.woff2` files and serves them with the 30-day
  media TTL instead of the one-year `immutable` one. It also sets `gzip_min_length 256` (down from
  `1024`) so any remaining small JS or CSS chunks above 256 bytes are served gzip-compressed.
- **Job descriptions do not load a markdown engine.** The seeded descriptions use only `###`/`##`
  headings, `**bold**`, `- ` list items and blank-line paragraphs, so
  `frontend/src/features/jobs/components/JobDescription.jsx` renders exactly that as React elements
  (no HTML string anywhere, so no `dangerouslySetInnerHTML` and no sanitizer to get wrong).
  `react-markdown` + `rehype-sanitize` + `hast-util-sanitize` used to be a dedicated
  `skillMatch` chunk of **124.09 kB raw / 38.50 kB gzip**, static-imported by `/jobs` and
  `/job/:id` only; both the chunk and the now-unused `SafeMarkdown` wrapper were deleted, and the
  three packages are no longer dependencies. Route
  closure before → after (each imported chunk gzipped separately): `/jobs` 567.74 kB raw /
  179.70 kB gzip → 446.91 kB raw / 142.65 kB gzip, `/job/:id` 542.31 / 172.13 → 421.48 / 135.10;
  the interview route is unchanged at ~430 kB raw / 137.8 kB gzip. That change left the entry chunk
  alone; see the framer-motion and vendor-chunk bullets above.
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
- The controls a screen reader cannot reach are guarded by `frontend/src/test/a11yControls.test.jsx`:
  an auth outcome is announced (`role="status"` on success, `role="alert"` on failure) rather than only
  painted, every password-visibility toggle has an accessible name (`Show password`/`Hide password`),
  the interview question rail is a labelled `<aside>` with `aria-current` on the current question, and
  the learning-path actions (complete, delete, restore) are labelled `<button>`s with `aria-busy` —
  the pointer-only card they replaced could not be operated from the keyboard at all.
- The base `:focus-visible` ring is an outline plus offset — it must not set `border-radius`, which
  visibly deformed pill controls while focused.
- Reduced motion is honoured in CSS (loops stop, active-work spinners slow down, spatial movement is
  removed), including the shell's and the pages' entrance animations: `frontend/src/app/index.css`
  declares the `prefers-reduced-motion: reduce` override for `.app-reveal`, `.app-loading-overlay`
  and `.app-loading-label`, so the hero, the loading overlay, the mobile menu and every page that
  uses `.app-reveal` show their end state immediately. No JavaScript animation library is involved.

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
| Open a new modal or drawer | `frontend/src/shared/components/Modal.jsx` + `frontend/src/shared/hooks/useDialog.js` (or `Drawer.jsx` / `usePopover.js` for non-blocking surfaces) |
| Add a route title | `frontend/src/app/App.jsx` title map + `useDocumentTitle` |
| Change the theme model (system/light/dark) | `frontend/src/shared/hooks/useTheme.js` + inline theme guard in `frontend/index.html` (and its SHA-256 hash in `frontend/nginx.conf`) |
| Change base-URL resolution, auth headers, 401 behaviour | `frontend/src/shared/api/api.js` |
| Change retry policy | `frontend/src/shared/utils/apiRetry.js` |
| Change API base or dev proxy | `frontend/vite.config.mjs`, `frontend/Dockerfile`, `frontend/nginx.conf` |
| Change test environment or browser stubs | `frontend/vitest.config.mjs`, `frontend/src/test/setup.js` |
| Add a feature | a new directory under `frontend/src/features/`, plus a route in `frontend/src/app/App.jsx` |
