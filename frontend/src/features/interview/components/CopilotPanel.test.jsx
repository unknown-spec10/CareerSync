import { useState } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import CopilotPanel from './CopilotPanel'
import InterviewerPanel from './InterviewerPanel'

function makeIv(overrides = {}) {
  return {
    presence: 'listening',
    listening: false,
    micOn: false,
    transcript: [],
    copilot: [],
    copilotBusy: false,
    notice: '',
    copilotNotice: '',
    setCopilotNotice: vi.fn(),
    draft: '',
    setDraft: vi.fn(),
    copilotDraft: '',
    setCopilotDraft: vi.fn(),
    queuedCount: 0,
    interim: '',
    send: vi.fn(),
    toggleMic: vi.fn(),
    activity: vi.fn(),
    askCopilot: vi.fn(),
    copySnippet: vi.fn(),
    ...overrides,
  }
}

describe('CopilotPanel error banner and draft binding', () => {
  it('renders copilotNotice in a role="alert" banner with dismiss control', () => {
    const setCopilotNotice = vi.fn()
    const iv = makeIv({
      copilotNotice: 'Please wait 2s between copilot messages.',
      setCopilotNotice,
    })

    render(<CopilotPanel iv={iv} />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Please wait 2s between copilot messages.')

    fireEvent.click(screen.getByRole('button', { name: /dismiss warning/i }))
    expect(setCopilotNotice).toHaveBeenCalledWith('')
  })

  it('moves focus to the prompt input when dismissing a warning while idle, and to the panel root when busy', async () => {
    const user = userEvent.setup()

    function StatefulCopilot({ copilotBusy }) {
      const [copilotNotice, setCopilotNotice] = useState(
        'Please wait 2s between copilot messages.'
      )
      return (
        <CopilotPanel
          iv={makeIv({
            copilotBusy,
            copilotNotice,
            setCopilotNotice,
          })}
        />
      )
    }

    // Idle: focus moves to the prompt input after the warning unmounts
    const { unmount } = render(<StatefulCopilot copilotBusy={false} />)
    const idleDismissBtn = screen.getByRole('button', { name: /dismiss warning/i })
    idleDismissBtn.focus()
    expect(idleDismissBtn).toHaveFocus()
    await user.click(idleDismissBtn)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Prompt for AI Assistant')).toHaveFocus()
    unmount()

    // Busy: prompt input is disabled, so focus falls back to the panel root
    const { container } = render(<StatefulCopilot copilotBusy={true} />)
    const busyDismissBtn = screen.getByRole('button', { name: /dismiss warning/i })
    busyDismissBtn.focus()
    expect(busyDismissBtn).toHaveFocus()
    await user.click(busyDismissBtn)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Prompt for AI Assistant')).toBeDisabled()
    expect(container.firstChild).toHaveAttribute('tabindex', '-1')
    expect(container.firstChild).toHaveFocus()
  })

  it('binds the input to iv.copilotDraft and clears draft on submit', () => {
    const askCopilot = vi.fn().mockReturnValue(true)
    const setCopilotDraft = vi.fn()
    const iv = makeIv({
      copilotDraft: 'Can I use collections.deque instead?',
      setCopilotDraft,
      askCopilot,
    })

    render(<CopilotPanel iv={iv} />)

    const input = screen.getByLabelText('Prompt for AI Assistant')
    expect(input).toHaveValue('Can I use collections.deque instead?')

    fireEvent.change(input, { target: { value: 'Updated prompt' } })
    expect(setCopilotDraft).toHaveBeenCalledWith('Updated prompt')

    fireEvent.submit(input.closest('form'))
    expect(askCopilot).toHaveBeenCalledWith('Can I use collections.deque instead?')
    expect(setCopilotDraft).toHaveBeenCalledWith('')
  })

  it('keeps copilotNotice isolated from InterviewerPanel', () => {
    const iv = makeIv({
      notice: '',
      copilotNotice: 'This live session has reached its copilot call limit.',
    })

    const { rerender } = render(<InterviewerPanel iv={iv} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    rerender(<CopilotPanel iv={iv} />)
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This live session has reached its copilot call limit.'
    )
  })

  it('disables composers and preserves drafts in InterviewerPanel and CopilotPanel when locked or rejected', () => {
    const send = vi.fn().mockReturnValue(false)
    const setDraft = vi.fn()
    const askCopilot = vi.fn().mockReturnValue(false)
    const setCopilotDraft = vi.fn()

    const pausedIv = makeIv({
      paused: true,
      interactionLocked: true,
      lockReason: 'paused',
      draft: 'Unsent candidate message',
      setDraft,
      send,
      copilotDraft: 'Unsent copilot prompt',
      setCopilotDraft,
      askCopilot,
    })

    const { rerender } = render(<InterviewerPanel iv={pausedIv} />)
    const responseInput = screen.getByLabelText('Interview response')
    const sendBtn = screen.getByRole('button', { name: 'Send message' })
    expect(responseInput).toBeDisabled()
    expect(responseInput).toHaveAttribute('placeholder', 'Input locked while paused')
    expect(sendBtn).toBeDisabled()
    fireEvent.submit(responseInput.closest('form'))
    expect(send).not.toHaveBeenCalled()
    expect(setDraft).not.toHaveBeenCalled()

    rerender(<CopilotPanel iv={pausedIv} />)
    const copilotInput = screen.getByLabelText('Prompt for AI Assistant')
    const copilotBtn = screen.getByRole('button', { name: 'Send prompt to AI Assistant' })
    expect(copilotInput).toBeDisabled()
    expect(copilotInput).toHaveAttribute('placeholder', 'AI Assistant locked while paused')
    expect(copilotBtn).toBeDisabled()
    fireEvent.submit(copilotInput.closest('form'))
    expect(askCopilot).not.toHaveBeenCalled()
    expect(setCopilotDraft).not.toHaveBeenCalled()

    // Even if unlocked, returning false from send/askCopilot preserves draft text.
    const unlockedRejectedIv = makeIv({
      draft: 'Keep this draft',
      setDraft,
      send,
      copilotDraft: 'Keep this prompt',
      setCopilotDraft,
      askCopilot,
    })
    rerender(<InterviewerPanel iv={unlockedRejectedIv} />)
    fireEvent.submit(screen.getByLabelText('Interview response').closest('form'))
    expect(send).toHaveBeenCalledWith('Keep this draft')
    expect(setDraft).not.toHaveBeenCalled()

    rerender(<CopilotPanel iv={unlockedRejectedIv} />)
    fireEvent.submit(screen.getByLabelText('Prompt for AI Assistant').closest('form'))
    expect(askCopilot).toHaveBeenCalledWith('Keep this prompt')
    expect(setCopilotDraft).not.toHaveBeenCalled()
  })
})
