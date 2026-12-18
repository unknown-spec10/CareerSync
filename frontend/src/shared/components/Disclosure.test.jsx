import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Disclosure, {
  DisclosurePanel,
  DisclosureTrigger,
  useDisclosure,
} from './Disclosure'

function HookHarness({ defaultOpen = false }) {
  const { isOpen, panelId, getTriggerProps, getPanelProps } = useDisclosure({ defaultOpen })
  return (
    <div>
      <button type="button" {...getTriggerProps()}>
        Toggle details
      </button>
      {isOpen && (
        <div {...getPanelProps()} data-panel-id={panelId}>
          Hook panel content
        </div>
      )}
    </div>
  )
}

describe('Disclosure', () => {
  it('wires aria-expanded and aria-controls to a stable generated panel ID in uncontrolled mode', async () => {
    const user = userEvent.setup()
    render(
      <Disclosure>
        <DisclosureTrigger>Show options</DisclosureTrigger>
        <DisclosurePanel>Advanced options body</DisclosurePanel>
      </Disclosure>
    )

    const trigger = screen.getByRole('button', { name: 'Show options' })
    expect(trigger).toHaveAttribute('type', 'button')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    // The closed panel is unmounted, so aria-controls must be omitted rather than dangling.
    expect(trigger).not.toHaveAttribute('aria-controls')
    expect(screen.queryByText('Advanced options body')).not.toBeInTheDocument()

    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const panelId = trigger.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    const panel = document.getElementById(panelId)
    expect(panel).not.toBeNull()
    expect(panel).toHaveTextContent('Advanced options body')

    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).not.toHaveAttribute('aria-controls')
    expect(document.getElementById(panelId)).toBeNull()
  })

  it('supports controlled mode and external expanded overrides for shared panels', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const { rerender } = render(
      <Disclosure open={false} panelId="shared-preview-panel">
        <DisclosureTrigger expanded={false} onClick={() => onSelect('a')}>
          Preview A
        </DisclosureTrigger>
        <DisclosureTrigger expanded={false} onClick={() => onSelect('b')}>
          Preview B
        </DisclosureTrigger>
        <DisclosurePanel>Shared preview content</DisclosurePanel>
      </Disclosure>
    )

    const btnA = screen.getByRole('button', { name: 'Preview A' })
    const btnB = screen.getByRole('button', { name: 'Preview B' })
    expect(btnA).toHaveAttribute('aria-expanded', 'false')
    expect(btnA).not.toHaveAttribute('aria-controls')
    expect(btnB).toHaveAttribute('aria-expanded', 'false')
    expect(btnB).not.toHaveAttribute('aria-controls')

    await user.click(btnA)
    expect(onSelect).toHaveBeenCalledWith('a')

    rerender(
      <Disclosure open panelId="shared-preview-panel">
        <DisclosureTrigger expanded onClick={() => onSelect('a')}>
          Preview A
        </DisclosureTrigger>
        <DisclosureTrigger expanded={false} onClick={() => onSelect('b')}>
          Preview B
        </DisclosureTrigger>
        <DisclosurePanel>Shared preview content</DisclosurePanel>
      </Disclosure>
    )

    expect(btnA).toHaveAttribute('aria-expanded', 'true')
    expect(btnA).toHaveAttribute('aria-controls', 'shared-preview-panel')
    expect(btnB).toHaveAttribute('aria-expanded', 'false')
    expect(btnB).not.toHaveAttribute('aria-controls')
    expect(document.getElementById('shared-preview-panel')).toHaveTextContent('Shared preview content')
  })

  it('exposes useDisclosure helper props for custom disclosure layouts', async () => {
    const user = userEvent.setup()
    render(<HookHarness />)

    const button = screen.getByRole('button', { name: 'Toggle details' })
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).not.toHaveAttribute('aria-controls')

    await user.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    const panelId = button.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    expect(document.getElementById(panelId)).toHaveTextContent('Hook panel content')
  })
})
