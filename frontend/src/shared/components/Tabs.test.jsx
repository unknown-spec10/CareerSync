import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Tabs, { Tab, TabList, TabPanel } from './Tabs'

function DemoTabs({ initial = 'one' }) {
  const [active, setActive] = useState(initial)
  return (
    <Tabs value={active} onChange={setActive} idPrefix="demo">
      <TabList aria-label="Demo tabs">
        <Tab value="one">One</Tab>
        <Tab value="two">Two</Tab>
        <Tab value="three">Three</Tab>
      </TabList>
      <TabPanel value="one">Panel One</TabPanel>
      <TabPanel value="two">Panel Two</TabPanel>
      <TabPanel value="three">Panel Three</TabPanel>
    </Tabs>
  )
}

describe('Tabs', () => {
  it('wires tablist, tab, tabpanel, aria-selected, aria-controls, aria-labelledby, and roving tabIndex', () => {
    render(<DemoTabs />)

    expect(
      screen.getByRole('tablist', { name: 'Demo tabs' }),
    ).toBeInTheDocument()

    const tabOne = screen.getByRole('tab', { name: 'One' })
    const tabTwo = screen.getByRole('tab', { name: 'Two' })
    const tabThree = screen.getByRole('tab', { name: 'Three' })

    expect(tabOne).toHaveAttribute('aria-selected', 'true')
    expect(tabOne).toHaveAttribute('tabindex', '0')
    expect(tabOne).toHaveAttribute('aria-controls', 'demo-one-panel')
    expect(tabTwo).toHaveAttribute('aria-selected', 'false')
    expect(tabTwo).toHaveAttribute('tabindex', '-1')
    expect(tabThree).toHaveAttribute('tabindex', '-1')

    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveAttribute('id', 'demo-one-panel')
    expect(panel).toHaveAttribute('aria-labelledby', 'demo-one-tab')
    expect(panel).toHaveTextContent('Panel One')
  })

  it('supports ArrowRight, ArrowLeft, Home, and End keyboard navigation', async () => {
    const user = userEvent.setup()
    render(<DemoTabs />)

    const tabOne = screen.getByRole('tab', { name: 'One' })
    const tabTwo = screen.getByRole('tab', { name: 'Two' })
    const tabThree = screen.getByRole('tab', { name: 'Three' })

    tabOne.focus()
    await user.keyboard('{ArrowRight}')
    expect(tabTwo).toHaveFocus()
    expect(tabTwo).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Panel Two')

    await user.keyboard('{End}')
    expect(tabThree).toHaveFocus()
    expect(tabThree).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Panel Three')

    await user.keyboard('{ArrowRight}')
    expect(tabOne).toHaveFocus()
    expect(tabOne).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{ArrowLeft}')
    expect(tabThree).toHaveFocus()
    expect(tabThree).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{Home}')
    expect(tabOne).toHaveFocus()
    expect(tabOne).toHaveAttribute('aria-selected', 'true')
  })
})
