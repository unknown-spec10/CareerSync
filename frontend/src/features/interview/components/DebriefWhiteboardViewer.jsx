import { useMemo } from 'react'
import { Excalidraw } from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import { useDocumentDarkMode } from '../../../shared/hooks/useDocumentDarkMode'
import { parseWhiteboardScene } from '../utils/whiteboardScene'

const READONLY_UI_OPTIONS = {
  canvasActions: {
    loadScene: false,
    saveToActiveFile: false,
    saveAsImage: false,
    export: false,
    changeViewBackgroundColor: false,
    clearCanvas: false,
    toggleTheme: false,
  },
  tools: {
    image: false,
  },
}

export default function DebriefWhiteboardViewer({
  sceneJson = '',
  describedById,
  className = 'relative h-[440px] w-full overflow-hidden rounded-card border border-hairline bg-canvas',
}) {
  const isDark = useDocumentDarkMode()

  const initialData = useMemo(() => {
    const parsed = parseWhiteboardScene(sceneJson)
    return {
      elements: parsed?.elements || [],
      appState: {
        collaborators: new Map(),
      },
      scrollToContent: true,
    }
  }, [sceneJson])

  return (
    <div
      className={className}
      role="region"
      aria-label="Saved architecture diagram"
      aria-describedby={describedById || undefined}
    >
      <Excalidraw
        initialData={initialData}
        theme={isDark ? 'dark' : 'light'}
        viewModeEnabled
        zenModeEnabled
        aiEnabled={false}
        handleKeyboardGlobally={false}
        UIOptions={READONLY_UI_OPTIONS}
      />
    </div>
  )
}
