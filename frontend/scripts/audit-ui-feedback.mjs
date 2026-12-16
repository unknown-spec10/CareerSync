/**
 * Static audit for duplicated / silent UX feedback.
 *
 * A failure shown twice (inline banner *and* toast) reads as two incidents, and
 * a file-by-file review missed that class repeatedly. This makes the check
 * repeatable in a repo with no CI. It is an auditor, not a gate: it always exits
 * 0. The guard in `src/test/uiFeedback.test.js` fails on rule 1 only.
 *
 * Usage: node scripts/audit-ui-feedback.mjs [--json]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RULES = [
  'double-report',
  'duplicate-toast',
  'silent-catch',
  'dead-error-state',
]
// Toast shapes used here: toast.error(...), aliases such as `error: showError`,
// notify(...), or addToast(msg, 'error').
const TOAST_RE =
  /\b(?:toast\s*\.\s*(error|warning|success|info|addToast)|(show|notify)(Error|Warning|Success|Info)?)\s*\(/g
const STATE_RE =
  /\bset[A-Za-z]*(?:Error|Message|LoadError|DrawerError|PreviewError|ScorecardError|FetchError|StatusMessage)\s*\(/g
const SETTER_RE = /\bset[A-Z]\w*\s*\(/
const CONSOLE_RE = /\bconsole\s*\./
const THROW_RE = /\bthrow\b/
const NAV_RE =
  /\b(?:navigate|alert)\s*\(|window\s*\.\s*location|location\s*\.\s*(?:href|assign|replace)/
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const lineAt = (source, index) => source.slice(0, index).split('\n').length
const snippet = (source, index) =>
  source
    .slice(source.lastIndexOf('\n', index - 1) + 1)
    .split('\n')[0]
    .trim()

/** Blank comments and string bodies; `${...}` may be blanked too (fine here). */
function mask(source) {
  let out = ''
  for (let i = 0; i < source.length;) {
    const ch = source[i]
    let end = i
    if (ch === '/' && source[i + 1] === '/') {
      end = source.indexOf('\n', i)
      if (end < 0) end = source.length
    } else if (ch === '/' && source[i + 1] === '*') {
      end = source.indexOf('*/', i + 2)
      end = end < 0 ? source.length : end + 2
    } else if (ch === "'" || ch === '"' || ch === '`') {
      end = i + 1
      while (end < source.length && source[end] !== ch)
        end += source[end] === '\\' ? 2 : 1
      end = Math.min(end + 1, source.length)
    } else {
      out += ch
      i += 1
      continue
    }
    out += source.slice(i, end).replace(/[^\n]/g, ' ')
    i = end
  }
  return out
}

function matchClose(text, openIndex, open = '{', close = '}') {
  let depth = 0
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === open) depth += 1
    else if (text[i] === close && --depth === 0) return i
  }
  return -1
}

function catchBlocks(code) {
  const blocks = []
  for (const match of code.matchAll(/\bcatch\b\s*(?:\([^)]*\))?\s*\{/g)) {
    const open = match.index + match[0].lastIndexOf('{')
    const close = matchClose(code, open)
    if (close > open)
      blocks.push({
        line: lineAt(code, match.index),
        start: open + 1,
        end: close,
        body: code.slice(open + 1, close),
      })
  }
  return blocks
}

function splitArgs(text) {
  const args = []
  let start = 0
  let depth = 0
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = ''
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if ('([{'.includes(ch)) depth += 1
    else if (')]}'.includes(ch)) depth -= 1
    else if (ch === ',' && depth === 0) {
      args.push(text.slice(start, i))
      start = i + 1
    }
  }
  args.push(text.slice(start))
  return args.map((arg) => arg.trim())
}

function stringLiteral(text) {
  const match = text.match(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/)
  if (!match || (match[1] === '`' && match[2].includes('${'))) return null
  return match[2].replace(/\\(.)/g, '$1')
}

function severityOf(callee, args) {
  const name = callee.replace(/\s+/g, '')
  if (name === 'toast.addToast')
    return (stringLiteral(args[1] || '') || '').toLowerCase() || 'other'
  const toast = name.match(/^(?:toast\.)?(error|warning|success|info)$/)
  if (toast) return toast[1]
  const alias = name.match(/^(?:show|notify)(Error|Warning|Success|Info)?$/)
  return alias ? (alias[1] || 'error').toLowerCase() : 'other' // bare notify() is a failure alias
}

function toastCalls(source, code, from = 0, to = code.length) {
  const calls = []
  for (const match of code
    .slice(from, to)
    .matchAll(new RegExp(TOAST_RE.source, 'g'))) {
    const index = from + match.index
    const open = index + match[0].lastIndexOf('(')
    const close = matchClose(code, open, '(', ')')
    if (close < 0) continue
    const callee = match[0].slice(0, match[0].lastIndexOf('(')).trim()
    const args = splitArgs(source.slice(open + 1, close))
    calls.push({
      index,
      line: lineAt(source, index),
      text: stringLiteral(args[0] || ''),
      severity: severityOf(callee, args),
    })
  }
  return calls
}

export function findDoubleReports(source, file = '<inline>') {
  const code = mask(source)
  const findings = []
  for (const block of catchBlocks(code)) {
    const toast = toastCalls(source, code, block.start, block.end).find(
      (call) => call.severity === 'error' || call.severity === 'warning',
    )
    const write = [...block.body.matchAll(new RegExp(STATE_RE.source, 'g'))][0]
    if (!toast || !write) continue
    const writeIndex = block.start + write.index
    const writeLine = lineAt(source, writeIndex)
    findings.push({
      file,
      line: block.line,
      message: `catch reports one failure twice: toast at line ${toast.line}, inline state at line ${writeLine}`,
      evidence: [
        `toast (line ${toast.line}): ${snippet(source, toast.index)}`,
        `inline state (line ${writeLine}): ${snippet(source, writeIndex)}`,
      ],
    })
  }
  return findings
}

function functionRanges(code) {
  const ranges = new Map()
  const patterns = [
    /\bfunction\b\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{/g,
    /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g,
    /(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g,
  ]
  for (const pattern of patterns)
    for (const match of code.matchAll(pattern)) {
      const open = match.index + match[0].lastIndexOf('{')
      const close = matchClose(code, open)
      if (close > open)
        ranges.set(`${open}:${close}`, { start: open, end: close })
    }
  return [...ranges.values()]
}

export function findDuplicateToasts(source, file = '<inline>') {
  const code = mask(source)
  const ranges = functionRanges(code)
  const groups = new Map()
  for (const call of toastCalls(source, code)) {
    const text = (call.text || '').replace(/\s+/g, ' ').trim()
    const box = ranges
      .filter((range) => range.start < call.index && call.index < range.end)
      .sort((a, b) => b.start - a.start)[0]
    if (!text || !box) continue // never merge calls from different functions
    const key = `${box.start}\u0000${text}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ ...call, text })
  }
  return [...groups.values()]
    .filter((calls) => calls.length > 1)
    .map((calls) => ({
      file,
      line: calls[0].line,
      message: `toast text repeated ${calls.length} times in one function: "${calls[0].text}" (lines ${calls.map((c) => c.line).join(', ')})`,
      evidence: calls.map(
        (call) => `line ${call.line}: ${snippet(source, call.index)}`,
      ),
    }))
}

export function findSilentCatches(source, file = '<inline>') {
  const code = mask(source)
  const findings = []
  for (const block of catchBlocks(code)) {
    // An intentional console-only catch must say why, in place:
    //   } catch (err) { // silent-ok: best-effort cleanup, nothing to show
    // A marked catch is excluded; an unmarked one is a finding.
    if (/silent-ok:/.test(source.slice(block.start, block.end))) continue
    if (
      !CONSOLE_RE.test(block.body) ||
      toastCalls(source, code, block.start, block.end).length
    )
      continue
    if (
      SETTER_RE.test(block.body) ||
      THROW_RE.test(block.body) ||
      NAV_RE.test(block.body)
    )
      continue
    const consoleIndex = block.start + block.body.match(CONSOLE_RE).index
    findings.push({
      file,
      line: block.line,
      message:
        'catch only logs to the console; no toast, inline error state, rethrow or redirect — ' +
        'surface it, or mark the catch with `// silent-ok: <reason>` if that is intentional',
      evidence: [
        `console (line ${lineAt(source, consoleIndex)}): ${snippet(source, consoleIndex)}`,
      ],
    })
  }
  return findings
}

export function findDeadErrorStates(source, file = '<inline>') {
  // Count reads in the raw source. `console.error` (a property access) and the
  // setter itself do not count; a mention inside a comment or string does, which
  // only hides a dead state (false negative) — never invents one. Masking strings
  // or stripping comments shifted offsets and produced false positives, so the
  // source is used as-is.
  const findings = []
  const code = source
  const declaration =
    /\b(?:const|let|var)\s*\[\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\]\s*=\s*useState\s*\(/g
  for (const match of source.matchAll(declaration)) {
    const [, value, setter] = match
    if (value.startsWith('_')) continue
    if (!new RegExp(`\\b${escapeRe(setter)}\\s*\\(`).test(code)) continue

    const declarationEnd = match.index + match[0].length
    const reads = [
      ...code.matchAll(new RegExp(`\\b${escapeRe(value)}\\b`, 'g')),
    ].filter((occurrence) => {
      const index = occurrence.index
      if (index < declarationEnd) return false
      const before = code.slice(Math.max(0, index - 30), index)
      if (/set[A-Za-z0-9_$]*\s*\(\s*$/.test(before)) return false // the setter call itself
      if (/\.\s*$/.test(code.slice(Math.max(0, index - 12), index)))
        return false // console.error, obj.error
      return true
    })

    if (reads.length) continue
    findings.push({
      file,
      line: lineAt(source, match.index),
      message: `state "${value}" is written by ${setter}() but never read in this file`,
      evidence: [snippet(source, match.index)],
    })
  }
  return findings
}

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'test') return []
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(abs)
    return /\.(?:js|jsx)$/.test(entry.name) && !entry.name.includes('.test.')
      ? [abs]
      : []
  })
}

export function scanDirectory(srcDir = path.join(ROOT, 'src')) {
  const rules = Object.fromEntries(RULES.map((rule) => [rule, []]))
  const files = sourceFiles(srcDir).sort()
  for (const abs of files) {
    const file = path.relative(ROOT, abs).split(path.sep).join('/')
    const source = readFileSync(abs, 'utf8')
    rules['double-report'].push(...findDoubleReports(source, file))
    rules['duplicate-toast'].push(...findDuplicateToasts(source, file))
    rules['silent-catch'].push(...findSilentCatches(source, file))
    rules['dead-error-state'].push(...findDeadErrorStates(source, file))
  }
  return { filesScanned: files.length, rules }
}

// ─────────────────────────────────────────────────── frontend API contract
//
// The drift check used to live only in `backend/scripts/code_health.py`, whose
// regex can only see axios calls. Six endpoints never go through axios (three
// SSE streams, the abandon beacon, the OAuth redirect and the resume preview),
// so `shared/api/endpoints.js` declares them as `{ method, path }` literals.
// Scanning that registry here closes the gap without moving the drift check
// out of the frontend scripts.
const API_CALL_RE =
  /(?:api|client|axios)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*[`'"]([^`'"]+)/g
const REGISTRY_ENTRY_RE =
  /(\w+)\s*:\s*\{\s*method:\s*['"]([A-Z]+)['"],\s*path:\s*['"]([^'"]+)['"]/g
const PY_ROUTER_RE = /^(\w+)\s*=\s*APIRouter\(([^)]*)\)/gm
const PY_ROUTE_RE = /@(\w+)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g
const PY_PREFIX_RE = /prefix\s*=\s*['"]([^'"]*)['"]/

/** Same template normalisation as `code_health.py`: literals become `{p}`. */
const routeTemplate = (route) =>
  route
    .split('?')[0]
    .replace(/\/+$/, '')
    .replace(/\$\{[^}]+\}/g, '{p}')
    .replace(/\{[^}]+\}/g, '{p}')
    .replace(/\/:[A-Za-z0-9_]+/g, '/{p}')
    .replace(/\/\d+/g, '/{p}')

function backendRouteTemplates(repoRoot) {
  const appDir = path.join(repoRoot, 'backend', 'app')
  if (!existsSync(appDir)) return null
  const templates = new Set()
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) return walk(abs)
      return entry.name.endsWith('.py') ? [abs] : []
    })
  for (const abs of walk(appDir)) {
    const source = readFileSync(abs, 'utf8')
    const prefixes = new Map()
    for (const match of source.matchAll(PY_ROUTER_RE)) {
      const prefix = match[2].match(PY_PREFIX_RE)
      prefixes.set(match[1], prefix ? prefix[1] : '')
    }
    for (const match of source.matchAll(PY_ROUTE_RE)) {
      const [, owner, method, sub] = match
      if (!prefixes.has(owner)) continue
      const prefix = prefixes.get(owner)
      const full = sub.startsWith(prefix || '/api') ? sub : `${prefix}${sub}`
      templates.add(`${method.toUpperCase()} ${routeTemplate(full)}`)
    }
  }
  return templates
}

/**
 * Count every frontend API call: axios call sites plus the registry's
 * non-axios entries. `unmatched` is the drift report — a call whose method and
 * path have no backend route template. Returns `backendRoutesFound: false`
 * when the backend tree is absent, so a standalone frontend checkout still
 * gets the registry coverage instead of a false drift claim.
 */
export function scanApiContract({
  srcDir = path.join(ROOT, 'src'),
  repoRoot = path.resolve(ROOT, '..'),
} = {}) {
  // Production call sites only: the test fixtures deliberately use fake paths
  // (`/api/things`), and they are not part of the shipping API contract.
  const axiosCalls = []
  for (const abs of sourceFiles(srcDir).sort()) {
    const file = path.relative(ROOT, abs).split(path.sep).join('/')
    const source = readFileSync(abs, 'utf8')
    for (const match of source.matchAll(API_CALL_RE)) {
      axiosCalls.push({ method: match[1].toUpperCase(), path: match[2], file })
    }
  }

  const registryCalls = []
  const registryFile = path.join(srcDir, 'shared', 'api', 'endpoints.js')
  if (existsSync(registryFile)) {
    const file = path.relative(ROOT, registryFile).split(path.sep).join('/')
    const source = readFileSync(registryFile, 'utf8')
    for (const match of source.matchAll(REGISTRY_ENTRY_RE)) {
      registryCalls.push({
        name: match[1],
        method: match[2].toUpperCase(),
        path: match[3],
        file,
      })
    }
  }

  const calls = [...axiosCalls, ...registryCalls]
  const templates = backendRouteTemplates(repoRoot)
  const unmatched = templates
    ? calls.filter((call) => {
        if (call.path.startsWith('http')) return false
        const candidate = routeTemplate(call.path)
        if (templates.has(`${call.method} ${candidate}`)) return false
        return ![...templates].some((route) => {
          const [method, template] = route.split(' ')
          return (
            method === call.method &&
            candidate.startsWith(template.replace(/\/+$/, ''))
          )
        })
      })
    : []

  return {
    axiosCalls,
    registryCalls,
    calls,
    unmatched,
    backendRoutesFound: Boolean(templates),
  }
}

function printApiContract(result) {
  const { axiosCalls, registryCalls, calls, unmatched, backendRoutesFound } =
    result
  const detail = `${calls.length} calls (${axiosCalls.length} axios + ${registryCalls.length} registry)`
  console.log(`API contract — ${detail}, ${unmatched.length} unmatched`)
  console.log(
    `  coverage: ${registryCalls.length} non-axios endpoints now statically readable`,
  )
  if (!backendRoutesFound)
    console.log('  backend routes unavailable; registry coverage only')
  if (unmatched.length) {
    console.table(
      unmatched.map((call) => ({
        method: call.method,
        path: call.path,
        file: call.file,
      })),
    )
  }
}

function printReport({ filesScanned, rules }, apiContract) {
  const rows = RULES.flatMap((rule) =>
    rules[rule].map((finding) => ({
      rule,
      location: `${finding.file}:${finding.line}`,
      finding: finding.message,
    })),
  )
  console.log(`UI feedback audit — ${filesScanned} files scanned`)
  if (rows.length) console.table(rows)
  else console.log('No findings.')
  console.log('Totals per rule:')
  for (const rule of RULES)
    console.log(`  ${rule.padEnd(18)} ${rules[rule].length}`)
  console.log('')
  printApiContract(apiContract)
  console.log('\nexit code 0')
}

function main() {
  const result = scanDirectory()
  const apiContract = scanApiContract()
  if (process.argv.includes('--json')) {
    console.log(
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          rules: result.rules,
          apiContract: {
            checked: apiContract.calls.length,
            axiosCalls: apiContract.axiosCalls.length,
            registryCalls: apiContract.registryCalls.length,
            unmatched: apiContract.unmatched,
            backendRoutesFound: apiContract.backendRoutesFound,
          },
        },
        null,
        2,
      ),
    )
  } else {
    printReport(result, apiContract)
  }
}

if (process.argv[1] && process.argv[1].endsWith('audit-ui-feedback.mjs')) main()
