import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const tailwindConfig = require('../../tailwind.config.js')

const INDEX_CSS_PATH = path.resolve('src/app/index.css')
const WCAG_AA_NORMAL = 4.5
const WCAG_AA_LARGE = 3.0
const WCAG_AA_NON_TEXT = 3.0

const TAILWIND_COLORS = tailwindConfig.theme.extend.colors

function parseHex(hex) {
  const clean = hex.trim().replace(/^#/, '')
  const normalized = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) {
    throw new Error(`Invalid hex color: ${hex}`)
  }
  return [
    parseInt(normalized.slice(0, 2), 16),
    parseInt(normalized.slice(2, 4), 16),
    parseInt(normalized.slice(4, 6), 16),
  ]
}

function channelToLinear(c) {
  const s = c / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function relativeLuminance([r, g, b]) {
  return (
    0.2126 * channelToLinear(r)
    + 0.7152 * channelToLinear(g)
    + 0.0722 * channelToLinear(b)
  )
}

export function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(typeof fgHex === 'string' ? parseHex(fgHex) : fgHex)
  const l2 = relativeLuminance(typeof bgHex === 'string' ? parseHex(bgHex) : bgHex)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function compositeOver(fgRgb, alpha, bgRgb) {
  return [
    fgRgb[0] * alpha + bgRgb[0] * (1 - alpha),
    fgRgb[1] * alpha + bgRgb[1] * (1 - alpha),
    fgRgb[2] * alpha + bgRgb[2] * (1 - alpha),
  ]
}

export function parseCssTokens(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const blockRegex = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g')
  const tokens = {}
  for (const match of css.matchAll(blockRegex)) {
    const body = match[1]
    for (const decl of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      tokens[decl[1].trim()] = decl[2].trim()
    }
  }
  return tokens
}

const SURFACES = [
  '--color-canvas',
  '--color-surface-sunken',
  '--color-surface-raised',
  '--color-surface-overlay',
]

const TEXT_INKS = [
  '--color-ink',
  '--color-ink-muted',
  '--color-ink-subtle',
]

const STATUS_WASHES = [
  { token: '--color-success-ink', swatch: 'success', washHex: TAILWIND_COLORS.success },
  { token: '--color-warning-ink', swatch: 'warning', washHex: TAILWIND_COLORS.warning },
  { token: '--color-error-ink', swatch: 'error', washHex: TAILWIND_COLORS.error },
]

describe('CSS contrast tokens meet WCAG 2.2 AA', () => {
  const css = fs.readFileSync(INDEX_CSS_PATH, 'utf8')
  const lightTokens = parseCssTokens(css, ':root')
  const darkTokens = parseCssTokens(css, '.dark')

  for (const [themeName, tokens, isDark] of [
    ['light (:root)', lightTokens, false],
    ['dark (.dark)', darkTokens, true],
  ]) {
    it(`meets >= ${WCAG_AA_NORMAL}:1 for all neutral ink tokens on all surfaces in ${themeName}`, () => {
      for (const ink of TEXT_INKS) {
        expect(tokens[ink], `${themeName} missing ${ink}`).toBeDefined()
        for (const surface of SURFACES) {
          expect(tokens[surface], `${themeName} missing ${surface}`).toBeDefined()
          const ratio = contrastRatio(tokens[ink], tokens[surface])
          expect(
            ratio,
            `${themeName} ${ink} (${tokens[ink]}) on ${surface} (${tokens[surface]}) = ${ratio.toFixed(2)}:1`
          ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL)
        }
      }
    })

    it(`meets >= ${WCAG_AA_NORMAL}:1 (and >= ${WCAG_AA_LARGE}:1 large) for --color-primary on all surfaces in ${themeName}`, () => {
      expect(tokens['--color-primary'], `${themeName} missing --color-primary`).toBeDefined()
      for (const surface of SURFACES) {
        const ratio = contrastRatio(tokens['--color-primary'], tokens[surface])
        expect(
          ratio,
          `${themeName} --color-primary (${tokens['--color-primary']}) on ${surface} (${tokens[surface]}) = ${ratio.toFixed(2)}:1`
        ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL)
        expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_LARGE)
      }
    })

    it(`meets >= ${WCAG_AA_NORMAL}:1 for --color-ink-muted and active primary text on 10% primary-500 wash in ${themeName}`, () => {
      const primaryWashRgb = parseHex(TAILWIND_COLORS.primary[500])
      const activePrimaryHex = isDark ? TAILWIND_COLORS.primary[300] : TAILWIND_COLORS.primary[700]

      for (const surface of SURFACES) {
        const tintedBg = compositeOver(primaryWashRgb, 0.1, parseHex(tokens[surface]))

        const mutedRatio = contrastRatio(tokens['--color-ink-muted'], tintedBg)
        expect(
          mutedRatio,
          `${themeName} --color-ink-muted (${tokens['--color-ink-muted']}) on bg-primary-500/10 over ${surface} = ${mutedRatio.toFixed(2)}:1`
        ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL)

        const activeRatio = contrastRatio(activePrimaryHex, tintedBg)
        expect(
          activeRatio,
          `${themeName} active primary (${activePrimaryHex}) on bg-primary-500/10 over ${surface} = ${activeRatio.toFixed(2)}:1`
        ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL)
      }
    })

    it(`meets >= ${WCAG_AA_NORMAL}:1 for status ink tokens on surfaces and 10% washes, and >= ${WCAG_AA_NON_TEXT}:1 on 20% hover washes in ${themeName}`, () => {
      for (const { token, swatch, washHex } of STATUS_WASHES) {
        expect(tokens[token], `${themeName} missing ${token}`).toBeDefined()
        expect(washHex, `tailwind.config.js missing ${swatch} swatch`).toBeDefined()
        const washRgb = parseHex(washHex)
        for (const surface of SURFACES) {
          const surfaceRgb = parseHex(tokens[surface])
          const directRatio = contrastRatio(tokens[token], surfaceRgb)
          expect(
            directRatio,
            `${themeName} ${token} (${tokens[token]}) on ${surface} (${tokens[surface]}) = ${directRatio.toFixed(2)}:1`
          ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL)

          const tintedBg = compositeOver(washRgb, 0.1, surfaceRgb)
          const washRatio = contrastRatio(tokens[token], tintedBg)
          expect(
            washRatio,
            `${themeName} ${token} (${tokens[token]}) on 10% ${swatch} (${washHex}) over ${surface} (${tokens[surface]}) = ${washRatio.toFixed(2)}:1`
          ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL)

          const hoverTintedBg = compositeOver(washRgb, 0.2, surfaceRgb)
          const hoverRatio = contrastRatio(tokens[token], hoverTintedBg)
          expect(
            hoverRatio,
            `${themeName} ${token} (${tokens[token]}) on 20% ${swatch} (${washHex}) hover wash over ${surface} = ${hoverRatio.toFixed(2)}:1`
          ).toBeGreaterThanOrEqual(WCAG_AA_NON_TEXT)
        }
      }
    })
  }

  it('defines accessible dark hover for .app-btn-primary and high-contrast .app-btn-danger', () => {
    const primaryMatch = css.match(/\.app-btn-primary\s*\{([^}]*)\}/)
    expect(primaryMatch, '.app-btn-primary rule should exist').toBeTruthy()
    expect(primaryMatch[1]).toContain('dark:hover:bg-primary-600')
    expect(primaryMatch[1]).not.toContain('dark:hover:bg-primary-400')

    const dangerMatch = css.match(/\.app-btn-danger\s*\{([^}]*)\}/)
    expect(dangerMatch, '.app-btn-danger rule should exist').toBeTruthy()
    const baseHex = dangerMatch[1].match(/bg-\[(#[0-9a-fA-F]{6})\]/)?.[1]
    const hoverHex = dangerMatch[1].match(/hover:bg-\[(#[0-9a-fA-F]{6})\]/)?.[1]
    expect(baseHex).toBe('#be123c')
    expect(hoverHex).toBe('#9f1239')
    expect(contrastRatio('#ffffff', baseHex)).toBeGreaterThanOrEqual(WCAG_AA_NORMAL)
    expect(contrastRatio('#ffffff', hoverHex)).toBeGreaterThanOrEqual(WCAG_AA_NORMAL)
  })
})
