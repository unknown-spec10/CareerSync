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

const SERIALIZE_DEBOUNCE_MS = 250

function computeSceneVersionKey(elements) {
  if (!Array.isArray(elements)) return null
  const len = elements.length
  if (len === 0) return '0'
  let hasVersionMeta = false
  let versionHash = 0
  let nonceHash = 0
  let deletedCount = 0
  for (let i = 0; i < len; i += 1) {
    const el = elements[i]
    if (!el || typeof el !== 'object') continue
    if (el.isDeleted) deletedCount += 1
    if (typeof el.version === 'number') {
      hasVersionMeta = true
      versionHash = (Math.imul(versionHash, 31) + el.version) | 0
    }
    if (typeof el.versionNonce === 'number') {
      hasVersionMeta = true
      nonceHash = (Math.imul(nonceHash, 31) + el.versionNonce) | 0
    }
  }
  if (!hasVersionMeta) return null
  return `${len}:${deletedCount}:${versionHash}:${nonceHash}`
}

const WhiteboardPane = memo(function WhiteboardPane({
  sceneJson = '',
  getSceneJson,
  registerFlush,
  onChange,
  disabled = false,
}) {
  const isDark = useDocumentDarkMode()
  const [sizeWarning, setSizeWarning] = useState(false)

  // Capture initial scene once per mount (switching tabs remounts with the
  // latest scene stored in useLiveInterview, preserving all drawn elements).
  const initialSceneJson = useMemo(
    () => (typeof getSceneJson === 'function' ? getSceneJson() : sceneJson) || '',
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )
  const initialData = useMemo(() => {
    const parsed = parseWhiteboardScene(initialSceneJson)
    return {
      elements: parsed?.elements || [],
      appState: {
        collaborators: new Map(),
      },
      scrollToContent: Boolean(parsed?.elements?.length),
    }
  }, [initialSceneJson])

  const lastEmittedRef = useRef(initialSceneJson)
  const lastElementsRef = useRef(initialData.elements)
  const lastVersionKeyRef = useRef(computeSceneVersionKey(initialData.elements))
  const latestElementsRef = useRef(null)
  const debounceTimerRef = useRef(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const flushPending = useCallback((isUnmounting = false) => {
    if (debounceTimerRef.current != null) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    const elements = latestElementsRef.current
    if (elements == null) return
    latestElementsRef.current = null
    const { sceneJson: nextScene, summary, elementCount, tooLarge } =
      serializeWhiteboardScene(elements)
    if (!isUnmounting) {
      setSizeWarning(tooLarge)
    }
    if (tooLarge) return
    if (nextScene === lastEmittedRef.current) return
    lastEmittedRef.current = nextScene
    onChangeRef.current?.(nextScene, summary, elementCount)
  }, [])

  useEffect(() => {
    const unregister = registerFlush?.(() => flushPending(false))
    return () => {
      unregister?.()
      flushPending(true)
    }
  }, [registerFlush, flushPending])

  const handleChange = useCallback(
    (elements) => {
      if (disabled) return
      if (elements === lastElementsRef.current) return
      const nextVersionKey = computeSceneVersionKey(elements)
      if (nextVersionKey !== null && nextVersionKey === lastVersionKeyRef.current) {
        lastElementsRef.current = elements
        return
      }
      lastElementsRef.current = elements
      lastVersionKeyRef.current = nextVersionKey
      latestElementsRef.current = elements
      if (debounceTimerRef.current != null) {
        clearTimeout(debounceTimerRef.current)
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null
        flushPending(false)
      }, SERIALIZE_DEBOUNCE_MS)
    },
    [disabled, flushPending]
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
