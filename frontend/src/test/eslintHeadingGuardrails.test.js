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
    filePath: path.join(FRONTEND_ROOT, 'src/features/sample/HeadingFixture.jsx'),
  })
  return result.messages.filter((m) => m.ruleId === 'no-restricted-syntax')
}

describe('ESLint heading hierarchy guardrails (no-restricted-syntax)', () => {
  it('rejects .app-section-title on h3 through h6 in string and template literals', async () => {
    const literalMsgs = await lintSnippet(
      'export function Bad() { return <h3 className="app-section-title mb-4">Section</h3> }\n'
    )
    expect(literalMsgs).toHaveLength(1)
    expect(literalMsgs[0].message).toMatch(/app-section-title/i)

    const templateMsgs = await lintSnippet(
      'export function BadTemplate({ extra }) { return <h4 className={`app-section-title ${extra}`}>Sub</h4> }\n'
    )
    expect(templateMsgs).toHaveLength(1)
    expect(templateMsgs[0].message).toMatch(/app-section-title/i)
  })

  it('allows .app-section-title on h2 and documented modal h3 exceptions', async () => {
    const validH2 = await lintSnippet(
      'export function GoodH2() { return <h2 className="app-section-title mb-4">Section</h2> }\n'
    )
    expect(validH2).toHaveLength(0)

    const documentedModalException = await lintSnippet(
      `export function ModalSection() {
        return (
          <div>
            {/* eslint-disable-next-line no-restricted-syntax -- modal content h3 under Modal.jsx h2 */}
            <h3 className="app-section-title mb-3">About This Role</h3>
          </div>
        )
      }\n`
    )
    expect(documentedModalException).toHaveLength(0)
  })
})
