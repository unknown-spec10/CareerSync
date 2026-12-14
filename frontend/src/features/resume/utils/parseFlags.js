/**
 * Translates internal backend parser diagnostic flags into plain-language
 * guidance for students. Unrecognized tokens are omitted so raw snake_case
 * internals never leak into the UI.
 *
 * Sources covered:
 * - backend/app/resume/ingest.py
 * - backend/app/resume/validators_numeric.py
 * - backend/app/resume/rule_parser.py
 */

const EXACT_FLAG_MESSAGES = {
  // ingest.py
  encrypted:
    'Your PDF is password-protected, so its contents could not be read. Upload an unlocked copy to analyze your resume.',
  no_pages:
    'Your PDF appears to have no readable pages. Please upload a valid resume file.',
  thin_text_fallback:
    'Limited selectable text was detected in your PDF, so a fallback reader was used. Double-check the extracted details below.',
  all_pages_scanned:
    'Your resume appears to be a scanned image rather than selectable text. Uploading a text-based PDF or DOCX will improve accuracy.',
  docx_too_large:
    'Your DOCX file is too large to process safely. Try removing embedded images or saving a smaller copy.',
  file_not_found:
    'Your uploaded resume file could not be found for parsing. Please upload it again.',
  image_needs_ocr:
    'Your resume was uploaded as an image, so text recognition was required. Double-check the extracted details for accuracy.',

  // validators_numeric.py
  missing:
    'Some numeric details (such as GPA or dates) were not found in your resume.',
  parse_error:
    'Some numeric values (such as GPA or scores) could not be read cleanly. Review your education details for accuracy.',
  unusual_scale:
    'Your GPA or grade uses an unusual scale. Please double-check that your academic score was captured accurately.',
  date_inconsistent:
    'Some start and end dates appear out of order. Review your education and experience timelines.',
  date_parse_error:
    'Some dates on your resume could not be read clearly. Using a standard Month Year format helps ATS parsers.',

  // rule_parser.py
  text_resume_too_large:
    'Your text resume exceeds the maximum supported length. Shorten it to a concise 1–2 page resume and upload again.',
  no_resume_file:
    'No resume file was found to analyze. Upload a PDF, DOCX, or TXT resume from your profile.',
  empty_extracted_text:
    'Very little readable text could be extracted from your resume. Upload a text-based PDF or DOCX file.',
  ocr_failed:
    'Text recognition could not read your scanned resume. Upload a text-based PDF or DOCX for better results.',
}

const PREFIX_FLAG_MESSAGES = [
  [
    'open_error:',
    'Your PDF file could not be opened. Try re-saving or exporting it as a standard PDF and uploading again.',
  ],
  [
    'docx_error:',
    'Your DOCX file could not be read cleanly. Try re-saving it as a standard DOCX or PDF and uploading again.',
  ],
  [
    'read_error:',
    'We had trouble reading your resume file. Try exporting it as a standard PDF, DOCX, or TXT file.',
  ],
  [
    'text_resume_too_large:',
    'Your text resume exceeds the maximum supported length. Shorten it to a concise 1–2 page resume and upload again.',
  ],
  [
    'ocr_engine:',
    'Optical character recognition (OCR) was used to read text from your resume. Review the extracted sections for any typos.',
  ],
  [
    'low_confidence:',
    'Some sections of your resume were harder to read than usual. Review the extracted details and consider simplifying the layout.',
  ],
  [
    'very_low_confidence:',
    'We had low confidence reading this resume layout. Using a clean, single-column PDF or DOCX will improve ATS parsing.',
  ],
]

export function translateParseFlag(flag) {
  if (typeof flag !== 'string') return null
  const normalized = flag.trim()
  if (!normalized) return null

  const exact = EXACT_FLAG_MESSAGES[normalized]
  if (exact) return exact

  for (const [prefix, message] of PREFIX_FLAG_MESSAGES) {
    if (normalized.startsWith(prefix)) {
      return message
    }
  }

  return null
}

export function translateParseFlags(flags) {
  if (!Array.isArray(flags)) return []
  const seen = new Set()
  const messages = []

  for (const flag of flags) {
    const message = translateParseFlag(flag)
    if (message && !seen.has(message)) {
      seen.add(message)
      messages.push(message)
    }
  }

  return messages
}
