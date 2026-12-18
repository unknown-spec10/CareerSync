import path from 'node:path'
import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

const FRONTEND_ROOT = path.resolve('.')

async function lintSnippet(code) {
  const eslint = new ESLint({
    cwd: FRONTEND_ROOT,
    overrideConfigFile: path.join(FRONTEND_ROOT, 'eslint.config.mjs'),
  })
  const [result] = await eslint.lintText(code, {
    filePath: path.join(FRONTEND_ROOT, 'src/features/sample/Fixture.jsx'),
  })
  return result.messages.filter((m) => m.ruleId === 'no-restricted-syntax')
}

describe('ESLint contrast guardrails (no-restricted-syntax)', () => {
  it('rejects raw status foreground swatches in literals and template literals', async () => {
    const rawSuccess = ['text', 'success'].join('-')
    const rawWarning = ['text', 'warning'].join('-')
    const rawError = ['text', 'error'].join('-')

    const literalMsgs = await lintSnippet(
      `export function A() { return <span className="p-1 ${rawSuccess} hover:${rawSuccess} ${rawWarning} ${rawError}" /> }\n`
    )
    expect(literalMsgs.length).toBeGreaterThanOrEqual(1)
    expect(literalMsgs[0].message).toMatch(/Raw status foreground swatch banned/i)

    const templateMsgs = await lintSnippet(
      `export function B({ ok }) { return <span className={\`p-1 \${ok ? '${rawSuccess}' : '${rawError}'}\`} /> }\n`
    )
    expect(templateMsgs.length).toBeGreaterThanOrEqual(2)
  })

  it('rejects unguarded light-mode primary-400 text while allowing dark-prefixed primary-400', async () => {
    const lightPrimary = ['text', 'primary', '400'].join('-')

    const unguarded = await lintSnippet(
      `export function Bad() { return <div className="font-display ${lightPrimary}">94%</div> }\n`
    )
    expect(unguarded).toHaveLength(1)
    expect(unguarded[0].message).toMatch(/Unguarded light-mode/i)

    const hoverUnguarded = await lintSnippet(
      `export function BadHover() { return <a className="hover:${lightPrimary}" href="#x">Link</a> }\n`
    )
    expect(hoverUnguarded).toHaveLength(1)

    const guarded = await lintSnippet(
      `export function Good() { return <a className="text-primary-600 dark:${lightPrimary} dark:hover:${lightPrimary}" href="#x">Link</a> }\n`
    )
    expect(guarded).toHaveLength(0)
  })

  it('rejects unprefixed 80% opacity dimming while allowing disabled-prefixed opacity', async () => {
    const dimClass = ['opacity', '80'].join('-')

    const dimmed = await lintSnippet(
      `export function BadDim() { return <span className="text-xs ${dimClass} font-normal">(Advanced)</span> }\n`
    )
    expect(dimmed).toHaveLength(1)
    expect(dimmed[0].message).toMatch(/degrades semantic ink contrast/i)

    const disabledOnly = await lintSnippet(
      `export function GoodDisabled() { return <button type="button" className="disabled:${dimClass}">Go</button> }\n`
    )
    expect(disabledOnly).toHaveLength(0)
  })

  it('allows semantic ink tokens and status background/border washes', async () => {
    const valid = await lintSnippet(
      `export function Valid() {
        return (
          <div className="bg-success/10 hover:bg-success/20 border border-success/20 text-success-ink hover:text-success-ink">
            <span className="text-primary">94%</span>
            <span className="text-ink-muted">suggested</span>
            <span className="bg-warning/10 text-warning-ink">Notice</span>
            <span className="bg-error/10 text-error-ink">Rejected</span>
          </div>
        )
      }\n`
    )
    expect(valid).toHaveLength(0)
  })
it('rejects deprecated Tailwind flex shrink/grow utilities', async () => {
  const shrink = ['flex', 'shrink-0'].join('-')
  const grow = ['flex', 'grow'].join('-')
  const bad = await lintSnippet(
    `export function Bad({ x }) { return <div className="${shrink} ${grow}" /> }\n`
  )
  expect(bad.filter((m) => /flex-shrink|flex-grow/i.test(m.message))).toHaveLength(2)

  const badTemplate = await lintSnippet(
    `export function BadT({ x }) { return <div className={\`${shrink} \${x} ${grow}-0\`} /> }\n`
  )
  expect(badTemplate.filter((m) => /flex-shrink|flex-grow/i.test(m.message))).toHaveLength(2)

  const good = await lintSnippet(
    'export function Good() { return <div className="shrink-0 grow" /> }\n'
  )
  expect(good.filter((m) => /flex-shrink|flex-grow/i.test(m.message))).toHaveLength(0)
})

})
