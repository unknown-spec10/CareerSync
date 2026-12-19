export const WHITEBOARD_SCENE_MAX_BYTES = 100_000
export const WHITEBOARD_SUMMARY_MAX_CHARS = 1_500

const TEXT_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

function utf8ByteLength(str) {
  if (!str) return 0
  if (TEXT_ENCODER) return TEXT_ENCODER.encode(str).length
  return str.length
}

function cleanLabel(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
}

function sortReadingOrder(a, b) {
  const ay = Math.round((Number(a?.y) || 0) / 20)
  const by = Math.round((Number(b?.y) || 0) / 20)
  if (ay !== by) return ay - by
  const ax = Math.round((Number(a?.x) || 0) / 20)
  const bx = Math.round((Number(b?.x) || 0) / 20)
  if (ax !== bx) return ax - bx
  return String(a?.id || '').localeCompare(String(b?.id || ''))
}

/**
 * Strip deleted elements and binary image elements so only compact vector
 * diagram elements are persisted or summarized.
 */
export function sanitizeWhiteboardElements(elements) {
  if (!Array.isArray(elements)) return []
  return elements.filter(
    (el) => el && typeof el === 'object' && !el.isDeleted && el.type !== 'image'
  )
}

/**
 * Deterministic bounded text summary of labeled components, arrow connections,
 * and standalone notes for interviewer and debrief prompts.
 */
function summarizeSanitizedElements(active) {
  if (active.length === 0) return ''

  const boundTextByContainer = new Map()
  const standaloneTexts = []

  for (const el of active) {
    if (el.type !== 'text') continue
    const label = cleanLabel(el.text)
    if (!label) continue
    if (el.containerId) {
      const existing = boundTextByContainer.get(el.containerId)
      boundTextByContainer.set(el.containerId, existing ? `${existing} ${label}` : label)
    } else {
      standaloneTexts.push({ ...el, _label: label })
    }
  }

  const shapes = active
    .filter((el) => el.type !== 'text' && el.type !== 'arrow' && el.type !== 'line')
    .sort(sortReadingOrder)

  const nodeLabelById = new Map()
  const components = []
  for (const shape of shapes) {
    const label = boundTextByContainer.get(shape.id)
    if (label) {
      nodeLabelById.set(shape.id, label)
      components.push(label)
    }
  }

  const arrows = active
    .filter((el) => el.type === 'arrow')
    .sort(sortReadingOrder)

  const connections = []
  for (const arrow of arrows) {
    const startId = arrow.startBinding?.elementId
    const endId = arrow.endBinding?.elementId
    const startLabel = startId ? nodeLabelById.get(startId) || '' : ''
    const endLabel = endId ? nodeLabelById.get(endId) || '' : ''
    const arrowLabel = boundTextByContainer.get(arrow.id) || ''

    if (startLabel && endLabel) {
      connections.push(
        arrowLabel
          ? `${startLabel} --[${arrowLabel}]--> ${endLabel}`
          : `${startLabel} -> ${endLabel}`
      )
    } else if (startLabel && arrowLabel) {
      connections.push(`${startLabel} --[${arrowLabel}]--> (unconnected)`)
    } else if (endLabel && arrowLabel) {
      connections.push(`(unconnected) --[${arrowLabel}]--> ${endLabel}`)
    } else if (arrowLabel) {
      connections.push(`Arrow: ${arrowLabel}`)
    }
  }

  const notes = standaloneTexts.sort(sortReadingOrder).map((t) => t._label)

  const sections = []
  if (components.length > 0) {
    sections.push(`Components: ${components.join(', ')}`)
  }
  if (connections.length > 0) {
    sections.push(`Connections:\n${connections.map((c) => `- ${c}`).join('\n')}`)
  }
  if (notes.length > 0) {
    sections.push(`Labels:\n${notes.map((n) => `- ${n}`).join('\n')}`)
  }
  if (sections.length === 0) {
    sections.push(`Unlabeled diagram (${active.length} ${active.length === 1 ? 'element' : 'elements'})`)
  }

  const raw = sections.join('\n')
  if (raw.length <= WHITEBOARD_SUMMARY_MAX_CHARS) return raw
  return `${raw.slice(0, WHITEBOARD_SUMMARY_MAX_CHARS - 3).trimEnd()}...`
}

/**
 * Deterministic bounded text summary of labeled components, arrow connections,
 * and standalone notes for interviewer and debrief prompts.
 */
export function summarizeWhiteboardElements(elements) {
  return summarizeSanitizedElements(sanitizeWhiteboardElements(elements))
}

/**
 * Compactly serialize active Excalidraw elements and compute their deterministic
 * summary. Returns `tooLarge: true` when serialized UTF-8 bytes exceed 100 KB.
 */
export function serializeWhiteboardScene(elements) {
  const active = sanitizeWhiteboardElements(elements)
  if (active.length === 0) {
    return { sceneJson: '', summary: '', elementCount: 0, tooLarge: false }
  }
  const sceneJson = JSON.stringify({ version: 1, elements: active })
  const tooLarge = utf8ByteLength(sceneJson) > WHITEBOARD_SCENE_MAX_BYTES
  if (tooLarge) {
    return { sceneJson, summary: '', elementCount: active.length, tooLarge: true }
  }
  const summary = summarizeSanitizedElements(active)
  return { sceneJson, summary, elementCount: active.length, tooLarge: false }
}

/**
 * Safely parse a persisted whiteboard scene JSON string.
 */
export function parseWhiteboardScene(sceneJson) {
  if (typeof sceneJson !== 'string' || !sceneJson.trim()) return null
  try {
    const parsed = JSON.parse(sceneJson)
    if (!parsed || typeof parsed !== 'object') return null
    const elements = sanitizeWhiteboardElements(parsed.elements)
    if (elements.length === 0) return null
    return { elements }
  } catch {
    return null
  }
}

export function hasWhiteboardElements(sceneJson) {
  return parseWhiteboardScene(sceneJson) !== null
}
