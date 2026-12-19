import path from 'node:path'
import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

const FRONTEND_ROOT = path.resolve('.')

const eslint = new ESLint({
  cwd: FRONTEND_ROOT,
  overrideConfigFile: path.join(FRONTEND_ROOT, 'eslint.config.mjs'),
})

async function lintSnippet(code) {
  const [result] = await eslint.lintText(code, {
    filePath: path.join(FRONTEND_ROOT, 'src/features/sample/SafetyFixture.jsx'),
  })
  return result.messages
}

describe('ESLint safety and directive guardrails', () => {
  it('reports unused eslint-disable directives as errors', async () => {
    const unusedMsgs = await lintSnippet(
      `export function parse(re, input) {
        let match
        // eslint-disable-next-line no-cond-assign
        while ((match = re.exec(input)) !== null) {
          return match[0]
        }
        return null
      }\n`
    )
    expect(unusedMsgs).toHaveLength(1)
    expect(unusedMsgs[0].severity).toBe(2)
    expect(unusedMsgs[0].message).toMatch(/Unused eslint-disable directive/i)

    const usedMsgs = await lintSnippet(
      `export function ModalSection() {
        return (
          <div>
            {/* eslint-disable-next-line no-restricted-syntax -- modal content h3 under Modal.jsx h2 */}
            <h3 className="app-section-title mb-3">Details</h3>
          </div>
        )
      }\n`
    )
    expect(usedMsgs).toHaveLength(0)
  })

  it('rejects bare empty catch blocks while allowing commented catch blocks (no-empty)', async () => {
    const bareCatchMsgs = await lintSnippet(
      `export function swallow(fn) {
        try {
          fn()
        } catch {}
      }\n`
    )
    expect(bareCatchMsgs.filter((m) => m.ruleId === 'no-empty')).toHaveLength(1)

    const bareParamCatchMsgs = await lintSnippet(
      `export function swallowErr(fn) {
        try {
          fn()
        } catch (err) {}
      }\n`
    )
    expect(bareParamCatchMsgs.filter((m) => m.ruleId === 'no-empty')).toHaveLength(1)

    const commentedCatchMsgs = await lintSnippet(
      `export function ignoredCleanup(fn) {
        try {
          fn()
        } catch {
          // intentional: best-effort cleanup
        }
      }\n`
    )
    expect(commentedCatchMsgs.filter((m) => m.ruleId === 'no-empty')).toHaveLength(0)
  })

  it('rejects target="_blank" without rel="noreferrer" and allows safe external links (react/jsx-no-target-blank)', async () => {
    const unsafeMsgs = await lintSnippet(
      'export function BadLink() { return <a href="https://example.com" target="_blank">External</a> }\n'
    )
    expect(unsafeMsgs.filter((m) => m.ruleId === 'react/jsx-no-target-blank')).toHaveLength(1)

    const safeMsgs = await lintSnippet(
      'export function GoodLink() { return <a href="https://example.com" target="_blank" rel="noopener noreferrer">External</a> }\n'
    )
    expect(safeMsgs.filter((m) => m.ruleId === 'react/jsx-no-target-blank')).toHaveLength(0)
  })

  it('rejects constant conditions while allowing dynamic conditions (no-constant-condition)', async () => {
    const constantIfMsgs = await lintSnippet(
      `export function alwaysRun(fn) {
        if (true) {
          fn()
        }
      }\n`
    )
    expect(constantIfMsgs.filter((m) => m.ruleId === 'no-constant-condition')).toHaveLength(1)

    const dynamicIfMsgs = await lintSnippet(
      `export function maybeRun(ok, fn) {
        if (ok) {
          fn()
        }
      }\n`
    )
    expect(dynamicIfMsgs.filter((m) => m.ruleId === 'no-constant-condition')).toHaveLength(0)
  })

  it('rejects useless escapes in strings and regex literals while allowing necessary escapes (no-useless-escape)', async () => {
    const badStringMsgs = await lintSnippet(
      'export const badStr = "\\a"\n'
    )
    expect(badStringMsgs.filter((m) => m.ruleId === 'no-useless-escape')).toHaveLength(1)

    const badRegexMsgs = await lintSnippet(
      'export const badRe = /[\\.]/\n'
    )
    expect(badRegexMsgs.filter((m) => m.ruleId === 'no-useless-escape')).toHaveLength(1)

    const goodMsgs = await lintSnippet(
      'export const goodStr = "\\n"\nexport const goodRe = /\\./\n'
    )
    expect(goodMsgs.filter((m) => m.ruleId === 'no-useless-escape')).toHaveLength(0)
  })
})
