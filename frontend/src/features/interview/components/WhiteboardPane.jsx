import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Excalidraw } from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import {
  parseWhiteboardScene,
  serializeWhiteboardScene,
} from '../utils/whiteboardScene'

const WHITEBOARD_UI_OPTIONS = {
  canvasActions: {
    loadScene: false,
    saveToActiveFile: false,
    saveAsImage: false,
    export: false,
    toggleTheme: false,
  },
  tools: {
    image: false,
  },
}

function useDocumentDarkMode() {
  const [isDark, setIsDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
  )

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined
    const root = document.documentElement
    const sync = () => setIsDark(root.classList.contains('dark'))
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  return isDark
}

const WhiteboardPane = memo(function WhiteboardPane({
  sceneJson = '',
  onChange,
  disabled = false,
}) {
  const isDark = useDocumentDarkMode()
  const [sizeWarning, setSizeWarning] = useState(false)
  const lastEmittedRef = useRef(sceneJson)

  // Capture initial scene once per mount (switching tabs remounts with the
  // latest scene stored in useLiveInterview, preserving all drawn elements).
  const initialData = useMemo(() => {
    const parsed = parseWhiteboardScene(sceneJson)
    return {
      elements: parsed?.elements || [],
      appState: {
        collaborators: new Map(),
      },
      scrollToContent: Boolean(parsed?.elements?.length),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleChange = useCallback(
    (elements) => {
      if (disabled) return
      const { sceneJson: nextScene, summary, elementCount, tooLarge } =
        serializeWhiteboardScene(elements)
      setSizeWarning(tooLarge)
      if (tooLarge) return
      if (nextScene === lastEmittedRef.current) return
      lastEmittedRef.current = nextScene
      onChange?.(nextScene, summary, elementCount)
    },
    [disabled, onChange]
  )

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-canvas">
      <div className="flex shrink-0 items-center justify-between gap-md border-b border-hairline bg-surface-raised px-md py-1.5">
        <span className="text-overline uppercase tracking-[0.12em] text-ink-subtle">
          Whiteboard
        </span>
        {sizeWarning ? (
          <span role="alert" className="text-caption font-medium text-error-ink">
            Diagram exceeds 100 KB limit — simplify shapes to save
          </span>
        ) : (
          <span className="text-caption text-ink-muted">
            Shapes, arrows &amp; labels · autosaves to interviewer notes
          </span>
        )}
      </div>
      <div
        className="relative min-h-0 flex-1 overflow-hidden bg-canvas"
        role="region"
        aria-label="Architecture whiteboard"
      >
        <Excalidraw
          initialData={initialData}
          theme={isDark ? 'dark' : 'light'}
          viewModeEnabled={disabled}
          aiEnabled={false}
          handleKeyboardGlobally={false}
          UIOptions={WHITEBOARD_UI_OPTIONS}
          onChange={handleChange}
        />
      </div>
    </div>
  )
})

export default WhiteboardPane
