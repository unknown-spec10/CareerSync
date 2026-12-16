import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const { modalRenderSpy, micMeterRenderSpy } = vi.hoisted(() => ({
  modalRenderSpy: vi.fn(),
  micMeterRenderSpy: vi.fn(),
}))

vi.mock('../../../shared/components/Modal', async () => {
  const actual = await vi.importActual('../../../shared/components/Modal')
  const RealModal = actual.default
  return {
    default: function TrackedModal(props) {
      modalRenderSpy(props.isOpen)
      return <RealModal {...props} />
    },
  }
})

vi.mock('lucide-react', async () => {
  const actual = await vi.importActual('lucide-react')
  const RealVolume2 = actual.Volume2
  return {
    ...actual,
    Volume2: function TrackedVolume2(props) {
      micMeterRenderSpy()
      return <RealVolume2 {...props} />
    },
  }
})

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn().mockResolvedValue({ data: {} }) },
}))

import Lobby from './Lobby'

function makeLobbyIv(overrides = {}) {
  const ranked = Array.from({ length: 12 }, (_, idx) => ({
    id: `problem-${idx + 1}`,
    mode: idx < 8 ? 'coding' : 'discussion',
    title: `Problem ${idx + 1}`,
    difficulty: 'medium',
    duration_sec: 2700,
    why: 'Matches your target stack.',
    match_strength: idx === 0 ? 'role' : 'general',
  }))
  const history = Array.from({ length: 10 }, (_, idx) => ({
    session_id: `sess-${idx + 1}`,
    problem_title: `Past Problem ${idx + 1}`,
    role_title: 'Backend Engineer',
    mode: idx % 2 === 0 ? 'coding' : 'discussion',
    status: 'ready',
    overall_score: 0.82,
    completed_at: '2026-10-01T12:00:00Z',
  }))

  return {
    ranked,
    problems: ranked,
    history,
    role: { title: 'Backend Engineer', source: 'resume', skills: ['Python'] },
    roles: [{ name: 'Backend Engineer' }],
    recommendedMode: 'coding',
    needsProfile: false,
    executionEnabled: true,
    problemsError: '',
    historyError: '',
    refreshActive: vi.fn().mockResolvedValue({ status: 'none' }),
    loadProblems: vi
      .fn()
      .mockResolvedValue({ ranked, recommended_mode: 'coding' }),
    refreshHistory: vi.fn().mockResolvedValue(undefined),
    join: vi.fn().mockResolvedValue({ session_id: 'new-session' }),
    testVoice: vi.fn(),
    ...overrides,
  }
}

function createAudioHarness() {
  let nextAmplitude = 0
  const trackStop = vi.fn()
  const closeSpy = vi.fn().mockResolvedValue(undefined)
  const connectSpy = vi.fn()
  const audioCtxCtorSpy = vi.fn()

  const stream = {
    getTracks: () => [{ stop: trackStop }],
  }

  class MockAudioContext {
    constructor() {
      audioCtxCtorSpy()
      this.close = closeSpy
    }
    createAnalyser() {
      return {
        fftSize: 512,
        getFloatTimeDomainData(arr) {
          arr.fill(nextAmplitude)
        },
      }
    }
    createMediaStreamSource() {
      return { connect: connectSpy }
    }
  }

  return {
    stream,
    trackStop,
    closeSpy,
    connectSpy,
    audioCtxCtorSpy,
    MockAudioContext,
    setAmplitude(value) {
      nextAmplitude = value
    },
  }
}

describe('Lobby MicMeter state isolation and quantization', () => {
  const originalMediaDevices = navigator.mediaDevices
  const originalAudioContext = globalThis.AudioContext
  const originalRAF = globalThis.requestAnimationFrame
  const originalCAF = globalThis.cancelAnimationFrame

  let rafIdCounter
  let rafQueue
  let cancelledIds

  function installRafStub() {
    rafIdCounter = 0
    rafQueue = new Map()
    cancelledIds = []
    globalThis.requestAnimationFrame = vi.fn((cb) => {
      const id = ++rafIdCounter
      rafQueue.set(id, cb)
      return id
    })
    globalThis.cancelAnimationFrame = vi.fn((id) => {
      cancelledIds.push(id)
      rafQueue.delete(id)
    })
  }

  function flushNextFrame() {
    const entries = Array.from(rafQueue.entries())
    rafQueue.clear()
    for (const [, cb] of entries) {
      cb(performance.now())
    }
  }

  function countLitBars(container) {
    return container.querySelectorAll('span.bg-primary-500').length
  }

  async function renderSettledLobby(ivOverrides = {}) {
    const iv = makeLobbyIv(ivOverrides)
    const utils = render(
      <MemoryRouter>
        <Lobby iv={iv} />
      </MemoryRouter>,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    return { ...utils, iv }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    installRafStub()
  })

  afterEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    })
    globalThis.AudioContext = originalAudioContext
    globalThis.requestAnimationFrame = originalRAF
    globalThis.cancelAnimationFrame = originalCAF
  })

  it('causes zero Lobby re-renders across 60 live rAF frames while updating bars and dB', async () => {
    const audio = createAudioHarness()
    const getUserMedia = vi.fn().mockResolvedValue(audio.stream)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia },
    })
    globalThis.AudioContext = audio.MockAudioContext

    const { container } = await renderSettledLobby()
    modalRenderSpy.mockClear()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Mic' }))
      await Promise.resolve()
    })

    expect(screen.getByRole('status')).toHaveTextContent(
      'Mic active — say something',
    )
    expect(
      screen.getByRole('button', { name: 'Stop Test' }),
    ).toBeInTheDocument()

    // Drive 60 frames with oscillating amplitudes across the full 0..8 bar range
    for (let frame = 0; frame < 60; frame++) {
      const amp = ((frame % 9) / 8) * 0.25
      audio.setAmplitude(amp)
      act(() => {
        flushNextFrame()
      })
    }

    // Last frame had frame = 59 -> 59 % 9 = 5 -> amp = (5/8)*0.25 = 0.15625 -> lit = 5, db = -16 dB
    expect(countLitBars(container)).toBe(5)
    expect(screen.getByText('-16 dB')).toBeInTheDocument()

    // Lobby itself never re-rendered during the start or any of the 60 live frames
    expect(modalRenderSpy).toHaveBeenCalledTimes(0)
  })

  it('bails out of MicMeter re-renders on repeated frames with identical quantized lit and dB', async () => {
    const audio = createAudioHarness()
    const getUserMedia = vi.fn().mockResolvedValue(audio.stream)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia },
    })
    globalThis.AudioContext = audio.MockAudioContext

    const { container } = await renderSettledLobby()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Mic' }))
      await Promise.resolve()
    })

    // First frame transitions from (lit=0, '-- dB') to (lit=4, '-18 dB')
    audio.setAmplitude(0.125)
    act(() => {
      flushNextFrame()
    })
    expect(countLitBars(container)).toBe(4)
    expect(screen.getByText('-18 dB')).toBeInTheDocument()

    // Flush one confirmation frame so React's fiber alternate matches current state
    act(() => {
      flushNextFrame()
    })

    micMeterRenderSpy.mockClear()
    modalRenderSpy.mockClear()

    // 50 frames with slightly varying float rms values that quantize to the same lit=4 and '-18 dB'
    for (let frame = 0; frame < 50; frame++) {
      audio.setAmplitude(frame % 2 === 0 ? 0.125 : 0.126)
      act(() => {
        flushNextFrame()
      })
    }

    expect(countLitBars(container)).toBe(4)
    expect(screen.getByText('-18 dB')).toBeInTheDocument()
    expect(micMeterRenderSpy).toHaveBeenCalledTimes(0)
    expect(modalRenderSpy).toHaveBeenCalledTimes(0)
  })

  it('renders idle, live, denied, and unsupported states with expected ARIA attributes and Test Voice action', async () => {
    const audio = createAudioHarness()
    globalThis.AudioContext = audio.MockAudioContext

    // 1. Unsupported browser (no mediaDevices.getUserMedia)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: undefined,
    })

    const { iv, container } = await renderSettledLobby()

    // Idle state
    const idleMsg = screen.getByText('Voice enabled — run a quick check')
    expect(idleMsg).not.toHaveAttribute('role')
    expect(idleMsg).toHaveAttribute('aria-live', 'polite')
    expect(screen.getByText('-- dB')).toBeInTheDocument()
    expect(countLitBars(container)).toBe(0)

    // Test Voice calls iv.testVoice
    fireEvent.click(screen.getByRole('button', { name: 'Test Voice' }))
    expect(iv.testVoice).toHaveBeenCalledTimes(1)

    // Click Test Mic when unsupported
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Mic' }))
      await Promise.resolve()
    })
    const unsupportedMsg = screen.getByRole('alert')
    expect(unsupportedMsg).toHaveTextContent(
      'Voice not supported in this browser',
    )
    expect(unsupportedMsg).not.toHaveAttribute('aria-live')

    // 2. Permission denied
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(new Error('NotAllowedError'))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia },
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Mic' }))
      await Promise.resolve()
    })
    const deniedMsg = screen.getByRole('alert')
    expect(deniedMsg).toHaveTextContent('Microphone permission denied')
    expect(deniedMsg).not.toHaveAttribute('aria-live')

    // 3. Retry succeeds -> live state with status role and polite aria-live
    getUserMedia.mockResolvedValueOnce(audio.stream)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Mic' }))
      await Promise.resolve()
    })
    const liveMsg = screen.getByRole('status')
    expect(liveMsg).toHaveTextContent('Mic active — say something')
    expect(liveMsg).toHaveAttribute('aria-live', 'polite')

    // Quiet frame (rms <= 0.001) keeps '-- dB' and 0 lit bars
    audio.setAmplitude(0.0005)
    act(() => {
      flushNextFrame()
    })
    expect(screen.getByText('-- dB')).toBeInTheDocument()
    expect(countLitBars(container)).toBe(0)
  })

  it('cleans up rAF, tracks, AudioContext, and resets lit and dB on Stop Test and on unmount', async () => {
    const audio = createAudioHarness()
    const getUserMedia = vi.fn().mockResolvedValue(audio.stream)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia },
    })
    globalThis.AudioContext = audio.MockAudioContext

    const { container, unmount } = await renderSettledLobby()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Mic' }))
      await Promise.resolve()
    })

    audio.setAmplitude(0.25)
    act(() => {
      flushNextFrame()
    })
    expect(countLitBars(container)).toBe(8)
    expect(screen.getByText('-12 dB')).toBeInTheDocument()

    // Stop Test resets state and releases resources
    fireEvent.click(screen.getByRole('button', { name: 'Stop Test' }))
    expect(audio.trackStop).toHaveBeenCalledTimes(1)
    expect(audio.closeSpy).toHaveBeenCalledTimes(1)
    expect(cancelledIds.length).toBeGreaterThan(0)
    expect(countLitBars(container)).toBe(0)
    expect(screen.getByText('-- dB')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Test Mic' })).toBeInTheDocument()

    // Start again and unmount while live
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Mic' }))
      await Promise.resolve()
    })
    expect(rafQueue.size).toBe(1)

    unmount()
    expect(audio.trackStop).toHaveBeenCalledTimes(2)
    expect(audio.closeSpy).toHaveBeenCalledTimes(2)
    expect(rafQueue.size).toBe(0)
  })

  it('prevents overlapping requests while pending and stops tracks without creating AudioContext if unmounted mid-prompt', async () => {
    const audio = createAudioHarness()
    let resolveMedia
    const pendingMedia = new Promise((resolve) => {
      resolveMedia = resolve
    })
    const getUserMedia = vi.fn().mockReturnValue(pendingMedia)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia },
    })
    globalThis.AudioContext = audio.MockAudioContext

    const { unmount } = await renderSettledLobby()

    // Click Test Mic twice while getUserMedia is still pending
    const testMicBtn = screen.getByRole('button', { name: 'Test Mic' })
    fireEvent.click(testMicBtn)
    fireEvent.click(testMicBtn)
    expect(getUserMedia).toHaveBeenCalledTimes(1)

    // Unmount before getUserMedia resolves
    unmount()

    // Resolve the permission prompt after unmount
    await act(async () => {
      resolveMedia(audio.stream)
      await Promise.resolve()
    })

    expect(audio.trackStop).toHaveBeenCalledTimes(1)
    expect(audio.audioCtxCtorSpy).not.toHaveBeenCalled()
    expect(rafQueue.size).toBe(0)
  })
})
