import { memo, useCallback, useEffect, useRef } from 'react'
import Editor, { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
import editorWorker from 'monaco-editor/editor/editor.worker?worker'

// Self-hosted Monaco: hand the loader the bundled instance so it never
// injects the default jsDelivr <script>. The editor worker is bundled by
// Vite (?worker) instead of being fetched at runtime. This module is only
// imported by the lazy workspace page, so the cost stays off first paint.
loader.config({ monaco })
if (typeof self !== 'undefined' && !self.MonacoEnvironment) {
  self.MonacoEnvironment = {
    getWorker() {
      return new editorWorker()
    },
  }
}

const MONACO_LANG = { python: 'python', javascript: 'javascript', cpp: 'cpp' }

const EDITOR_OPTIONS = {
  fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: 13,
  lineHeight: 20,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  automaticLayout: true,
  padding: { top: 14, bottom: 14 },
  renderLineHighlight: 'line',
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
  scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
}

const LOADING_NODE = (
  <div className="flex items-center justify-center h-full text-ink-muted font-mono text-caption">
    loading editor…
  </div>
)

export function defineTheme(monacoInstance) {
  monacoInstance.editor.defineTheme('live-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: '', foreground: 'E5E7EB' },
      { token: 'comment', foreground: '9CA3AF', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'C0C1FF' },
      { token: 'string', foreground: '4EDEA3' },
      { token: 'number', foreground: 'FFB95F' },
      { token: 'type', foreground: 'ADC6FF' },
      { token: 'delimiter', foreground: '9CA3AF' },
    ],
    colors: {
      'editor.background': '#0A0C10',
      'editor.foreground': '#E5E7EB',
      'editorLineNumber.foreground': '#6B7280',
      'editorLineNumber.activeForeground': '#9CA3AF',
      'editor.lineHighlightBackground': '#151821',
      'editor.selectionBackground': '#2563EB55',
      'editorCursor.foreground': '#ADC6FF',
      'editorIndentGuide.background1': '#2A2F3D',
      'editorGutter.background': '#0A0C10',
    },
  })
}

const EditorPane = memo(function EditorPane({ language, code, onChange }) {
  const mountRef = useRef(null)

  useEffect(() => {
    mountRef.current?.focus()
  }, [])

  const handleChange = useCallback((v) => onChange(v ?? ''), [onChange])
  const handleMount = useCallback((editor) => {
    mountRef.current = editor
    editor.focus()
  }, [])

  return (
    <div className="flex-1 min-h-0 bg-canvas">
      <Editor
        height="100%"
        theme="live-dark"
        language={MONACO_LANG[language] || 'python'}
        value={code}
        onChange={handleChange}
        beforeMount={defineTheme}
        onMount={handleMount}
        options={EDITOR_OPTIONS}
        loading={LOADING_NODE}
      />
    </div>
  )
})

export default EditorPane
