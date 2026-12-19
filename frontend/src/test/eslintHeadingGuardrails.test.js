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
  it('rejects .app-section-title on h1 and h3 through h6 in string and template literals', async () => {
    const h1Msgs = await lintSnippet(
      'export function BadH1() { return <h1 className="app-section-title mb-4">Title</h1> }\n'
    )
    expect(h1Msgs).toHaveLength(1)
    expect(h1Msgs[0].message).toMatch(/app-section-title/i)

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

  it('rejects .app-page-title on raw h2 through h6 in string and template literals', async () => {
    const literalMsgs = await lintSnippet(
      'export function BadPageH2() { return <h2 className="app-page-title mb-2">Sign In</h2> }\n'
    )
    expect(literalMsgs).toHaveLength(1)
    expect(literalMsgs[0].message).toMatch(/app-page-title/i)

    const templateMsgs = await lintSnippet(
      'export function BadPageH3({ extra }) { return <h3 className={`app-page-title ${extra}`}>Oops</h3> }\n'
    )
    expect(templateMsgs).toHaveLength(1)
    expect(templateMsgs[0].message).toMatch(/app-page-title/i)
  })

  it('rejects <Heading variant="section"> when level is 3 or higher', async () => {
    const badHeadingMsgs = await lintSnippet(
      'import Heading from "../../shared/components/Heading"\nexport function BadHeading() { return <Heading level={3} variant="section">Nested</Heading> }\n'
    )
    expect(badHeadingMsgs).toHaveLength(1)
    expect(badHeadingMsgs[0].message).toMatch(/variant="section"/i)
  })

  it('allows valid h1/h2 classes, Heading variants, and documented modal h3 exceptions', async () => {
    const validH1 = await lintSnippet(
      'export function GoodH1() { return <h1 className="app-page-title mb-4">Page</h1> }\n'
    )
    expect(validH1).toHaveLength(0)

    const validH2 = await lintSnippet(
      'export function GoodH2() { return <h2 className="app-section-title mb-4">Section</h2> }\n'
    )
    expect(validH2).toHaveLength(0)

    const validHeading = await lintSnippet(
      'import Heading from "../../shared/components/Heading"\nexport function GoodHeading() { return <><Heading level={2} variant="page">Sub</Heading><Heading level={2} variant="section">Sec</Heading></> }\n'
    )
    expect(validHeading).toHaveLength(0)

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
