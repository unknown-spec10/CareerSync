import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render } from '@testing-library/react'

const capturedOptions = []

vi.mock('monaco-editor/editor/editor.worker?worker', () => ({
  default: class MockWorker {},
}))

vi.mock('monaco-editor', () => ({
  editor: { defineTheme: vi.fn() },
}))

vi.mock('@monaco-editor/react', () => ({
  default: function MockEditor({ options }) {
    capturedOptions.push(options)
    return <div data-testid="monaco-viewer-mock" aria-label={options?.ariaLabel} />
  },
  loader: { config: vi.fn() },
}))

import DebriefCodeViewer from './DebriefCodeViewer'

beforeEach(() => {
  capturedOptions.length = 0
})

describe('DebriefCodeViewer ariaLabel and memoized options', () => {
  it('merges the default ariaLabel into read-only Monaco options', () => {
    render(<DebriefCodeViewer language="python" code="print(1)" />)

    expect(capturedOptions).toHaveLength(1)
    expect(capturedOptions[0]).toMatchObject({
      readOnly: true,
      domReadOnly: true,
      renderLineHighlight: 'none',
      ariaLabel: 'Read-only code viewer',
    })
  })

  it('passes custom ariaLabel and keeps options referentially stable until ariaLabel changes', () => {
    const { rerender } = render(
      <DebriefCodeViewer
        language="python"
        code="print(1)"
        ariaLabel="Your submission (Python), read-only"
      />
    )

    expect(capturedOptions).toHaveLength(1)
    expect(capturedOptions[0].ariaLabel).toBe('Your submission (Python), read-only')

    // Re-rendering with new code but identical ariaLabel reuses the exact options object.
    rerender(
      <DebriefCodeViewer
        language="python"
        code="print(2)"
        ariaLabel="Your submission (Python), read-only"
      />
    )
    expect(capturedOptions).toHaveLength(2)
    expect(capturedOptions[1]).toBe(capturedOptions[0])

    // Changing ariaLabel produces a new memoized options object with the updated label.
    rerender(
      <DebriefCodeViewer
        language="cpp"
        code="int main() {}"
        ariaLabel="Optimal reference (C++), read-only"
      />
    )
    expect(capturedOptions).toHaveLength(3)
    expect(capturedOptions[2]).not.toBe(capturedOptions[1])
    expect(capturedOptions[2].ariaLabel).toBe('Optimal reference (C++), read-only')
  })
})
