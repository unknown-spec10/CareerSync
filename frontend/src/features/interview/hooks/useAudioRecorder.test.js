import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import useAudioRecorder from './useAudioRecorder'

vi.mock('../../../shared/api/api', () => ({
  default: { post: vi.fn() },
}))

import api from '../../../shared/api/api'

class FakeTrack {
  constructor() {
    this.stopped = false
  }

  stop() {
    this.stopped = true
  }
}

class FakeMediaRecorder {
  static instances = []

  static isTypeSupported() {
    return false
  }

  constructor(stream) {
    this.stream = stream
    this.state = 'inactive'
    this.mimeType = 'audio/webm'
    this.ondataavailable = null
    this.onstart = null
    this.onstop = null
    FakeMediaRecorder.instances.push(this)
  }

  start() {
    this.state = 'recording'
    this.onstart?.()
  }

  stop() {
    if (this.state === 'inactive') {
      const err = new Error('The MediaRecorder is inactive.')
      err.name = 'InvalidStateError'
      throw err
    }
    this.state = 'inactive'
    this.ondataavailable?.({ data: new Blob(['audio'], { type: 'audio/webm' }) })
    this.onstop?.()
  }
}

describe('useAudioRecorder — mic start/stop guard contract', () => {
  let getUserMedia

  beforeEach(() => {
    vi.clearAllMocks()
    FakeMediaRecorder.instances = []
    global.MediaRecorder = FakeMediaRecorder
    getUserMedia = vi.fn()
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete global.MediaRecorder
  })

  it('opens a single mic stream when Start is clicked twice while permission is pending', async () => {
    let resolvePermission
    const track = new FakeTrack()
    const stream = { getTracks: () => [track] }
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolvePermission = () => resolve(stream)
    }))

    const { result } = renderHook(() => useAudioRecorder())

    let firstStart
    act(() => {
      firstStart = result.current.startRecording(vi.fn(), vi.fn())
    })
    // The permission window is a real state, so the control can be disabled.
    expect(result.current.status).toBe('starting')

    let secondOutcome
    await act(async () => {
      secondOutcome = await result.current.startRecording(vi.fn(), vi.fn())
    })
    expect(secondOutcome).toBe(false)

    await act(async () => {
      resolvePermission()
      await firstStart
    })

    // Only one getUserMedia call, one MediaRecorder, one live status: the old
    // path opened a second stream that unmount cleanup could never reach.
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(FakeMediaRecorder.instances).toHaveLength(1)
    expect(result.current.status).toBe('recording')
    expect(result.current.micStream).toBe(stream)
  })

  it('stops the microphone track on unmount (no leaked stream)', async () => {
    const track = new FakeTrack()
    getUserMedia.mockResolvedValue({ getTracks: () => [track] })

    const { result, unmount } = renderHook(() => useAudioRecorder())
    await act(async () => {
      await result.current.startRecording(vi.fn(), vi.fn())
    })
    expect(track.stopped).toBe(false)

    unmount()
    expect(track.stopped).toBe(true)
  })

  it('treats a second stop while one is in flight as a no-op', async () => {
    getUserMedia.mockResolvedValue({ getTracks: () => [new FakeTrack()] })
    api.post.mockResolvedValue({ data: { transcript: 'hello' } })

    const { result } = renderHook(() => useAudioRecorder())
    await act(async () => {
      await result.current.startRecording(vi.fn(), vi.fn())
    })
    expect(result.current.status).toBe('recording')

    let firstOutcome
    let secondOutcome
    await act(async () => {
      const first = result.current.stopRecording()
      const second = result.current.stopRecording()
      secondOutcome = await second
      firstOutcome = await first
    })

    expect(secondOutcome).toBeNull()
    expect(firstOutcome).toMatchObject({ success: true, text: 'hello' })
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('idle')
  })

  it('resolves a stopFailed result instead of rejecting when the recorder cannot stop', async () => {
    getUserMedia.mockResolvedValue({ getTracks: () => [new FakeTrack()] })

    const { result } = renderHook(() => useAudioRecorder())
    await act(async () => {
      await result.current.startRecording(vi.fn(), vi.fn())
    })

    // Force the synchronous InvalidStateError path of MediaRecorder.stop().
    FakeMediaRecorder.instances[0].stop = () => {
      const err = new Error('The MediaRecorder is inactive.')
      err.name = 'InvalidStateError'
      throw err
    }

    let outcome
    await act(async () => {
      outcome = await result.current.stopRecording()
    })

    expect(outcome).toMatchObject({ success: false, stopFailed: true })
    expect(outcome.error).toMatch(/could not be stopped/i)
    expect(result.current.status).toBe('idle')
    // The page owns the toast for this failure; the hook must not also render
    // it inline, or the same incident would be reported twice.
    expect(result.current.error).toBeNull()

    // Restore the working stop so unmount cleanup tears down quietly.
    FakeMediaRecorder.instances[0].stop = FakeMediaRecorder.prototype.stop
  })
})
