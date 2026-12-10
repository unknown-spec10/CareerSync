import { describe, it, expect, vi } from 'vitest'
import { readSseLines } from './readSseLines'

const encode = (text) => new TextEncoder().encode(text)

// Every read resolves with the next byte chunk prepared by the test; the final
// read reports done, exactly like a release-lock reader.
const byteResponse = (chunks) => ({
  body: {
    getReader: () => {
      let i = 0
      return {
        read: async () =>
          i < chunks.length
            ? { done: false, value: chunks[i++] }
            : { done: true, value: undefined },
        cancel: vi.fn(),
      }
    },
  },
})

const collect = async (response, options) => {
  const lines = []
  for await (const line of readSseLines(response, options)) lines.push(line)
  return lines
}

describe('readSseLines — SSE framing across network chunks', () => {
  it('reassembles a data frame split across two reads', async () => {
    const bytes = encode('data: {"token":"A"}\n')
    const lines = await collect(byteResponse([bytes.slice(0, 12), bytes.slice(12)]))
    expect(lines).toEqual(['data: {"token":"A"}'])
  })

  it('decodes a multi-byte character split across reads without U+FFFD', async () => {
    const bytes = encode('data: {"token":"Café ☕"}\n')
    const cut = bytes.findIndex((byte) => byte >= 0x80) + 1
    const lines = await collect(byteResponse([bytes.slice(0, cut), bytes.slice(cut)]))
    expect(lines).toEqual(['data: {"token":"Café ☕"}'])
    expect(lines.join('')).not.toContain('\uFFFD')
  })

  it('keeps every frame when one read carries several and the next completes the last', async () => {
    const lines = await collect(byteResponse([encode('data: a\ndata: b'), encode('\ndata: c\n\n')]))
    expect(lines).toEqual(['data: a', 'data: b', 'data: c', ''])
  })

  it('flushes the decoder and yields a trailing line without a newline', async () => {
    const bytes = encode('data: {"token":"tail"}')
    const lines = await collect(byteResponse([bytes.slice(0, bytes.length - 1), bytes.slice(-1)]))
    expect(lines).toEqual(['data: {"token":"tail"}'])
  })

  it('normalises CRLF terminators', async () => {
    const lines = await collect(byteResponse([encode('data: a\r\ndata: b\r\n')]))
    expect(lines).toEqual(['data: a', 'data: b'])
  })

  it('stops yielding and releases the reader when the signal aborts', async () => {
    const controller = new AbortController()
    const cancel = vi.fn()
    const response = {
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: encode('data: a\n') }),
          cancel,
        }),
      },
    }

    const lines = []
    for await (const line of readSseLines(response, { signal: controller.signal })) {
      lines.push(line)
      controller.abort()
    }

    expect(lines).toEqual(['data: a'])
    expect(cancel).toHaveBeenCalled()
  })

  it('exposes the reader so a caller keeps its own cancel path', async () => {
    const reader = { read: vi.fn().mockResolvedValue({ done: true, value: undefined }), cancel: vi.fn() }
    const onReader = vi.fn()

    await collect({ body: { getReader: () => reader } }, { onReader })

    expect(onReader).toHaveBeenCalledWith(reader)
    // A stream that ended normally is not cancelled.
    expect(reader.cancel).not.toHaveBeenCalled()
  })

  it('yields nothing when the response has no body', async () => {
    expect(await collect({ body: null })).toEqual([])
  })
})
