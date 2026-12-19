import { describe, it, expect } from 'vitest'
import {
  WHITEBOARD_SCENE_MAX_BYTES,
  WHITEBOARD_SUMMARY_MAX_CHARS,
  hasWhiteboardElements,
  parseWhiteboardScene,
  serializeWhiteboardScene,
  summarizeWhiteboardElements,
} from './whiteboardScene'

describe('whiteboardScene utilities', () => {
  it('extracts deterministic components, labeled arrows, and standalone notes', () => {
    const elements = [
      { id: 'box-db', type: 'rectangle', x: 400, y: 100 },
      { id: 'txt-db', type: 'text', containerId: 'box-db', text: 'Postgres DB', x: 410, y: 110 },
      { id: 'box-api', type: 'rectangle', x: 40, y: 100 },
      { id: 'txt-api', type: 'text', containerId: 'box-api', text: 'API Gateway', x: 50, y: 110 },
      {
        id: 'arr-1',
        type: 'arrow',
        x: 180,
        y: 120,
        startBinding: { elementId: 'box-api' },
        endBinding: { elementId: 'box-db' },
      },
      { id: 'txt-arr', type: 'text', containerId: 'arr-1', text: 'SQL write', x: 240, y: 115 },
      { id: 'note-1', type: 'text', text: 'p99 < 150ms', x: 40, y: 240 },
    ]

    const summary = summarizeWhiteboardElements(elements)
    expect(summary).toBe(
      [
        'Components: API Gateway, Postgres DB',
        'Connections:',
        '- API Gateway --[SQL write]--> Postgres DB',
        'Labels:',
        '- p99 < 150ms',
      ].join('\n')
    )
  })

  it('strips deleted and image elements and reports empty when nothing remains', () => {
    const elements = [
      { id: 'del-1', type: 'rectangle', isDeleted: true },
      { id: 'img-1', type: 'image', fileId: 'file-123' },
    ]

    const result = serializeWhiteboardScene(elements)
    expect(result).toEqual({ sceneJson: '', summary: '', elementCount: 0, tooLarge: false })
    expect(hasWhiteboardElements(result.sceneJson)).toBe(false)
  })

  it('enforces the 1,500-char summary cap and 100 KB scene payload ceiling', () => {
    const manyNotes = Array.from({ length: 80 }, (_, idx) => ({
      id: `note-${idx}`,
      type: 'text',
      x: 10,
      y: idx * 30,
      text: `Distributed worker shard ${idx} handles webhook delivery retries`,
    }))

    const summary = summarizeWhiteboardElements(manyNotes)
    expect(summary.length).toBeLessThanOrEqual(WHITEBOARD_SUMMARY_MAX_CHARS)
    expect(summary.endsWith('...')).toBe(true)

    const hugeElements = [
      { id: 'huge', type: 'rectangle', x: 0, y: 0, custom: 'a'.repeat(WHITEBOARD_SCENE_MAX_BYTES + 10) },
      { id: 'huge-label', type: 'text', containerId: 'huge', x: 5, y: 5, text: 'Oversized Node' },
    ]
    const serialized = serializeWhiteboardScene(hugeElements)
    expect(serialized.tooLarge).toBe(true)
    expect(serialized.summary).toBe('')
    expect(serialized.elementCount).toBe(2)
  })

  it('parses valid scene JSON and rejects malformed payloads gracefully', () => {
    const valid = JSON.stringify({
      version: 1,
      elements: [{ id: 'r1', type: 'rectangle', x: 0, y: 0 }],
    })
    expect(hasWhiteboardElements(valid)).toBe(true)
    expect(parseWhiteboardScene(valid).elements).toHaveLength(1)
    expect(hasWhiteboardElements('')).toBe(false)
    expect(hasWhiteboardElements('not-json')).toBe(false)
  })
})
