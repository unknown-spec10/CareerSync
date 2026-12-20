import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const codeViewerSpy = vi.fn(({ language, code, ariaLabel }) => (
  <div
    data-testid="mock-code-viewer"
    data-language={language}
    data-aria-label={ariaLabel}
  >
    {code}
  </div>
))

const whiteboardViewerSpy = vi.fn(({ sceneJson, describedById, className }) => (
  <div
    data-testid="mock-whiteboard-viewer"
    aria-describedby={describedById || undefined}
    className={className}
  >
    {sceneJson}
  </div>
))

vi.mock('./DebriefCodeViewer', () => ({
  default: (props) => codeViewerSpy(props),
}))

vi.mock('./DebriefWhiteboardViewer', () => ({
  default: (props) => whiteboardViewerSpy(props),
}))

import Debrief from './Debrief'
import { buildDebriefMarkdown } from '../utils/debriefExport'
import { expectSequentialHeadings } from '../../../test/headingOrder'

beforeEach(() => {
  vi.clearAllMocks()
})

const debrief = {
  session_id: 'sess-1',
  status: 'READY',
  language: 'python',
  final_code: 'class RateLimiter:\n    def allow(self, user_id):\n        return True\n',
  transcript: [
    { role: 'interviewer', ts: '01:12', text: 'Walk me through your **rate limiter** design.' },
    { role: 'candidate', ts: '02:05', text: 'I will use a sliding window counter in Redis.' },
    { role: 'interviewer', ts: '03:15', text: 'Can you explain the worst-case eviction complexity?' },
  ],
  executive_summary: 'Solid sliding-window formulation.',
  rubric: {
    problem_solving: { score: 4, max: 5, summary: 'Sound approach.' },
    code_quality: { score: 3.5, max: 5, summary: 'Clean structure.' },
    communication: { score: 5, max: 5, summary: 'Clear explanations.' },
    ai_collaboration: { score: 2, max: 5, summary: 'Pasted without verifying.' },
  },
  key_moments: [
    { id: 'm1', timestamp: '03:12', headline: 'Pasted the eviction helper', code_diff: '- old\n+ new', note: 'Could not explain worst case.' },
  ],
  study_plan: [{ title: 'Verify AI snippets', detail: 'State complexity first.' }],
}

describe('Debrief', () => {
  it('renders rubric cards, key moments and study plan', () => {
    render(<Debrief title="Rate Limiter" debrief={debrief} onNewMock={vi.fn()} />)
    expect(screen.getByText('Rate Limiter')).toBeInTheDocument()
    expect(screen.getByText('Solid sliding-window formulation.')).toBeInTheDocument()
    expect(screen.getByText('Problem Solving')).toBeInTheDocument()
    // Score renders as `4.0` + muted ` / 5` in nested spans, so match the
    // direct text node rather than the combined string.
    expect(screen.getByText('4.0')).toBeInTheDocument()
    // Overall hero score: mean(4/5, 3.5/5, 5/5, 2/5) = 72.5% rounds to 73%.
    expect(screen.getByText('73%')).toBeInTheDocument()
    expect(screen.getByText('Overall score')).toBeInTheDocument()
    // The weakest rubric (AI Collaboration, 2/5) is flagged.
    expect(screen.getByText(/Weakest area/)).toBeInTheDocument()
    expect(screen.getByText('AI Collaboration')).toBeInTheDocument()
    expect(screen.getByText('Pasted the eviction helper')).toBeInTheDocument()
    expect(screen.getByText(/Verify AI snippets/)).toBeInTheDocument()
  })

  it('renders header actions when provided (learning path / AI Guru)', () => {
    render(
      <Debrief title="T" debrief={debrief} onNewMock={vi.fn()} topActions={<button type="button">Create Learning Path</button>} />
    )
    expect(screen.getByRole('button', { name: 'Create Learning Path' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start new mock' })).toBeInTheDocument()
  })

  it('renders a discussion debrief with its own rubric and the role context', () => {
    render(
      <Debrief
        title="Design a RAG Pipeline"
        mode="discussion"
        role={{ source: 'job', title: 'ML / AI Engineer', company: 'Acme', skills: [] }}
        onNewMock={vi.fn()}
        debrief={{
          session_id: 'sess-2',
          status: 'READY',
          executive_summary: 'Clear architecture, weak evaluation plan.',
          rubric: {
            problem_framing: { score: 4, max: 5, summary: 'Scoped it well.' },
            architecture_depth: { score: 3, max: 5, summary: 'Surface level on indexing.' },
            tradeoffs_edge_cases: { score: 3, max: 5, summary: 'Named cost but not failure modes.' },
            communication: { score: 5, max: 5, summary: 'Very clear.' },
          },
          key_moments: [],
          study_plan: [{ title: 'Evaluation', detail: 'Design an offline eval set.' }],
        }}
      />
    )

    expect(screen.getByText('Problem Framing')).toBeInTheDocument()
    expect(screen.getByText('Architecture & Domain Depth')).toBeInTheDocument()
    expect(screen.getByText('Trade-offs & Edge Cases')).toBeInTheDocument()
    // The coding-only rubric never appears in a discussion report.
    expect(screen.queryByText('Code Quality')).not.toBeInTheDocument()
    expect(screen.queryByText('AI Collaboration')).not.toBeInTheDocument()
    expect(screen.getByText(/ML \/ AI Engineer · Acme — System design & discussion/)).toBeInTheDocument()
  })

  it('keeps reader labels for an older debrief whose keys are outside the mode list', () => {
    render(
      <Debrief
        title="Legacy"
        debrief={{ ...debrief, rubric: { legacy_key: { score: 4, max: 5, summary: 'Old shape.' } } }}
        onNewMock={vi.fn()}
      />
    )
    expect(screen.getByText('Legacy Key')).toBeInTheDocument()
    expect(screen.getByText('80%')).toBeInTheDocument()
  })

  it('switches between Overview, Transcript (with search and key moment jump), and Submitted code', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    render(<Debrief title="Rate Limiter" debrief={debrief} onNewMock={vi.fn()} />)

    // Monaco viewer is NOT loaded on initial paint.
    expect(codeViewerSpy).not.toHaveBeenCalled()

    // Activating the key moment timestamp via keyboard jumps to Transcript,
    // highlights the closest turn (03:15), and moves focus onto the turn card.
    const jumpButton = screen.getByRole('button', { name: 'Jump to transcript at 03:12' })
    jumpButton.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('tab', { name: 'Transcript' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Session transcript')).toBeInTheDocument()
    expect(screen.getByText('3 turns')).toBeInTheDocument()
    expect(screen.getByText('Key moment')).toBeInTheDocument()
    const targetTurnText = screen.getByText(/worst-case eviction complexity/i)
    const targetTurnCard = targetTurnText.closest('[tabindex="-1"]')
    expect(targetTurnCard).toBeInTheDocument()
    expect(document.activeElement).toBe(targetTurnCard)

    // Filter transcript by keyword so the target turn is hidden.
    await user.type(screen.getByLabelText('Filter transcript'), 'Redis')
    expect(screen.getByText('1 matching')).toBeInTheDocument()
    expect(screen.getByText(/sliding window counter in Redis/i)).toBeInTheDocument()
    expect(screen.queryByText(/eviction complexity/i)).not.toBeInTheDocument()

    // Return to Overview and jump to the same key moment again: the active
    // search filter is cleared and focus moves back onto the target turn card.
    await user.click(screen.getByRole('tab', { name: 'Overview' }))
    const repeatJumpButton = screen.getByRole('button', { name: 'Jump to transcript at 03:12' })
    repeatJumpButton.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('tab', { name: 'Transcript' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByLabelText('Filter transcript')).toHaveValue('')
    expect(screen.getByText('3 turns')).toBeInTheDocument()
    const refocusedTurnCard = screen.getByText(/worst-case eviction complexity/i).closest('[tabindex="-1"]')
    expect(refocusedTurnCard).toBeInTheDocument()
    expect(document.activeElement).toBe(refocusedTurnCard)

    // Switch to Submitted code tab — lazy code viewer renders and Copy code works.
    await user.click(screen.getByRole('tab', { name: 'Submitted code' }))
    const submittedViewer = await screen.findByTestId('mock-code-viewer')
    expect(submittedViewer).toHaveAttribute('data-language', 'python')
    expect(submittedViewer).toHaveAttribute('data-aria-label', 'Submitted code (Python), read-only')
    expect(codeViewerSpy).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Copy code' }))
    expect(writeText).toHaveBeenCalledWith(debrief.final_code)
    expect(await screen.findByText('Copied')).toBeInTheDocument()
  })

  it('shows Design notes in discussion mode without loading the Monaco code viewer', async () => {
    const user = userEvent.setup()
    render(
      <Debrief
        title="Design a RAG Pipeline"
        mode="discussion"
        onNewMock={vi.fn()}
        debrief={{
          ...debrief,
          language: 'notes',
          final_code: 'Requirements:\n- Hybrid retrieval\n- Offline evaluation',
        }}
      />
    )

    expect(screen.queryByRole('tab', { name: 'Submitted code' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Design notes' }))
    expect(screen.getByText(/Hybrid retrieval/)).toBeInTheDocument()
    expect(codeViewerSpy).not.toHaveBeenCalled()
  })

  it('builds a human-readable Markdown report containing rubric, key moments, study plan, code, and transcript', () => {
    const md = buildDebriefMarkdown({
      title: 'Rate Limiter',
      debrief,
      mode: 'coding',
      role: { title: 'Senior Backend Engineer', company: 'Stripe' },
    })
    expect(md).toContain('# Rate Limiter')
    expect(md).toContain('**Overall score:** 73%')
    expect(md).toContain('## Rubric Breakdown')
    expect(md).toContain('### Problem Solving — 4.0 / 5 (80%)')
    expect(md).toContain('## Key Moments')
    expect(md).toContain('[03:12] Pasted the eviction helper')
    expect(md).toContain('## Recommended Study Plan')
    expect(md).toContain('Verify AI snippets')
    expect(md).toContain('## Submitted Code')
    expect(md).toContain('```python')
    expect(md).toContain('class RateLimiter:')
    expect(md).toContain('## Session Transcript')
    expect(md).toContain('### Interviewer (01:12)')
    expect(md).toContain('### You (02:05)')
  })

  it('renders AI Assistant tab with prompt, reply, timestamp, and copied-snippet badge, and exports it to Markdown', async () => {
    const user = userEvent.setup()
    const debriefWithCopilot = {
      ...debrief,
      copilot_log: [
        {
          ts: '02:40',
          prompt: 'How should I evict old timestamps in O(1)?',
          response: 'Keep a `collections.deque` and pop timestamps older than the window.',
          snippet_copied: true,
        },
      ],
    }

    render(<Debrief title="Rate Limiter" debrief={debriefWithCopilot} onNewMock={vi.fn()} />)

    await user.click(screen.getByRole('tab', { name: 'AI Assistant' }))
    expect(screen.getByText('AI Assistant history')).toBeInTheDocument()
    expect(screen.getByText('1 exchange')).toBeInTheDocument()
    expect(screen.getByText('02:40')).toBeInTheDocument()
    expect(screen.getByText('Copied snippet')).toBeInTheDocument()
    expect(screen.getByText('How should I evict old timestamps in O(1)?')).toBeInTheDocument()
    expect(screen.getByText(/collections\.deque/i)).toBeInTheDocument()

    const md = buildDebriefMarkdown({
      title: 'Rate Limiter',
      debrief: debriefWithCopilot,
      mode: 'coding',
    })
    expect(md).toContain('## AI Assistant')
    expect(md).toContain('### Prompt (02:40) — Copied snippet')
    expect(md).toContain('How should I evict old timestamps in O(1)?')
    expect(md).toContain('#### AI Assistant')
    expect(md).toContain('collections.deque')
  })

  it('renders lazy read-only whiteboard alongside Design notes when elements exist and skips it for legacy sessions', async () => {
    const user = userEvent.setup()
    const savedScene = JSON.stringify({
      version: 1,
      elements: [
        { id: 'box1', type: 'rectangle', x: 0, y: 0 },
        { id: 't1', type: 'text', containerId: 'box1', text: 'Ingest API' },
      ],
    })
    const discussionDebrief = {
      ...debrief,
      language: 'notes',
      final_code: 'Requirements:\n- At-least-once delivery',
      whiteboard: {
        scene_json: savedScene,
        summary: 'Components: Ingest API',
        element_count: 2,
      },
    }

    const { unmount } = render(
      <Debrief title="Webhook System" mode="discussion" debrief={discussionDebrief} onNewMock={vi.fn()} />
    )

    // Whiteboard viewer is not loaded on initial Overview tab.
    expect(whiteboardViewerSpy).not.toHaveBeenCalled()

    await user.click(screen.getByRole('tab', { name: 'Design notes' }))
    const viewer = await screen.findByTestId('mock-whiteboard-viewer')
    expect(viewer).toHaveTextContent(savedScene)
    const describedById = viewer.getAttribute('aria-describedby')
    expect(describedById).toBeTruthy()
    const summaryEl = document.getElementById(describedById)
    expect(summaryEl).toBeInTheDocument()
    expect(summaryEl).toHaveTextContent('Components: Ingest API')
    expect(screen.getByText('Diagram text summary')).toBeInTheDocument()
    expect(screen.getByText(/At-least-once delivery/)).toBeInTheDocument()
    expect(codeViewerSpy).not.toHaveBeenCalled()

    const md = buildDebriefMarkdown({
      title: 'Webhook System',
      debrief: discussionDebrief,
      mode: 'discussion',
    })
    expect(md).toContain('## Architecture Whiteboard Summary')
    expect(md).toContain('Components: Ingest API')

    unmount()
    vi.clearAllMocks()

    // Legacy discussion debrief without whiteboard field never loads DebriefWhiteboardViewer.
    render(
      <Debrief
        title="Legacy Design"
        mode="discussion"
        debrief={{ ...debrief, language: 'notes', final_code: 'Legacy text only' }}
        onNewMock={vi.fn()}
      />
    )
    await user.click(screen.getByRole('tab', { name: 'Design notes' }))
    expect(screen.getByText('Legacy text only')).toBeInTheDocument()
    expect(screen.queryByText('Diagram text summary')).not.toBeInTheDocument()
    expect(whiteboardViewerSpy).not.toHaveBeenCalled()
  })

  it('computes a fallback diagram summary when persisted summary is absent or unlabeled', async () => {
    const user = userEvent.setup()
    const labeledScene = JSON.stringify({
      version: 1,
      elements: [
        { id: 'box1', type: 'rectangle', x: 0, y: 0 },
        { id: 't1', type: 'text', containerId: 'box1', text: 'API Gateway' },
        { id: 'box2', type: 'rectangle', x: 200, y: 0 },
        { id: 't2', type: 'text', containerId: 'box2', text: 'Worker Queue' },
        {
          id: 'arr1',
          type: 'arrow',
          x: 100,
          y: 0,
          startBinding: { elementId: 'box1' },
          endBinding: { elementId: 'box2' },
        },
      ],
    })

    const { unmount } = render(
      <Debrief
        title="Event Pipeline"
        mode="discussion"
        debrief={{
          ...debrief,
          language: 'notes',
          final_code: 'Async ingestion',
          whiteboard: {
            scene_json: labeledScene,
            summary: '',
            element_count: 5,
          },
        }}
        onNewMock={vi.fn()}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Design notes' }))
    const viewer = await screen.findByTestId('mock-whiteboard-viewer')
    const describedById = viewer.getAttribute('aria-describedby')
    expect(describedById).toBeTruthy()
    const summaryEl = document.getElementById(describedById)
    expect(summaryEl).toHaveTextContent('Components: API Gateway, Worker Queue')
    expect(summaryEl).toHaveTextContent('API Gateway -> Worker Queue')

    unmount()
    vi.clearAllMocks()

    const unlabeledScene = JSON.stringify({
      version: 1,
      elements: [{ id: 'box1', type: 'rectangle', x: 0, y: 0 }],
    })

    render(
      <Debrief
        title="Sketch Only"
        mode="discussion"
        debrief={{
          ...debrief,
          language: 'notes',
          final_code: 'Rough sketch',
          whiteboard: {
            scene_json: unlabeledScene,
            element_count: 1,
          },
        }}
        onNewMock={vi.fn()}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Design notes' }))
    const unlabeledViewer = await screen.findByTestId('mock-whiteboard-viewer')
    const unlabeledDescribedById = unlabeledViewer.getAttribute('aria-describedby')
    expect(unlabeledDescribedById).toBeTruthy()
    expect(document.getElementById(unlabeledDescribedById)).toHaveTextContent(
      'Unlabeled diagram (1 element)'
    )
  })

  it('supports roving tabIndex, ARIA panel linkage, and Arrow/Home/End navigation across debrief tabs', async () => {
    const user = userEvent.setup()
    render(<Debrief title="Rate Limiter" debrief={debrief} onNewMock={vi.fn()} />)

    expect(screen.getByRole('tablist', { name: 'Debrief sections' })).toBeInTheDocument()

    const overviewTab = screen.getByRole('tab', { name: 'Overview' })
    const transcriptTab = screen.getByRole('tab', { name: 'Transcript' })
    const codeTab = screen.getByRole('tab', { name: 'Submitted code' })
    const copilotTab = screen.getByRole('tab', { name: 'AI Assistant' })

    expect(overviewTab).toHaveAttribute('aria-selected', 'true')
    expect(overviewTab).toHaveAttribute('tabindex', '0')
    expect(overviewTab).toHaveAttribute('aria-controls', 'debrief-overview-panel')
    expect(transcriptTab).toHaveAttribute('tabindex', '-1')
    expect(codeTab).toHaveAttribute('tabindex', '-1')
    expect(copilotTab).toHaveAttribute('tabindex', '-1')

    const initialPanel = screen.getByRole('tabpanel')
    expect(initialPanel).toHaveAttribute('id', 'debrief-overview-panel')
    expect(initialPanel).toHaveAttribute('aria-labelledby', overviewTab.getAttribute('id'))

    overviewTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(transcriptTab).toHaveFocus()
    expect(transcriptTab).toHaveAttribute('aria-selected', 'true')
    expect(transcriptTab).toHaveAttribute('tabindex', '0')
    expect(overviewTab).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'debrief-transcript-panel')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', transcriptTab.getAttribute('id'))

    await user.keyboard('{End}')
    expect(copilotTab).toHaveFocus()
    expect(copilotTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'debrief-copilot-panel')

    await user.keyboard('{ArrowLeft}')
    expect(codeTab).toHaveFocus()
    expect(codeTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'debrief-code-panel')

    await user.keyboard('{Home}')
    expect(overviewTab).toHaveFocus()
    expect(overviewTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('id', 'debrief-overview-panel')
  })

  it('renders and exports a behavioral STAR debrief with Story notes and four STAR categories', async () => {
    const user = userEvent.setup()
    const behavioralDebrief = {
      session_id: 'sess-beh-1',
      status: 'READY',
      language: 'notes',
      final_code: 'Situation: Q3 roadmap conflict.\nAction: Ran trade-off review.\nResult: Shipped on time.',
      transcript: [
        { role: 'interviewer', ts: '00:45', text: 'Tell me about the conflict.' },
        { role: 'candidate', ts: '02:10', text: 'I aligned both leads around customer retention metrics.' },
      ],
      executive_summary: 'Clear STAR arc with measurable business impact.',
      rubric: {
        story_structure_star: { score: 4.5, max: 5, summary: 'Concise Situation, Task, Action, Result.' },
        ownership_impact: { score: 4.0, max: 5, summary: 'Clear individual decisions and metrics.' },
        reflection_growth: { score: 3.5, max: 5, summary: 'Named one concrete follow-up habit.' },
        communication: { score: 5.0, max: 5, summary: 'Direct and easy to follow.' },
      },
      key_moments: [
        { id: 'm1', timestamp: '02:10', headline: 'Anchored on retention metrics', code_diff: '', note: 'Resolved stalemate.' },
      ],
      study_plan: [{ title: 'Deepen reflection', detail: 'State what you would change earlier.' }],
    }

    render(
      <Debrief
        title="Resolve a Cross-Functional Roadmap Conflict"
        mode="behavioral"
        role={{ source: 'manual', title: 'Product Manager', company: null, skills: [] }}
        debrief={behavioralDebrief}
        onNewMock={vi.fn()}
      />
    )

    expect(screen.getByText('STAR Story Structure')).toBeInTheDocument()
    expect(screen.getByText('Ownership & Impact')).toBeInTheDocument()
    expect(screen.getByText('Reflection & Growth')).toBeInTheDocument()
    expect(screen.getByText('Communication')).toBeInTheDocument()
    expect(screen.queryByText('Code Quality')).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'AI Assistant' })).not.toBeInTheDocument()
    expect(screen.getByText(/Product Manager — Behavioral \(STAR\)/)).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Story notes' }))
    expect(screen.getByText(/Q3 roadmap conflict/)).toBeInTheDocument()
    expect(codeViewerSpy).not.toHaveBeenCalled()
    expect(whiteboardViewerSpy).not.toHaveBeenCalled()

    const md = buildDebriefMarkdown({
      title: 'Resolve a Cross-Functional Roadmap Conflict',
      debrief: behavioralDebrief,
      mode: 'behavioral',
      role: { title: 'Product Manager' },
    })
    expect(md).toContain('- **Interview type:** Behavioral (STAR)')
    expect(md).not.toContain('- **Language:**')
    expect(md).toContain('### STAR Story Structure — 4.5 / 5 (90%)')
    expect(md).toContain('### Ownership & Impact — 4.0 / 5 (80%)')
    expect(md).toContain('### Reflection & Growth — 3.5 / 5 (70%)')
    expect(md).toContain('## Story Notes')
    expect(md).toContain('Situation: Q3 roadmap conflict.')
    expect(md).not.toContain('## AI Assistant')
  })

  it('renders Reference solution tab for coding debriefs with language switching, side-by-side compare, copy, and Markdown export', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const debriefWithRef = {
      ...debrief,
      language: 'javascript',
      final_code: 'class RateLimiter { allow() { return true; } }\n',
      reference_solution: {
        time_complexity: 'O(1) amortized',
        space_complexity: 'O(C * L)',
        summary: 'Maintain a per-client queue of admitted timestamps and pop expired entries.',
        edge_cases: 'Rejected requests are never stored.',
        guide_markdown: '## Approach & Intuition\nUse a per-client deque to evict old entries.\n\n### Complexity Analysis\nO(1) amortized per request.',
        code: {
          python: 'class RateLimiter:\n    def allow(self, client_id, ts):\n        return True\n',
          javascript: 'class RateLimiter {\n  allow(clientId, ts) { return true; }\n}\n',
          cpp: 'class RateLimiter { public: bool allow(const std::string&, long long) { return true; } };\n',
        },
      },
    }

    const { container } = render(<Debrief title="Rate Limiter" debrief={debriefWithRef} onNewMock={vi.fn()} />)

    await user.click(screen.getByRole('tab', { name: 'Reference solution' }))
    expect(screen.getByText('Time: O(1) amortized')).toBeInTheDocument()
    expect(screen.getByText('Space: O(C * L)')).toBeInTheDocument()
    expect(screen.getByText(/Rejected requests are never stored/)).toBeInTheDocument()
    expect(screen.getByText(/Use a per-client deque/)).toBeInTheDocument()

    // Defaults to session language (JavaScript) and Side-by-side mode (2 viewers).
    expect(screen.getByRole('button', { name: 'JavaScript' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('heading', { level: 3, name: 'Your submission (JavaScript)' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Optimal reference (JavaScript)' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Approach & Intuition' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 4, name: 'Complexity Analysis' })).toBeInTheDocument()
    expectSequentialHeadings(container)

    const initialViewers = await screen.findAllByTestId('mock-code-viewer')
    expect(initialViewers).toHaveLength(2)
    expect(initialViewers[0]).toHaveAttribute('data-aria-label', 'Your submission (JavaScript), read-only')
    expect(initialViewers[1]).toHaveAttribute('data-aria-label', 'Optimal reference (JavaScript), read-only')

    // Switch reference language to C++ — submission pane stays JavaScript, reference switches to C++.
    await user.click(screen.getByRole('button', { name: 'C++' }))
    expect(screen.getByRole('button', { name: 'C++' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('heading', { level: 3, name: 'Optimal reference (C++)' })).toBeInTheDocument()
    const viewers = screen.getAllByTestId('mock-code-viewer')
    expect(viewers[0]).toHaveAttribute('data-language', 'javascript')
    expect(viewers[0]).toHaveAttribute('data-aria-label', 'Your submission (JavaScript), read-only')
    expect(viewers[1]).toHaveAttribute('data-language', 'cpp')
    expect(viewers[1]).toHaveAttribute('data-aria-label', 'Optimal reference (C++), read-only')

    // Copy reference copies the currently selected language (C++).
    await user.click(screen.getByRole('button', { name: 'Copy reference' }))
    expect(writeText).toHaveBeenCalledWith(debriefWithRef.reference_solution.code.cpp)
    expect(await screen.findByText('Copied')).toBeInTheDocument()

    // Toggle to Reference only hides submission pane.
    await user.click(screen.getByRole('button', { name: 'Reference only' }))
    expect(screen.queryByText('Your submission (JavaScript)')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('mock-code-viewer')).toHaveLength(1)

    // Markdown export includes Reference Solution in session language (JavaScript).
    const md = buildDebriefMarkdown({
      title: 'Rate Limiter',
      debrief: debriefWithRef,
      mode: 'coding',
    })
    expect(md).toContain('## Reference Solution')
    expect(md).toContain('- **Time complexity:** O(1) amortized')
    expect(md).toContain('- **Space complexity:** O(C * L)')
    expect(md).toContain('### Optimal Implementation (JavaScript)')
    expect(md).toContain('```javascript')
    expect(md).toContain('allow(clientId, ts)')
    expect(md).toContain('**Key edge cases:** Rejected requests are never stored.')

    // Markdown export degrades cleanly when reference_solution is absent.
    const mdWithoutRef = buildDebriefMarkdown({
      title: 'Rate Limiter',
      debrief,
      mode: 'coding',
    })
    expect(mdWithoutRef).not.toContain('## Reference Solution')
    expect(mdWithoutRef).not.toContain('## Model Architecture')
  })

  it('never renders or exports reference solutions for behavioral debriefs', () => {
    const leakedBehavioral = {
      session_id: 'sess-beh-ref',
      status: 'READY',
      language: 'notes',
      final_code: 'Situation: Turnaround.',
      executive_summary: 'Good story.',
      rubric: {
        story_structure_star: { score: 4, max: 5, summary: 'Clear.' },
        ownership_impact: { score: 4, max: 5, summary: 'Owned.' },
        reflection_growth: { score: 3, max: 5, summary: 'Learned.' },
        communication: { score: 4, max: 5, summary: 'Good.' },
      },
      reference_solution: {
        summary: 'LEAKED BEHAVIORAL SUMMARY',
        guide_markdown: 'LEAKED BEHAVIORAL GUIDE',
        code: { python: 'print("LEAKED BEHAVIORAL CODE")' },
      },
    }
    render(
      <Debrief
        title="Resolve a Conflict"
        mode="behavioral"
        role={{ source: 'manual', title: 'Product Manager', company: null, skills: [] }}
        debrief={leakedBehavioral}
        onNewMock={vi.fn()}
      />
    )

    expect(screen.queryByRole('tab', { name: /reference|model architecture/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/LEAKED BEHAVIORAL/)).not.toBeInTheDocument()
    const md = buildDebriefMarkdown({
      title: 'Resolve a Conflict',
      mode: 'behavioral',
      debrief: leakedBehavioral,
    })
    expect(md).not.toContain('LEAKED BEHAVIORAL')
    expect(md).not.toContain('## Reference Solution')
    expect(md).not.toContain('## Model Architecture')
  })

  it('renders Model architecture tab in discussion mode alongside scratchpad notes and exports to Markdown', async () => {
    const user = userEvent.setup()
    const discussionWithRef = {
      ...debrief,
      language: 'notes',
      final_code: 'My notes:\n- Outbox pattern\n- Per-endpoint circuit breaker',
      reference_solution: {
        time_complexity: null,
        space_complexity: null,
        summary: 'Decouple ingestion from delivery with a durable log and per-endpoint isolation.',
        edge_cases: null,
        guide_markdown: '## Architecture Overview\nSign every webhook with HMAC-SHA256.\n\n### Retry Backoff\nUse exponential backoff with jitter.',
        code: {},
      },
    }

    const { container } = render(
      <Debrief
        title="Design a Reliable Webhook Delivery System"
        mode="discussion"
        debrief={discussionWithRef}
        onNewMock={vi.fn()}
      />
    )

    expect(screen.queryByRole('tab', { name: 'Reference solution' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Model architecture' }))
    expect(screen.getByRole('heading', { level: 3, name: 'Your scratchpad notes' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Architecture Overview' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 4, name: 'Retry Backoff' })).toBeInTheDocument()
    expectSequentialHeadings(container)
    expect(screen.getByText(/Outbox pattern/)).toBeInTheDocument()
    expect(screen.getByText(/Sign every webhook with HMAC-SHA256/)).toBeInTheDocument()
    expect(codeViewerSpy).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Guide only' }))
    expect(screen.queryByText('Your scratchpad notes')).not.toBeInTheDocument()

    const md = buildDebriefMarkdown({
      title: 'Design a Reliable Webhook Delivery System',
      debrief: discussionWithRef,
      mode: 'discussion',
    })
    expect(md).toContain('## Model Architecture')
    expect(md).toContain('Sign every webhook with HMAC-SHA256.')
    expect(md).not.toContain('## Reference Solution')
  })

  it('defaults whiteboard-only discussion sessions to side-by-side comparison with collapsible diagram summary', async () => {
    const user = userEvent.setup()
    const whiteboardScene = JSON.stringify({
      version: 1,
      elements: [
        { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 120, height: 60 },
        { id: 't1', type: 'text', x: 10, y: 20, text: 'API Gateway', containerId: 'r1' },
      ],
    })
    const whiteboardOnlyDiscussion = {
      ...debrief,
      session_id: 'sess-wb-only',
      language: 'notes',
      final_code: '',
      whiteboard: {
        scene_json: whiteboardScene,
        summary: 'API Gateway -> Durable Log -> Delivery Workers',
        element_count: 2,
      },
      reference_solution: {
        time_complexity: null,
        space_complexity: null,
        summary: 'Decouple ingestion from delivery with a durable log.',
        edge_cases: null,
        guide_markdown: '## Architecture Overview\nUse partitioned Kafka topics.',
        code: {},
      },
    }

    render(
      <Debrief
        title="Design a Reliable Webhook Delivery System"
        mode="discussion"
        debrief={whiteboardOnlyDiscussion}
        onNewMock={vi.fn()}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Model architecture' }))

    expect(screen.getByRole('group', { name: 'Comparison view' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Side-by-side' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('group', { name: 'Design artifact' })).not.toBeInTheDocument()

    const viewer = await screen.findByTestId('mock-whiteboard-viewer')
    expect(viewer).toHaveClass('h-[380px]')
    const describedById = viewer.getAttribute('aria-describedby')
    expect(describedById).toBeTruthy()
    expect(document.getElementById(describedById)).toHaveTextContent(
      'API Gateway -> Durable Log -> Delivery Workers'
    )

    const summaryToggle = screen.getByRole('button', { name: 'Diagram text summary' })
    expect(summaryToggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(summaryToggle)
    expect(summaryToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('API Gateway -> Durable Log -> Delivery Workers')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Guide only' }))
    expect(screen.queryByTestId('mock-whiteboard-viewer')).not.toBeInTheDocument()
    expect(screen.getByText(/Use partitioned Kafka topics/)).toBeInTheDocument()
  })

  it('switches between Diagram and Notes in discussion side-by-side comparison when both exist', async () => {
    const user = userEvent.setup()
    const whiteboardScene = JSON.stringify({
      version: 1,
      elements: [{ id: 'box1', type: 'rectangle', x: 0, y: 0, width: 100, height: 50 }],
    })
    const combinedDiscussion = {
      ...debrief,
      session_id: 'sess-wb-and-notes',
      language: 'notes',
      final_code: 'My notes:\n- Partition by endpoint_id\n- Exponential backoff to DLQ',
      whiteboard: {
        scene_json: whiteboardScene,
        summary: 'Ingestion -> Kafka -> Workers -> DLQ',
        element_count: 1,
      },
      reference_solution: {
        time_complexity: null,
        space_complexity: null,
        summary: 'Isolate failing endpoints with per-tenant circuit breakers.',
        edge_cases: null,
        guide_markdown: '## Isolation & Backpressure\nShunt failing endpoints to DLQ.',
        code: {},
      },
    }

    render(
      <Debrief
        title="Design a Reliable Webhook Delivery System"
        mode="discussion"
        debrief={combinedDiscussion}
        onNewMock={vi.fn()}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Model architecture' }))

    const switcher = screen.getByRole('group', { name: 'Design artifact' })
    expect(switcher).toBeInTheDocument()
    const diagramBtn = screen.getByRole('button', { name: 'Diagram' })
    const notesBtn = screen.getByRole('button', { name: 'Notes' })
    expect(diagramBtn).toHaveAttribute('aria-pressed', 'true')
    expect(notesBtn).toHaveAttribute('aria-pressed', 'false')
    expect(await screen.findByTestId('mock-whiteboard-viewer')).toBeInTheDocument()
    expect(screen.queryByText(/Partition by endpoint_id/)).not.toBeInTheDocument()

    await user.click(notesBtn)
    expect(diagramBtn).toHaveAttribute('aria-pressed', 'false')
    expect(notesBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByTestId('mock-whiteboard-viewer')).not.toBeInTheDocument()
    expect(screen.getByText(/Partition by endpoint_id/)).toBeInTheDocument()

    await user.click(diagramBtn)
    expect(diagramBtn).toHaveAttribute('aria-pressed', 'true')
    expect(await screen.findByTestId('mock-whiteboard-viewer')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Guide only' }))
    expect(screen.queryByRole('group', { name: 'Design artifact' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('mock-whiteboard-viewer')).not.toBeInTheDocument()
    expect(screen.getByText(/Shunt failing endpoints to DLQ/)).toBeInTheDocument()
  })

  it('hides comparison toggle and renders guide full-width when discussion has neither diagram nor notes', async () => {
    const user = userEvent.setup()
    const emptyArtifactDiscussion = {
      ...debrief,
      session_id: 'sess-empty-design',
      language: 'notes',
      final_code: '   ',
      whiteboard: null,
      reference_solution: {
        time_complexity: null,
        space_complexity: null,
        summary: 'Reference summary only.',
        edge_cases: null,
        guide_markdown: '## Architecture Overview\nFull width guide content.',
        code: {},
      },
    }

    render(
      <Debrief
        title="Design a Reliable Webhook Delivery System"
        mode="discussion"
        debrief={emptyArtifactDiscussion}
        onNewMock={vi.fn()}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Model architecture' }))

    expect(screen.queryByRole('group', { name: 'Comparison view' })).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Design artifact' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('mock-whiteboard-viewer')).not.toBeInTheDocument()
    expect(screen.getByText(/Full width guide content/)).toBeInTheDocument()
  })

  it('downloads the markdown debrief report using a temporary anchor and defers URL revocation', async () => {
    const user = userEvent.setup()
    const createObjectURL = vi.fn(() => 'blob:mock-debrief')
    const revokeObjectURL = vi.fn()
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    let clickedAnchor = null
    let attachedDuringClick = false
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      clickedAnchor = this
      attachedDuringClick = document.body.contains(this)
    })

    try {
      render(<Debrief title="Rate Limiter" debrief={debrief} onNewMock={vi.fn()} />)
      await user.click(screen.getByRole('button', { name: 'Download report' }))

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      const [blob] = createObjectURL.mock.calls[0]
      expect(blob).toBeInstanceOf(Blob)
      expect(blob.type).toBe('text/markdown;charset=utf-8')
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(attachedDuringClick).toBe(true)
      expect(clickedAnchor.getAttribute('href')).toBe('blob:mock-debrief')
      expect(clickedAnchor.download).toBe('careersync-debrief-sess-1.md')
      expect(document.body.querySelectorAll('a')).toHaveLength(0)

      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-debrief'))
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      clickSpy.mockRestore()
    }
  })

it('announces submitted code and reference solution copy success and failure via persistent LiveRegion without moving focus', async () => {
    const user = userEvent.setup()
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Clipboard unavailable'))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    render(
      <Debrief
        title="Rate Limiter"
        debrief={{
          ...debrief,
          final_code: 'def allow(): return True',
          reference_solution: {
            summary: 'Token bucket.',
            code: { python: 'class Bucket:\n    pass' },
          },
        }}
        onNewMock={vi.fn()}
      />
    )

    // Submitted code copy
    await user.click(screen.getByRole('tab', { name: 'Submitted code' }))
    const copyCodeBtn = screen.getByRole('button', { name: /copy code/i })
    await user.click(copyCodeBtn)

    const liveRegions = screen.getAllByRole('status')
    expect(
      liveRegions.some(
        (el) =>
          el.getAttribute('aria-live') === 'polite' &&
          el.textContent.includes('Submitted code copied to clipboard.')
      )
    ).toBe(true)
    expect(copyCodeBtn).toHaveTextContent('Copied')
    expect(copyCodeBtn).toHaveFocus()

    // Reference solution copy success and failure
    await user.click(screen.getByRole('tab', { name: 'Reference solution' }))
    const copyRefBtn = screen.getByRole('button', { name: /copy reference/i })
    await user.click(copyRefBtn)

    expect(
      screen
        .getAllByRole('status')
        .some(
          (el) =>
            el.getAttribute('aria-live') === 'polite' &&
            el.textContent.includes('Reference solution copied to clipboard.')
        )
    ).toBe(true)
    expect(copyRefBtn).toHaveTextContent('Copied')
    expect(copyRefBtn).toHaveFocus()

    await user.click(copyRefBtn)
    expect(
      screen
        .getAllByRole('status')
        .some(
          (el) =>
            el.getAttribute('aria-live') === 'polite' &&
            el.textContent.includes('Copy failed. Select and copy the text manually.')
        )
    ).toBe(true)
    expect(copyRefBtn).toHaveTextContent('Copy failed')
    expect(copyRefBtn).toHaveFocus()
  })

  it('honors prefers-reduced-motion and calls focus with preventScroll on timestamp jump', async () => {
    const user = userEvent.setup()
    const origMatchMedia = window.matchMedia
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrollIntoViewSpy = vi.fn()
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')

    let reducedMotion = true
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy

    try {
      render(<Debrief title="Rate Limiter" debrief={debrief} onNewMock={vi.fn()} />)

      const jumpButton = screen.getByRole('button', { name: 'Jump to transcript at 03:12' })
      jumpButton.focus()
      focusSpy.mockClear()
      await user.keyboard('{Enter}')

      const targetTurnCard = screen.getByText(/worst-case eviction complexity/i).closest('[tabindex="-1"]')
      expect(targetTurnCard).toBeInTheDocument()
      expect(targetTurnCard).toHaveAttribute('tabindex', '-1')
      expect(document.activeElement).toBe(targetTurnCard)
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' })
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
      expect(screen.getByRole('heading', { name: 'Session transcript' })).toHaveAttribute('tabindex', '-1')

      // With reduced motion disabled, scrollIntoView uses smooth scrolling.
      reducedMotion = false
      scrollIntoViewSpy.mockClear()
      focusSpy.mockClear()

      await user.click(screen.getByRole('tab', { name: 'Overview' }))
      const repeatJumpButton = screen.getByRole('button', { name: 'Jump to transcript at 03:12' })
      repeatJumpButton.focus()
      focusSpy.mockClear()
      await user.keyboard('{Enter}')

      const refocusedCard = screen.getByText(/worst-case eviction complexity/i).closest('[tabindex="-1"]')
      expect(document.activeElement).toBe(refocusedCard)
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' })
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    } finally {
      window.matchMedia = origMatchMedia
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
      focusSpy.mockRestore()
    }
  })
})
