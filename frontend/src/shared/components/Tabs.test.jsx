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

    expect(screen.getByRole('tablist', { name: 'Demo tabs' })).toBeInTheDocument()

    const tabOne = screen.getByRole('tab', { name: 'One' })
    const tabTwo = screen.getByRole('tab', { name: 'Two' })
    const tabThree = screen.getByRole('tab', { name: 'Three' })

    expect(tabOne).toHaveAttribute('aria-selected', 'true')
    expect(tabOne).toHaveAttribute('tabindex', '0')
    expect(tabOne).toHaveAttribute('aria-controls', 'demo-one-panel')
    expect(tabTwo).toHaveAttribute('aria-selected', 'false')
    expect(tabTwo).toHaveAttribute('tabindex', '-1')
    expect(tabTwo).not.toHaveAttribute('aria-controls')
    expect(tabThree).toHaveAttribute('aria-selected', 'false')
    expect(tabThree).toHaveAttribute('tabindex', '-1')
    expect(tabThree).not.toHaveAttribute('aria-controls')

    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveAttribute('id', 'demo-one-panel')
    expect(panel).toHaveAttribute('aria-labelledby', 'demo-one-tab')
    expect(panel).toHaveTextContent('Panel One')
  })

  it('moves aria-controls to the newly active tab on click and omits it on inactive tabs', async () => {
    const user = userEvent.setup()
    render(<DemoTabs />)

    const tabOne = screen.getByRole('tab', { name: 'One' })
    const tabTwo = screen.getByRole('tab', { name: 'Two' })
    const tabThree = screen.getByRole('tab', { name: 'Three' })

    await user.click(tabTwo)
    expect(tabOne).not.toHaveAttribute('aria-controls')
    expect(tabTwo).toHaveAttribute('aria-controls', 'demo-two-panel')
    expect(tabThree).not.toHaveAttribute('aria-controls')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'demo-two-panel')

    await user.click(tabThree)
    expect(tabOne).not.toHaveAttribute('aria-controls')
    expect(tabTwo).not.toHaveAttribute('aria-controls')
    expect(tabThree).toHaveAttribute('aria-controls', 'demo-three-panel')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'demo-three-panel')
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
    expect(tabTwo).toHaveAttribute('aria-controls', 'demo-two-panel')
    expect(tabOne).not.toHaveAttribute('aria-controls')
    expect(tabThree).not.toHaveAttribute('aria-controls')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Panel Two')

    await user.keyboard('{End}')
    expect(tabThree).toHaveFocus()
    expect(tabThree).toHaveAttribute('aria-selected', 'true')
    expect(tabThree).toHaveAttribute('aria-controls', 'demo-three-panel')
    expect(tabOne).not.toHaveAttribute('aria-controls')
    expect(tabTwo).not.toHaveAttribute('aria-controls')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Panel Three')

    await user.keyboard('{ArrowRight}')
    expect(tabOne).toHaveFocus()
    expect(tabOne).toHaveAttribute('aria-selected', 'true')
    expect(tabOne).toHaveAttribute('aria-controls', 'demo-one-panel')
    expect(tabTwo).not.toHaveAttribute('aria-controls')
    expect(tabThree).not.toHaveAttribute('aria-controls')

    await user.keyboard('{ArrowLeft}')
    expect(tabThree).toHaveFocus()
    expect(tabThree).toHaveAttribute('aria-selected', 'true')
    expect(tabThree).toHaveAttribute('aria-controls', 'demo-three-panel')
    expect(tabOne).not.toHaveAttribute('aria-controls')

    await user.keyboard('{Home}')
    expect(tabOne).toHaveFocus()
    expect(tabOne).toHaveAttribute('aria-selected', 'true')
    expect(tabOne).toHaveAttribute('aria-controls', 'demo-one-panel')
    expect(tabThree).not.toHaveAttribute('aria-controls')
  })

  it('always renders explicit controls props on active and inactive tabs and allows null suppression', () => {
    render(
      <Tabs value="all" onChange={() => {}} idPrefix="filter">
        <TabList aria-label="Filter tabs">
          <Tab value="all" controls="shared-results-panel">
            All
          </Tab>
          <Tab value="saved" controls="shared-results-panel">
            Saved
          </Tab>
          <Tab value="collapsed" selected controls={null}>
            Collapsed
          </Tab>
        </TabList>
      </Tabs>
    )

    expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute(
      'aria-controls',
      'shared-results-panel'
    )
    expect(screen.getByRole('tab', { name: 'Saved' })).toHaveAttribute(
      'aria-controls',
      'shared-results-panel'
    )
    const collapsedTab = screen.getByRole('tab', { name: 'Collapsed' })
    expect(collapsedTab).toHaveAttribute('aria-selected', 'true')
    expect(collapsedTab).not.toHaveAttribute('aria-controls')
  })
})
