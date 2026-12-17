import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Editor from '@monaco-editor/react'
import { MONACO_LANG } from '../utils/interviewConfig'
import { BASE_MONACO_OPTIONS, defineTheme, monaco } from '../utils/monacoSetup'

const EDITOR_ARIA_LABEL =
  'Code editor. Press Escape to exit editor, or toggle Tab moves focus with Ctrl+M.'

const OPEN_WIDGET_SELECTOR = [
  '.suggest-widget.visible',
  '.find-widget.visible',
  '.parameter-hints-widget.visible',
  '.monaco-hover:not(.hidden)',
].join(', ')

function hasOpenEditorWidget(editor) {
  const domNode = editor.getDomNode?.()
  if (!domNode) return false
  return Boolean(domNode.querySelector(OPEN_WIDGET_SELECTOR))
}

const EDITOR_OPTIONS = {
  ...BASE_MONACO_OPTIONS,
  ariaLabel: EDITOR_ARIA_LABEL,
  renderLineHighlight: 'line',
}

const LOADING_NODE = (
  <div className="flex items-center justify-center h-full text-ink-muted font-mono text-caption">
    loading editor…
  </div>
)

const EditorPane = memo(function EditorPane({
  language,
  code,
  onChange,
  onStatusChange,
  readOnly = false,
}) {
  const editorRef = useRef(null)
  const tabToggleRef = useRef(null)
  const disposablesRef = useRef([])
  const tabFocusModeRef = useRef(false)
  const onStatusChangeRef = useRef(onStatusChange)
  const [tabFocusMode, setTabFocusMode] = useState(false)
  const [statusMessage, setStatusMessage] = useState('')

  const editorOptions = useMemo(
    () => ({
      ...EDITOR_OPTIONS,
      readOnly,
    }),
    [readOnly]
  )

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange
  }, [onStatusChange])

  useEffect(() => {
    editorRef.current?.updateOptions?.({ readOnly })
  }, [readOnly])

  useEffect(() => {
    return () => {
      disposablesRef.current.forEach((d) => d?.dispose?.())
      disposablesRef.current = []
      editorRef.current = null
    }
  }, [])

  const announceTabMode = useCallback((enabled) => {
    const message = enabled
      ? 'Tab moves focus enabled. Press Tab to move focus out of the editor.'
      : 'Tab moves focus disabled. Press Tab to indent code.'
    setStatusMessage(message)
    onStatusChangeRef.current?.(message)
  }, [])

  const handleToggleTabFocusMode = () => {
    const next = !tabFocusModeRef.current
    const editor = editorRef.current
    if (typeof editor?.trigger === 'function') {
      // Monaco computes tabFocusMode as (option || TabFocus.getTabFocusMode()),
      // so toggling through Monaco's built-in command keeps the button and
      // Ctrl+M / Ctrl+Shift+M in sync in both directions.
      editor.updateOptions?.({ tabFocusMode: false })
      editor.trigger('EditorPane', 'editor.action.toggleTabFocusMode', null)
      return
    }
    tabFocusModeRef.current = next
    setTabFocusMode(next)
    editor?.updateOptions?.({ tabFocusMode: next })
    announceTabMode(next)
  }

  const handleEditorMount = (editor, monacoInstance) => {
    const monacoApi = monacoInstance || monaco
    disposablesRef.current.forEach((d) => d?.dispose?.())
    disposablesRef.current = []
    editorRef.current = editor

    const tabFocusOptionId = monacoApi.editor?.EditorOption?.tabFocusMode
    if (tabFocusOptionId !== undefined && typeof editor.getOption === 'function') {
      const current = Boolean(editor.getOption(tabFocusOptionId))
      tabFocusModeRef.current = current
      setTabFocusMode(current)
    }

    if (typeof editor.onDidChangeConfiguration === 'function' && tabFocusOptionId !== undefined) {
      const configDisposable = editor.onDidChangeConfiguration((event) => {
        if (!event.hasChanged(tabFocusOptionId)) return
        const next = Boolean(editor.getOption(tabFocusOptionId))
        if (next === tabFocusModeRef.current) return
        tabFocusModeRef.current = next
        setTabFocusMode(next)
        announceTabMode(next)
      })
      disposablesRef.current.push(configDisposable)
    }

    if (typeof editor.onKeyDown === 'function') {
      const keyDownDisposable = editor.onKeyDown((event) => {
        const isUnmodifiedEscape =
          event.keyCode === monacoApi.KeyCode.Escape &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.shiftKey
        if (!isUnmodifiedEscape || hasOpenEditorWidget(editor)) return
        event.preventDefault()
        event.stopPropagation()
        tabToggleRef.current?.focus()
      })
      disposablesRef.current.push(keyDownDisposable)
    }
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col bg-canvas">
      <div className="flex shrink-0 items-center justify-between gap-md border-b border-hairline bg-surface-raised px-md py-1.5">
        <span className="flex items-center gap-xs font-body text-caption text-ink-muted">
          <span>Press</span>
          <kbd className="rounded-sm border border-hairline bg-canvas px-1.5 py-0.5 font-mono text-caption text-ink">
            Esc
          </kbd>
          <span>to exit editor</span>
        </span>
        <button
          ref={tabToggleRef}
          type="button"
          aria-pressed={tabFocusMode}
          onClick={handleToggleTabFocusMode}
          className={`inline-flex items-center rounded-sm border px-sm py-0.5 font-body text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 focus-visible:ring-offset-surface-raised ${
            tabFocusMode
              ? 'border-primary bg-primary text-white'
              : 'border-hairline bg-canvas text-ink hover:bg-surface-overlay'
          }`}
        >
          Tab moves focus
        </button>
      </div>
      <div role="status" aria-live="polite" className="sr-only">
        {statusMessage}
      </div>
      <div className="flex-1 min-h-0 bg-canvas">
        <Editor
          height="100%"
          theme="live-dark"
          language={MONACO_LANG[language] || 'python'}
          value={code}
          onChange={(v) => onChange(v ?? '')}
          beforeMount={defineTheme}
          onMount={handleEditorMount}
          options={editorOptions}
          loading={LOADING_NODE}
        />
      </div>
    </div>
  )
})

export default EditorPane
