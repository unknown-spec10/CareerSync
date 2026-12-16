import Editor, { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
import editorWorker from 'monaco-editor/editor/editor.worker?worker'
import { defineTheme } from './EditorPane'

// Reuses the self-hosted Vite ?worker Monaco setup from EditorPane.jsx.
// Imported only via React.lazy when the student opens the Submitted code tab,
// keeping Monaco off debrief initial paint and out of discussion mode.
loader.config({ monaco })
if (typeof self !== 'undefined' && !self.MonacoEnvironment) {
  self.MonacoEnvironment = {
    getWorker() {
      return new editorWorker()
    },
  }
}

const MONACO_LANG = { python: 'python', javascript: 'javascript', cpp: 'cpp' }

export default function DebriefCodeViewer({ language = 'python', code = '' }) {
  return (
    <div className="h-[440px] w-full overflow-hidden rounded-card border border-hairline bg-canvas">
      <Editor
        height="100%"
        theme="live-dark"
        language={MONACO_LANG[language] || 'python'}
        value={code}
        beforeMount={defineTheme}
        options={{
          readOnly: true,
          domReadOnly: true,
          fontFamily:
            "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
          fontSize: 13,
          lineHeight: 20,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          automaticLayout: true,
          padding: { top: 14, bottom: 14 },
          renderLineHighlight: 'none',
          overviewRulerLanes: 0,
          hideCursorInOverviewRuler: true,
          scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
        }}
        loading={
          <div className="flex h-full items-center justify-center font-mono text-caption text-ink-muted">
            Loading code viewer…
          </div>
        }
      />
    </div>
  )
}
