import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadBlob } from './downloadBlob'

const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL
const originalBodyDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'body')

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  URL.createObjectURL = originalCreateObjectURL
  URL.revokeObjectURL = originalRevokeObjectURL
  if (originalBodyDescriptor) {
    Object.defineProperty(document, 'body', originalBodyDescriptor)
  } else {
    delete document.body
  }
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('downloadBlob', () => {
  it('appends a configured anchor, clicks it, removes it, and defers URL revocation', () => {
    const createObjectURL = vi.fn(() => 'blob:mock-download')
    const revokeObjectURL = vi.fn()
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    let clickedAnchor = null
    let attachedDuringClick = false
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      clickedAnchor = this
      attachedDuringClick = document.body.contains(this)
    })

    const blob = new Blob(['hello world'], { type: 'text/plain' })
    downloadBlob(blob, 'report.txt')

    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(createObjectURL).toHaveBeenCalledWith(blob)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(attachedDuringClick).toBe(true)
    expect(clickedAnchor).not.toBeNull()
    expect(clickedAnchor.getAttribute('href')).toBe('blob:mock-download')
    expect(clickedAnchor.download).toBe('report.txt')
    expect(document.body.querySelectorAll('a')).toHaveLength(0)

    expect(revokeObjectURL).not.toHaveBeenCalled()
    vi.advanceTimersByTime(0)
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-download')
  })

  it('removes the anchor and still defers URL revocation when click throws', () => {
    const createObjectURL = vi.fn(() => 'blob:mock-error')
    const revokeObjectURL = vi.fn()
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      throw new Error('click blocked')
    })

    const blob = new Blob(['zip-bytes'], { type: 'application/zip' })
    expect(() => downloadBlob(blob, 'export.zip')).toThrow('click blocked')

    expect(document.body.querySelectorAll('a')).toHaveLength(0)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    vi.advanceTimersByTime(0)
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-error')
  })

  it('returns safely without creating an object URL when document.body is missing', () => {
    const createObjectURL = vi.fn(() => 'blob:unused')
    const revokeObjectURL = vi.fn()
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    Object.defineProperty(document, 'body', {
      configurable: true,
      value: null,
    })

    downloadBlob(new Blob(['data']), 'file.txt')

    expect(createObjectURL).not.toHaveBeenCalled()
    vi.advanceTimersByTime(0)
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })
})
