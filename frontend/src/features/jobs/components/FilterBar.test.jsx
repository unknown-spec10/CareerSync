import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import FilterBar, { formatSearchCriteria } from './FilterBar'

function installBrowserPopover() {
  const proto = HTMLElement.prototype
  const openPopovers = new WeakSet()

  const hadPopover = 'popover' in proto
  const origPopoverDesc = Object.getOwnPropertyDescriptor(proto, 'popover')
  const origShow = proto.showPopover
  const origHide = proto.hidePopover
  const origToggle = proto.togglePopover

  const dispatchToggle = (el, oldState, newState) => {
    const event = new Event('toggle')
    event.oldState = oldState
    event.newState = newState
    el.dispatchEvent(event)
  }

  Object.defineProperty(proto, 'popover', {
    configurable: true,
    get() {
      return this.getAttribute('popover')
    },
    set(value) {
      if (value == null) this.removeAttribute('popover')
      else this.setAttribute('popover', value)
    },
  })

  proto.showPopover = function showPopover() {
    if (openPopovers.has(this)) return
    openPopovers.add(this)
    dispatchToggle(this, 'closed', 'open')
  }

  proto.hidePopover = function hidePopover() {
    if (!openPopovers.has(this)) return
    openPopovers.delete(this)
    dispatchToggle(this, 'open', 'closed')
  }

  proto.togglePopover = function togglePopover() {
    if (openPopovers.has(this)) {
      this.hidePopover()
      return false
    }
    this.showPopover()
    return true
  }

  const onDocumentClick = (event) => {
    const trigger = event.target?.closest?.('[popovertarget]')
    if (!trigger) return
    const targetId = trigger.getAttribute('popovertarget')
    const target = targetId ? document.getElementById(targetId) : null
    target?.togglePopover?.()
  }

  const onDocumentPointerDown = (event) => {
    for (const el of document.querySelectorAll('[popover="auto"]')) {
      if (!openPopovers.has(el)) continue
      const trigger = el.id
        ? document.querySelector(`[popovertarget="${CSS.escape(el.id)}"]`)
        : null
      if (el.contains(event.target) || trigger?.contains(event.target)) continue
      el.hidePopover()
    }
  }

  document.addEventListener('click', onDocumentClick)
  document.addEventListener('pointerdown', onDocumentPointerDown)

  return () => {
    document.removeEventListener('click', onDocumentClick)
    document.removeEventListener('pointerdown', onDocumentPointerDown)
    if (hadPopover && origPopoverDesc) {
      Object.defineProperty(proto, 'popover', origPopoverDesc)
    } else {
      delete proto.popover
    }
    if (origShow === undefined) delete proto.showPopover
    else proto.showPopover = origShow
    if (origHide === undefined) delete proto.hidePopover
    else proto.hidePopover = origHide
    if (origToggle === undefined) delete proto.togglePopover
    else proto.togglePopover = origToggle
  }
}

const DEFAULT_PROPS = {
  filters: { q: '', location: '', work_type: '', sort: 'recent', saved_only: false },
  updateFilter: vi.fn(),
  resetFilters: vi.fn(),
  activeFilterCount: 0,
  showApplicantFeatures: true,
  isStudent: true,
  savedSearches: [
    { id: 10, name: 'Remote React', q: 'React', location: '', work_type: 'remote', alerts_enabled: true },
  ],
  onOpenSaveSearch: vi.fn(),
  onApplySavedSearch: vi.fn(),
  onToggleSavedSearchAlerts: vi.fn(),
  onDeleteSavedSearch: vi.fn(),
}

describe('FilterBar — Saved Searches popover accessibility', () => {
  let restorePopover = null

  afterEach(() => {
    restorePopover?.()
    restorePopover = null
  })

  it('omits aria-haspopup="menu", exposes aria-expanded/aria-controls, and restores focus on Escape in fallback mode', async () => {
    const user = userEvent.setup()
    render(<FilterBar {...DEFAULT_PROPS} />)

    const trigger = screen.getByRole('button', { name: 'Saved searches' })
    const panel = screen.getByTestId('saved-searches-menu')

    expect(trigger).not.toHaveAttribute('aria-haspopup')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveAttribute('aria-controls', panel.id)
    expect(panel).toHaveAttribute('role', 'region')
    expect(panel).toHaveAttribute('aria-label', 'Saved searches')
    expect(panel).toHaveAttribute('hidden')

    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(panel).not.toHaveAttribute('hidden')

    const alertToggle = within(panel).getByRole('button', { name: 'Disable alerts for Remote React' })
    alertToggle.focus()
    expect(alertToggle).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(panel).toHaveAttribute('hidden')
    expect(trigger).toHaveFocus()

    // Reopen and click outside -> closes without pulling focus back to the trigger
    await user.click(trigger)
    const searchInput = screen.getByLabelText('Keyword search')
    await user.click(searchInput)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(panel).toHaveAttribute('hidden')
    expect(searchInput).toHaveFocus()
  })

  it('wires native popover="auto" and restores focus to Saved searches trigger on Escape', async () => {
    restorePopover = installBrowserPopover()
    const user = userEvent.setup()
    render(<FilterBar {...DEFAULT_PROPS} />)

    const trigger = screen.getByRole('button', { name: 'Saved searches' })
    const panel = screen.getByTestId('saved-searches-menu')

    expect(trigger).not.toHaveAttribute('aria-haspopup')
    expect(trigger).toHaveAttribute('popovertarget', panel.id)
    expect(trigger).toHaveAttribute('aria-controls', panel.id)
    expect(panel).toHaveAttribute('popover', 'auto')
    expect(panel).toHaveAttribute('role', 'region')

    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    const deleteBtn = within(panel).getByRole('button', { name: 'Delete saved search Remote React', hidden: true })
    deleteBtn.focus()
    expect(deleteBtn).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()
  })

  it('preserves explicit aria-controls on both All Matches and Saved tabs', () => {
    render(<FilterBar {...DEFAULT_PROPS} resultsPanelId="jobs-results-panel" />)

    const allTab = screen.getByRole('tab', { name: 'All Matches' })
    const savedTab = screen.getByRole('tab', { name: /Saved/i })

    expect(allTab).toHaveAttribute('aria-selected', 'true')
    expect(allTab).toHaveAttribute('aria-controls', 'jobs-results-panel')
    expect(savedTab).toHaveAttribute('aria-selected', 'false')
    expect(savedTab).toHaveAttribute('aria-controls', 'jobs-results-panel')
  })

  it('formats experience tiers and company names in Saved Searches popover instead of All open roles', async () => {
    const user = userEvent.setup()
    render(
      <FilterBar
        {...DEFAULT_PROPS}
        savedSearches={[
          {
            id: 1,
            name: 'Tier Only',
            q: '',
            location: '',
            work_type: '',
            experience_tiers: ['intern', 'fresher'],
            company_id: null,
            company_name: null,
            alerts_enabled: true,
          },
          {
            id: 2,
            name: 'Company Only',
            q: '',
            location: '',
            work_type: '',
            experience_tiers: [],
            company_id: 42,
            company_name: 'Acme Corp',
            alerts_enabled: true,
          },
          {
            id: 3,
            name: 'Empty Search',
            q: '',
            location: '',
            work_type: '',
            experience_tiers: [],
            company_id: null,
            company_name: null,
            alerts_enabled: false,
          },
        ]}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Saved searches' }))
    const panel = screen.getByTestId('saved-searches-menu')
    expect(within(panel).getByText('Intern, Fresher')).toBeInTheDocument()
    expect(within(panel).getByText('Acme Corp')).toBeInTheDocument()
    expect(within(panel).getByText('All open roles')).toBeInTheDocument()

    expect(
      formatSearchCriteria({
        q: 'React',
        location: 'Bengaluru',
        work_type: 'remote',
        experience_tiers: ['intern', 'early_career'],
        company_name: 'Acme Corp',
      })
    ).toBe('"React" · Bengaluru · remote · Intern, Early Career · Acme Corp')
  })
})
