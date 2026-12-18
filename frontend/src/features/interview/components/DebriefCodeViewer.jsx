import Editor from '@monaco-editor/react'
import { MONACO_LANG } from '../utils/interviewConfig'
import { BASE_MONACO_OPTIONS, defineTheme } from '../utils/monacoSetup'

const VIEWER_OPTIONS = {
  ...BASE_MONACO_OPTIONS,
  readOnly: true,
  domReadOnly: true,
  renderLineHighlight: 'none',
}

export default function DebriefCodeViewer({
  language = 'python',
  code = '',
  className = 'h-[440px] w-full overflow-hidden rounded-card border border-hairline bg-canvas',
}) {
  return (
    <div className={className}>
      <Editor
        height="100%"
        theme="live-dark"
        language={MONACO_LANG[language] || 'python'}
        value={code}
        beforeMount={defineTheme}
        options={VIEWER_OPTIONS}
        loading={
          <div className="flex h-full items-center justify-center font-mono text-caption text-ink-muted">
            Loading code viewer…
          </div>
        }
      />
    </div>
  )
}
