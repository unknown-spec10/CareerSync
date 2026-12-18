import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyTextToClipboard } from './clipboard'

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand')

function setNavigatorClipboard(value) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value,
  })
}

function setDocumentExecCommand(value) {
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value,
  })
}

afterEach(() => {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor)
  } else {
    delete navigator.clipboard
  }

  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, 'execCommand', originalExecCommandDescriptor)
  } else {
    delete document.execCommand
  }

  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('copyTextToClipboard', () => {
  it('uses navigator.clipboard.writeText and returns true on success', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setNavigatorClipboard({ writeText })

    const result = await copyTextToClipboard('support@careersync.com')

    expect(result).toBe(true)
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith('support@careersync.com')
    expect(document.querySelectorAll('textarea')).toHaveLength(0)
  })

  it('returns false when navigator.clipboard.writeText rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Permission denied'))
    const execCommand = vi.fn().mockReturnValue(true)
    setNavigatorClipboard({ writeText })
    setDocumentExecCommand(execCommand)

    const result = await copyTextToClipboard('secret-code')

    expect(result).toBe(false)
    expect(writeText).toHaveBeenCalledWith('secret-code')
    expect(execCommand).not.toHaveBeenCalled()
    expect(document.querySelectorAll('textarea')).toHaveLength(0)
  })

  it('falls back to a readonly off-screen textarea and document.execCommand when clipboard API is unavailable', async () => {
    setNavigatorClipboard(undefined)

    let capturedTextarea = null
    const execCommand = vi.fn(() => {
      capturedTextarea = document.querySelector('textarea')
      return true
    })
    setDocumentExecCommand(execCommand)

    const result = await copyTextToClipboard('fallback text')

    expect(result).toBe(true)
    expect(execCommand).toHaveBeenCalledTimes(1)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(capturedTextarea).not.toBeNull()
    expect(capturedTextarea.value).toBe('fallback text')
    expect(capturedTextarea.hasAttribute('readonly')).toBe(true)
    expect(capturedTextarea.style.position).toBe('fixed')
    expect(capturedTextarea.style.opacity).toBe('0')
    expect(document.querySelectorAll('textarea')).toHaveLength(0)
  })

  it('returns false and cleans up the textarea when document.execCommand returns false', async () => {
    setNavigatorClipboard(undefined)
    const execCommand = vi.fn().mockReturnValue(false)
    setDocumentExecCommand(execCommand)

    const result = await copyTextToClipboard('cannot copy')

    expect(result).toBe(false)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(document.querySelectorAll('textarea')).toHaveLength(0)
  })

  it('returns false and cleans up the textarea when document.execCommand throws', async () => {
    setNavigatorClipboard(undefined)
    const execCommand = vi.fn(() => {
      throw new Error('execCommand failed')
    })
    setDocumentExecCommand(execCommand)

    const result = await copyTextToClipboard('throws on copy')

    expect(result).toBe(false)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(document.querySelectorAll('textarea')).toHaveLength(0)
  })

  it('returns false and cleans up the textarea when document.execCommand is unavailable', async () => {
    setNavigatorClipboard(undefined)
    setDocumentExecCommand(undefined)

    const result = await copyTextToClipboard('no execCommand')

    expect(result).toBe(false)
    expect(document.querySelectorAll('textarea')).toHaveLength(0)
  })
})
