import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RadioCardGroup, { RadioCard } from './RadioCardGroup'

function DemoRadioGroup({ initial = 'first', groupDisabled = false, disabledValues = [] }) {
  const [selected, setSelected] = useState(initial)
  const options = [
    { value: 'first', title: 'First option' },
    { value: 'second', title: 'Second option' },
    { value: 'third', title: 'Third option' },
  ]

  return (
    <div>
      <button type="button">Before</button>
      <RadioCardGroup
        label="Demo choices"
        value={selected}
        onChange={setSelected}
        disabled={groupDisabled}
      >
        {options.map((opt) => (
          <RadioCard
            key={opt.value}
            value={opt.value}
            disabled={disabledValues.includes(opt.value)}
          >
            <span>{opt.title}</span>
          </RadioCard>
        ))}
      </RadioCardGroup>
      <button type="button">After</button>
    </div>
  )
}

describe('RadioCardGroup', () => {
  it('renders native radio inputs inside a fieldset with an accessible legend', () => {
    render(<DemoRadioGroup />)

    const group = screen.getByRole('group', { name: 'Demo choices' })
    expect(group.tagName).toBe('FIELDSET')

    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(3)
    const sharedName = radios[0].getAttribute('name')
    expect(sharedName).toBeTruthy()
    for (const radio of radios) {
      expect(radio.tagName).toBe('INPUT')
      expect(radio).toHaveAttribute('type', 'radio')
      expect(radio).toHaveAttribute('name', sharedName)
      expect(radio.closest('label')).toHaveClass('has-[:focus-visible]:ring-2')
    }

    expect(screen.getByRole('radio', { name: 'First option' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Second option' })).not.toBeChecked()
  })

  it('supports arrow-key navigation and skips disabled options', async () => {
    const user = userEvent.setup()
    render(<DemoRadioGroup initial="first" disabledValues={['second']} />)

    const first = screen.getByRole('radio', { name: 'First option' })
    const second = screen.getByRole('radio', { name: 'Second option' })
    const third = screen.getByRole('radio', { name: 'Third option' })

    expect(second).toBeDisabled()

    first.focus()
    await user.keyboard('{ArrowDown}')
    expect(third).toHaveFocus()
    expect(third).toBeChecked()
    expect(second).not.toBeChecked()

    await user.keyboard('{ArrowRight}')
    expect(first).toHaveFocus()
    expect(first).toBeChecked()

    await user.keyboard('{ArrowLeft}')
    expect(third).toHaveFocus()
    expect(third).toBeChecked()

    await user.keyboard('{ArrowUp}')
    expect(first).toHaveFocus()
    expect(first).toBeChecked()
  })

  it('enters on the checked radio and exits the group on the next Tab press', async () => {
    const user = userEvent.setup()
    render(<DemoRadioGroup initial="second" />)

    const before = screen.getByRole('button', { name: 'Before' })
    const second = screen.getByRole('radio', { name: 'Second option' })
    const after = screen.getByRole('button', { name: 'After' })

    before.focus()
    await user.tab()
    expect(second).toHaveFocus()

    await user.tab()
    expect(after).toHaveFocus()
  })

  it('disables all radio inputs when group disabled is true', async () => {
    const user = userEvent.setup()
    render(<DemoRadioGroup initial="first" groupDisabled />)

    const first = screen.getByRole('radio', { name: 'First option' })
    const second = screen.getByRole('radio', { name: 'Second option' })

    expect(first).toBeDisabled()
    expect(second).toBeDisabled()

    await user.click(second)
    expect(first).toBeChecked()
    expect(second).not.toBeChecked()
  })
})
