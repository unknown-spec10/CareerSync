import { describe, it, expect } from 'vitest'
import { translateParseFlag, translateParseFlags } from './parseFlags'

describe('parseFlags translation helper', () => {
  it('translates all known exact flags to plain-language guidance without snake_case tokens', () => {
    const knownExactFlags = [
      'encrypted',
      'no_pages',
      'thin_text_fallback',
      'all_pages_scanned',
      'docx_too_large',
      'file_not_found',
      'image_needs_ocr',
      'missing',
      'parse_error',
      'unusual_scale',
      'date_inconsistent',
      'date_parse_error',
      'text_resume_too_large',
      'no_resume_file',
      'empty_extracted_text',
      'ocr_failed',
    ]

    for (const flag of knownExactFlags) {
      const translated = translateParseFlag(flag)
      expect(translated, `expected translation for ${flag}`).toBeTruthy()
      expect(translated).not.toContain(flag)
      expect(translated).not.toMatch(/[a-z]+_[a-z]+/)
    }
  })

  it('translates parameterized prefix flags without leaking internal details', () => {
    const parameterized = [
      'open_error:PDFSyntaxError at byte 42',
      'docx_error:BadZipFile',
      'read_error:UnicodeDecodeError',
      'text_resume_too_large:250000>100000',
      'ocr_engine:rapidocr',
      'low_confidence:0.542',
      'very_low_confidence:0.210',
    ]

    for (const flag of parameterized) {
      const translated = translateParseFlag(flag)
      expect(translated, `expected translation for ${flag}`).toBeTruthy()
      expect(translated).not.toContain(flag)
      expect(translated).not.toMatch(/[a-z]+_[a-z]+/)
    }
  })

  it('omits unrecognized internal tokens and non-string values', () => {
    expect(translateParseFlag('some_unknown_internal_flag')).toBeNull()
    expect(translateParseFlag('secret_prefix:123')).toBeNull()
    expect(translateParseFlag('')).toBeNull()
    expect(translateParseFlag(null)).toBeNull()
    expect(translateParseFlag(undefined)).toBeNull()
    expect(translateParseFlag(42)).toBeNull()
  })

  it('deduplicates repeated translations and strips unrecognized flags from lists', () => {
    const messages = translateParseFlags([
      'thin_text_fallback',
      'unknown_snake_token',
      'thin_text_fallback',
      'ocr_engine:rapidocr',
      'ocr_engine:tesseract',
    ])

    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatch(/fallback reader/i)
    expect(messages[1]).toMatch(/optical character recognition/i)
  })
})
