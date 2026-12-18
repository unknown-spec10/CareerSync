export const LANGS = [
  { value: 'python', label: 'Python 3' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'cpp', label: 'C++' },
]

export const MODE_LABEL = {
  coding: 'Coding interview',
  discussion: 'System design & discussion',
  behavioral: 'Behavioral (STAR)',
}

export const VALID_MODES = new Set(Object.keys(MODE_LABEL))
export const VALID_LANGS = new Set(LANGS.map((l) => l.value))

export const LANG_LABEL = {
  ...Object.fromEntries(LANGS.map((l) => [l.value, l.label])),
  notes: 'Design notes',
}

export const FENCE_LANG = Object.fromEntries(LANGS.map((l) => [l.value, l.value]))
export const MONACO_LANG = Object.fromEntries(LANGS.map((l) => [l.value, l.value]))

export const LIVE_BASE = '/api/live-interview'
