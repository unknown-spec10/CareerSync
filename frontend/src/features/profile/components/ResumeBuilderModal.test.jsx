import { describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ResumeBuilderModal from './ResumeBuilderModal'
import api from '../../../shared/api/api'
import { STARTER_ROLE_TEMPLATES } from '../utils/resumeTemplates'

describe('ResumeBuilderModal', () => {
  it('renders ATS Resume Template options as native radio inputs in a fieldset and supports arrow-key navigation', async () => {
    const user = userEvent.setup()
    const onGenerate = vi.fn().mockResolvedValue({ ok: true })

    render(
      <ResumeBuilderModal
        isOpen
        onClose={vi.fn()}
        onGenerate={onGenerate}
      />
    )

    const group = screen.getByRole('group', { name: 'ATS Resume Template' })
    expect(group.tagName).toBe('FIELDSET')

    const classicRadio = screen.getByRole('radio', { name: /classic ats/i })
    const technicalRadio = screen.getByRole('radio', { name: /technical/i })
    const modernRadio = screen.getByRole('radio', { name: /clean modern/i })

    expect(classicRadio.tagName).toBe('INPUT')
    expect(classicRadio).toHaveAttribute('type', 'radio')
    expect(classicRadio).toBeChecked()
    expect(screen.getByLabelText('Resume Version Label')).toHaveValue('Classic ATS Resume')

    // ArrowRight selects Technical and updates the default version label.
    classicRadio.focus()
    await user.keyboard('{ArrowRight}')
    expect(technicalRadio).toHaveFocus()
    expect(technicalRadio).toBeChecked()
    expect(screen.getByLabelText('Resume Version Label')).toHaveValue('Technical Resume')

    // ArrowRight again selects Clean Modern.
    await user.keyboard('{ArrowRight}')
    expect(modernRadio).toHaveFocus()
    expect(modernRadio).toBeChecked()
    expect(screen.getByLabelText('Resume Version Label')).toHaveValue('Clean Modern Resume')

    // Tab leaves the radio group in a single stop to the Resume Version Label input.
    await user.tab()
    expect(screen.getByLabelText('Resume Version Label')).toHaveFocus()

    await user.click(screen.getByRole('button', { name: /generate & save pdf/i }))
    expect(onGenerate).toHaveBeenCalledWith({
      template: 'clean_modern',
      label: 'Clean Modern Resume',
      set_as_primary: true,
    })
  })

  it('disables all template radio inputs while generating is true', async () => {
    const user = userEvent.setup()
    render(
      <ResumeBuilderModal
        isOpen
        generating
        onClose={vi.fn()}
        onGenerate={vi.fn()}
      />
    )

    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(3)
    for (const radio of radios) {
      expect(radio).toBeDisabled()
    }

    await user.click(screen.getByRole('radio', { name: /technical/i }))
    expect(screen.getByRole('radio', { name: /classic ats/i })).toBeChecked()
    expect(screen.getByRole('radio', { name: /technical/i })).not.toBeChecked()
  })

  it('supports toggling items, reordering items and sections, and inline bullet overrides for preview and generate', async () => {
    const user = userEvent.setup()
    const onGenerate = vi.fn().mockResolvedValue({ ok: true })
    const onPreview = vi.fn().mockResolvedValue({
      ok: true,
      blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      pageCount: 1,
    })

    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn().mockReturnValue('blob:preview-1')
    const revokeObjectURL = vi.fn()
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    const experienceProp = [
      {
        title: 'Backend Engineering Intern',
        company: 'FinTech Labs',
        responsibilities: [
          'Designed RESTful microservices in Go.',
          'Added CI integration tests.',
        ],
      },
      {
        title: 'Retail Associate',
        company: 'Campus Store',
        responsibilities: ['Assisted customers at checkout.'],
      },
    ]
    const projectsProp = [
      { name: 'Campus Shuttle Tracker', description: 'Built React Native bus tracker.' },
      { name: 'Distributed KV Store', description: 'Implemented Raft consensus in Go.' },
    ]
    const educationProp = [
      { institution: 'State University', degree: 'B.S.', field: 'Computer Science' },
    ]
    const certsProp = ['AWS Certified Cloud Practitioner']

    try {
      const { rerender } = render(
        <ResumeBuilderModal
          isOpen
          onClose={vi.fn()}
          profileSummary="CS junior focused on distributed systems."
          profileSkills={['Go', 'PostgreSQL', 'Docker']}
          profileExperience={experienceProp}
          profileProjects={projectsProp}
          profileEducation={educationProp}
          profileCertifications={certsProp}
          onPreview={onPreview}
          onGenerate={onGenerate}
        />
      )

      // Experience is expanded by default when entries exist; uncheck Retail Associate
      expect(screen.getAllByText('2 of 2 included')).toHaveLength(2)
      await user.click(screen.getByRole('checkbox', { name: /retail associate - campus store/i }))
      expect(screen.getByText('1 of 2 included')).toBeInTheDocument()

      // Edit first bullet inline
      const firstBullet = screen.getByLabelText(/backend engineering intern - fintech labs bullet 1/i)
      await user.clear(firstBullet)
      await user.type(firstBullet, 'Reduced p95 API latency by 38% in Go microservices.')

      // Expand Projects and move Distributed KV Store to top
      await user.click(screen.getByRole('button', { name: /^projects$/i }))
      await user.click(screen.getByRole('button', { name: /move distributed kv store up/i }))

      // Move Projects section up above Experience
      await user.click(screen.getByRole('button', { name: /move projects section up/i }))

      // Preview PDF (dry-run)
      await user.click(screen.getByRole('button', { name: /^preview pdf$/i }))
      expect(onPreview).toHaveBeenCalledTimes(1)
      const previewPayload = onPreview.mock.calls[0][0]
      expect(previewPayload.overrides.experience).toHaveLength(1)
      expect(previewPayload.overrides.experience[0].title).toBe('Backend Engineering Intern')
      expect(previewPayload.overrides.experience[0].responsibilities[0]).toBe(
        'Reduced p95 API latency by 38% in Go microservices.'
      )
      expect(previewPayload.overrides.projects.map((p) => p.name)).toEqual([
        'Distributed KV Store',
        'Campus Shuttle Tracker',
      ])
      expect(previewPayload.overrides.section_order.indexOf('projects')).toBeLessThan(
        previewPayload.overrides.section_order.indexOf('experience')
      )

      // Embedded viewer & page count badge appear
      expect(await screen.findByTitle('Tailored Resume PDF Preview')).toHaveAttribute(
        'src',
        'blob:preview-1'
      )
      expect(screen.getByTestId('preview-page-count')).toHaveTextContent('1 page')

      // Refresh Preview revokes previous object URL
      createObjectURL.mockReturnValue('blob:preview-2')
      await user.click(screen.getByRole('button', { name: /refresh preview/i }))
      expect(onPreview).toHaveBeenCalledTimes(2)
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-1')
      expect(await screen.findByTitle('Tailored Resume PDF Preview')).toHaveAttribute(
        'src',
        'blob:preview-2'
      )

      // Generate & Save PDF sends the same tailored overrides without mutating master profile props
      await user.click(screen.getByRole('button', { name: /generate & save pdf/i }))
      expect(onGenerate).toHaveBeenCalledWith(previewPayload)
      expect(experienceProp).toHaveLength(2)
      expect(experienceProp[0].responsibilities[0]).toBe('Designed RESTful microservices in Go.')

      // Closing modal revokes active object URL
      rerender(
        <ResumeBuilderModal
          isOpen={false}
          onClose={vi.fn()}
          onPreview={onPreview}
          onGenerate={onGenerate}
        />
      )
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-2')
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  it('allows dry-run PDF preview while Generate & Save PDF is disabled at the 10-resume cap', async () => {
    const user = userEvent.setup()
    const onPreview = vi.fn().mockResolvedValue({
      ok: true,
      blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      pageCount: 2,
    })
    const onGenerate = vi.fn()
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    const createObjectURL = vi.fn().mockReturnValue('blob:cap-preview')
    const revokeObjectURL = vi.fn()
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    try {
      const { unmount } = render(
        <ResumeBuilderModal
          isOpen
          atCap
          maxResumes={10}
          onClose={vi.fn()}
          onPreview={onPreview}
          onGenerate={onGenerate}
        />
      )

      expect(screen.getByRole('button', { name: /generate & save pdf/i })).toBeDisabled()
      const previewBtn = screen.getByRole('button', { name: /^preview pdf$/i })
      expect(previewBtn).not.toBeDisabled()

      await user.click(screen.getByRole('radio', { name: /technical/i }))
      await user.click(previewBtn)

      expect(onPreview).toHaveBeenCalledWith({
        template: 'technical',
        label: 'Technical Resume',
        set_as_primary: true,
      })
      expect(await screen.findByTestId('preview-page-count')).toHaveTextContent('2 pages')
      expect(onGenerate).not.toHaveBeenCalled()
      unmount()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:cap-preview')
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  it('shows a preview error alert and allows retrying after a rejected preview request', async () => {
    const user = userEvent.setup()
    const onPreview = vi
      .fn()
      .mockRejectedValueOnce({ response: { data: { detail: 'Preview renderer unavailable.' } } })
      .mockResolvedValueOnce({
        ok: true,
        blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
        pageCount: 1,
      })
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = vi.fn().mockReturnValue('blob:preview-retry')
    URL.revokeObjectURL = vi.fn()

    try {
      render(
        <ResumeBuilderModal
          isOpen
          onClose={vi.fn()}
          profileSummary="CS junior."
          onPreview={onPreview}
          onGenerate={vi.fn()}
        />
      )

      await user.click(screen.getByRole('button', { name: /^preview pdf$/i }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Preview renderer unavailable.')
      const previewBtn = screen.getByRole('button', { name: /^preview pdf$/i })
      expect(previewBtn).not.toBeDisabled()

      await user.click(screen.getByRole('button', { name: /refresh preview/i }))
      expect(await screen.findByTitle('Tailored Resume PDF Preview')).toHaveAttribute(
        'src',
        'blob:preview-retry'
      )
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  it('marks a preview stale when the user edits while its request is still pending', async () => {
    const user = userEvent.setup()
    let resolvePreview
    const onPreview = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePreview = resolve
        })
    )
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = vi.fn().mockReturnValue('blob:preview-race')
    URL.revokeObjectURL = vi.fn()

    try {
      render(
        <ResumeBuilderModal
          isOpen
          onClose={vi.fn()}
          profileSummary=""
          onPreview={onPreview}
          onGenerate={vi.fn()}
        />
      )

      await user.click(screen.getByRole('button', { name: /^preview pdf$/i }))
      expect(onPreview).toHaveBeenCalledTimes(1)

      // Return to tailoring and edit the summary while the preview is pending.
      await user.click(screen.getByRole('tab', { name: /1\. tailor sections/i }))
      const summaryInput = screen.getByLabelText('Tailored Summary')
      await user.clear(summaryInput)
      await user.type(summaryInput, 'Edited while the first preview was rendering.')

      await act(async () => {
        resolvePreview({
          ok: true,
          blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
          pageCount: 1,
        })
        await Promise.resolve()
      })

      await user.click(screen.getByRole('tab', { name: /2\. preview pdf/i }))
      expect(await screen.findByTitle('Tailored Resume PDF Preview')).toBeInTheDocument()
      expect(screen.getByText('Changes made since last preview')).toBeInTheDocument()
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  it('auto-expands tailoring and shows a blank-summary preview when profileSummary is empty', () => {
    render(
      <ResumeBuilderModal
        isOpen
        profileSummary=""
        onClose={vi.fn()}
        onGenerate={vi.fn()}
      />
    )

    expect(screen.getByText(/summary in pdf:/i)).toBeInTheDocument()
    expect(screen.getByText(/no summary set/i)).toBeInTheDocument()
    expect(screen.getByLabelText('Tailored Summary')).toBeVisible()
    expect(screen.getByRole('button', { name: /^summary$/i })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  it('auto-expands tailoring with a starter draft badge when profileSummary matches a starter template', () => {
    const starterSummary = STARTER_ROLE_TEMPLATES[0].summary
    render(
      <ResumeBuilderModal
        isOpen
        profileSummary={starterSummary}
        onClose={vi.fn()}
        onGenerate={vi.fn()}
      />
    )

    expect(screen.getByText('Starter draft')).toBeInTheDocument()
    expect(screen.getByLabelText('Tailored Summary')).toHaveValue(starterSummary)
    expect(screen.getByRole('button', { name: /^summary$/i })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  it('keeps tailoring collapsed and previews the custom summary when profileSummary is customized', () => {
    const customSummary = 'Full-stack engineer shipping distributed Python and React services.'
    render(
      <ResumeBuilderModal
        isOpen
        profileSummary={customSummary}
        onClose={vi.fn()}
        onGenerate={vi.fn()}
      />
    )

    expect(screen.getByText(customSummary)).toBeInTheDocument()
    expect(screen.queryByText('Starter draft')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^summary$/i })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('uses requestResumePreview and displays decoded Blob JSON errors when onPreview is omitted', async () => {
    const user = userEvent.setup()
    const errorBlob = new Blob(
      [JSON.stringify({ detail: 'Profile needs at least one section to preview.' })],
      { type: 'application/json' }
    )
    const postSpy = vi.spyOn(api, 'post').mockRejectedValueOnce({
      response: { status: 400, data: errorBlob },
    })

    try {
      render(
        <ResumeBuilderModal
          isOpen
          onClose={vi.fn()}
          profileSummary="CS junior."
          onGenerate={vi.fn()}
        />
      )

      await user.click(screen.getByRole('button', { name: /^preview pdf$/i }))

      expect(postSpy).toHaveBeenCalledWith(
        '/api/student/resumes/preview',
        {
          template: 'classic',
          label: 'Classic ATS Resume',
          set_as_primary: true,
        },
        {
          responseType: 'blob',
          invalidateCache: false,
        }
      )
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Profile needs at least one section to preview.'
      )
    } finally {
      postSpy.mockRestore()
    }
  })

  it('retains focus on boundary reorder buttons with aria-disabled and announces positions via persistent LiveRegion', async () => {
    const user = userEvent.setup()

    render(
      <ResumeBuilderModal
        isOpen
        onClose={vi.fn()}
        profileSummary="CS junior."
        profileExperience={[
          { title: 'Backend Intern', company: 'Alpha', responsibilities: ['Built APIs.'] },
          { title: 'Frontend Intern', company: 'Beta', responsibilities: ['Built UI.'] },
        ]}
        profileEducation={[
          { institution: 'State University', degree: 'B.S.', field: 'CS' },
          { institution: 'Tech Institute', degree: 'M.S.', field: 'CS' },
        ]}
        profileCertifications={['AWS Cloud Practitioner', 'CKA']}
        onGenerate={vi.fn()}
      />
    )

    const liveRegion = screen.getByRole('status')
    expect(liveRegion).toHaveAttribute('aria-live', 'polite')
    expect(liveRegion).toHaveTextContent('')

    // Move second experience item up to index 0 -> button stays focused and becomes aria-disabled="true"
    const moveExpUp = screen.getByRole('button', { name: /move frontend intern - beta up/i })
    moveExpUp.focus()
    await user.click(moveExpUp)

    expect(moveExpUp).toHaveFocus()
    expect(moveExpUp).not.toBeDisabled()
    expect(moveExpUp).toHaveAttribute('aria-disabled', 'true')
    expect(liveRegion).toHaveTextContent('Moved Frontend Intern - Beta to position 1 of 2.')

    // Clicking the boundary button again is a guarded no-op and keeps focus
    await user.click(moveExpUp)
    expect(moveExpUp).toHaveFocus()
    expect(liveRegion).toHaveTextContent('Moved Frontend Intern - Beta to position 1 of 2.')

    // Move Education item down to last index -> button stays focused with aria-disabled="true"
    await user.click(screen.getByRole('button', { name: /^education$/i }))
    const moveEduDown = screen.getByRole('button', {
      name: /move state university - b\.s\. in cs down/i,
    })
    moveEduDown.focus()
    await user.click(moveEduDown)

    expect(moveEduDown).toHaveFocus()
    expect(moveEduDown).not.toBeDisabled()
    expect(moveEduDown).toHaveAttribute('aria-disabled', 'true')
    expect(liveRegion).toHaveTextContent('Moved State University - B.S. in CS to position 2 of 2.')

    // Move Certification up to index 0 -> button stays focused with aria-disabled="true"
    await user.click(screen.getByRole('button', { name: /^certifications$/i }))
    const moveCertUp = screen.getByRole('button', { name: /move certification 2 up/i })
    moveCertUp.focus()
    await user.click(moveCertUp)

    expect(moveCertUp).toHaveFocus()
    expect(moveCertUp).not.toBeDisabled()
    expect(moveCertUp).toHaveAttribute('aria-disabled', 'true')
    expect(liveRegion).toHaveTextContent('Moved CKA to position 1 of 2.')

    // Move second top-level section up to index 0 -> button stays focused with aria-disabled="true"
    const moveEducationSectionUp = screen.getByRole('button', {
      name: /move education section up/i,
    })
    moveEducationSectionUp.focus()
    await user.click(moveEducationSectionUp)

    expect(moveEducationSectionUp).toHaveFocus()
    expect(moveEducationSectionUp).not.toBeDisabled()
    expect(moveEducationSectionUp).toHaveAttribute('aria-disabled', 'true')
    expect(liveRegion).toHaveTextContent('Moved Education section to position 1 of 6.')
  })

  it('restores focus to adjacent bullet input or Add bullet button after bullet edits and announces changes', async () => {
    const user = userEvent.setup()

    render(
      <ResumeBuilderModal
        isOpen
        onClose={vi.fn()}
        profileSummary="CS junior."
        profileExperience={[
          {
            title: 'Backend Intern',
            company: 'Alpha',
            responsibilities: ['First bullet', 'Second bullet', 'Third bullet'],
          },
        ]}
        onGenerate={vi.fn()}
      />
    )

    const liveRegion = screen.getByRole('status')

    // Remove bullet 1 of 3 -> focus moves to the new bullet 1 ("Second bullet")
    await user.click(
      screen.getByRole('button', { name: /remove bullet 1 from backend intern - alpha/i })
    )
    const firstRemaining = screen.getByLabelText(/backend intern - alpha bullet 1/i)
    expect(firstRemaining).toHaveValue('Second bullet')
    expect(firstRemaining).toHaveFocus()
    expect(liveRegion).toHaveTextContent(
      'Removed bullet 1 from Backend Intern - Alpha. 2 bullets remaining.'
    )

    // Remove bullet 2 of 2 (last bullet) -> focus moves to previous bullet 1 ("Second bullet")
    await user.click(
      screen.getByRole('button', { name: /remove bullet 2 from backend intern - alpha/i })
    )
    const onlyRemaining = screen.getByLabelText(/backend intern - alpha bullet 1/i)
    expect(onlyRemaining).toHaveValue('Second bullet')
    expect(onlyRemaining).toHaveFocus()
    expect(liveRegion).toHaveTextContent(
      'Removed bullet 2 from Backend Intern - Alpha. 1 bullet remaining.'
    )

    // Remove final bullet -> focus moves to Add bullet button
    await user.click(
      screen.getByRole('button', { name: /remove bullet 1 from backend intern - alpha/i })
    )
    const addBulletBtn = screen.getByRole('button', { name: /add bullet/i })
    expect(addBulletBtn).toHaveFocus()
    expect(liveRegion).toHaveTextContent(
      'Removed bullet 1 from Backend Intern - Alpha. No bullets remaining.'
    )

    // Add bullet -> focus moves to the newly created bullet input
    await user.click(addBulletBtn)
    const addedInput = screen.getByLabelText(/backend intern - alpha bullet 1/i)
    expect(addedInput).toHaveFocus()
    expect(liveRegion).toHaveTextContent('Added bullet 1 to Backend Intern - Alpha.')
  })

  it('keeps preview buttons focusable with aria-disabled/aria-busy and announces preview lifecycle via single persistent LiveRegion', async () => {
    const user = userEvent.setup()
    let resolveFirstPreview
    let resolveSecondPreview
    const onPreview = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstPreview = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondPreview = resolve
          })
      )
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = vi
      .fn()
      .mockReturnValueOnce('blob:live-preview-1')
      .mockReturnValueOnce('blob:live-preview-2')
    URL.revokeObjectURL = vi.fn()

    try {
      const { rerender } = render(
        <ResumeBuilderModal
          isOpen
          onClose={vi.fn()}
          profileSummary=""
          onPreview={onPreview}
          onGenerate={vi.fn()}
        />
      )

      const liveRegion = screen.getByRole('status')
      const previewBtn = screen.getByRole('button', { name: /^preview pdf$/i })

      previewBtn.focus()
      await user.click(previewBtn)

      // Preview PDF remains focusable with aria-disabled/aria-busy, and only one role="status" exists
      expect(previewBtn).toHaveFocus()
      expect(previewBtn).not.toBeDisabled()
      expect(previewBtn).toHaveAttribute('aria-disabled', 'true')
      expect(previewBtn).toHaveAttribute('aria-busy', 'true')
      expect(screen.getAllByRole('status')).toHaveLength(1)
      expect(liveRegion).toHaveTextContent('Rendering dry-run PDF preview…')

      // Duplicate clicks while busy are blocked
      await user.click(previewBtn)
      expect(onPreview).toHaveBeenCalledTimes(1)

      // Resolve first preview -> persistent LiveRegion announces completion with page count
      await act(async () => {
        resolveFirstPreview({
          ok: true,
          blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
          pageCount: 2,
        })
        await Promise.resolve()
      })

      expect(liveRegion).toHaveTextContent('PDF preview ready: 2 pages.')
      expect(previewBtn).not.toHaveAttribute('aria-disabled')
      expect(previewBtn).not.toHaveAttribute('aria-busy')

      // Switch back to Tailor tab and edit summary -> announces stale transition
      await user.click(screen.getByRole('tab', { name: /1\. tailor sections/i }))
      expect(screen.getByRole('status')).toBe(liveRegion)
      const summaryInput = screen.getByLabelText('Tailored Summary')
      await user.type(summaryInput, 'Updated summary')
      expect(liveRegion).toHaveTextContent(
        'Changes made since last preview. Refresh preview to update.'
      )

      // Switch to Preview tab and click Refresh Preview -> button stays focused and busy
      await user.click(screen.getByRole('tab', { name: /2\. preview pdf/i }))
      const refreshBtn = screen.getByRole('button', { name: /refresh preview/i })
      refreshBtn.focus()
      await user.click(refreshBtn)

      expect(refreshBtn).toHaveFocus()
      expect(refreshBtn).not.toBeDisabled()
      expect(refreshBtn).toHaveAttribute('aria-disabled', 'true')
      expect(refreshBtn).toHaveAttribute('aria-busy', 'true')
      expect(liveRegion).toHaveTextContent('Rendering dry-run PDF preview…')

      // Close modal while second preview is in flight -> stale response cannot overwrite status
      rerender(
        <ResumeBuilderModal
          isOpen={false}
          onClose={vi.fn()}
          profileSummary=""
          onPreview={onPreview}
          onGenerate={vi.fn()}
        />
      )

      await act(async () => {
        resolveSecondPreview({
          ok: true,
          blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
          pageCount: 1,
        })
        await Promise.resolve()
      })

      // Reopen modal -> live status message was reset and not polluted by stale response
      rerender(
        <ResumeBuilderModal
          isOpen
          onClose={vi.fn()}
          profileSummary=""
          onPreview={onPreview}
          onGenerate={vi.fn()}
        />
      )
      expect(screen.getByRole('status')).toHaveTextContent('')
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  it('supports education include toggles, notes edits, and reordering', async () => {
    const user = userEvent.setup()
    const onGenerate = vi.fn().mockResolvedValue({ ok: true })
    const educationProp = [
      {
        institution: 'State University',
        degree: 'B.S.',
        field: 'Computer Science',
        description: 'GPA 3.9',
      },
      {
        institution: 'City College',
        degree: 'A.S.',
        field: 'Mathematics',
        description: '',
      },
    ]

    render(
      <ResumeBuilderModal
        isOpen
        onClose={vi.fn()}
        profileSummary="Backend engineer."
        profileEducation={educationProp}
        onGenerate={onGenerate}
      />
    )

    await user.click(screen.getByRole('button', { name: /^education$/i }))

    const stateTitle = 'State University - B.S. in Computer Science'
    const cityTitle = 'City College - A.S. in Mathematics'

    // Boundary disabled states on reorder buttons
    const stateUp = screen.getByRole('button', { name: `Move ${stateTitle} up` })
    const stateDown = screen.getByRole('button', { name: `Move ${stateTitle} down` })
    const cityUp = screen.getByRole('button', { name: `Move ${cityTitle} up` })
    const cityDown = screen.getByRole('button', { name: `Move ${cityTitle} down` })
    expect(stateUp).not.toBeDisabled()
    expect(stateUp).toHaveAttribute('aria-disabled', 'true')
    expect(stateDown).not.toBeDisabled()
    expect(stateDown).not.toHaveAttribute('aria-disabled')
    expect(cityUp).not.toBeDisabled()
    expect(cityUp).not.toHaveAttribute('aria-disabled')
    expect(cityDown).not.toBeDisabled()
    expect(cityDown).toHaveAttribute('aria-disabled', 'true')

    // Edit notes on the first education entry
    const stateNotes = screen.getByLabelText(`${stateTitle} notes`)
    await user.clear(stateNotes)
    await user.type(stateNotes, "Dean's List, Distributed Systems TA")

    // Reorder City College above State University
    await user.click(screen.getByRole('button', { name: `Move ${cityTitle} up` }))
    const cityUpAfter = screen.getByRole('button', { name: `Move ${cityTitle} up` })
    const stateDownAfter = screen.getByRole('button', { name: `Move ${stateTitle} down` })
    expect(cityUpAfter).not.toBeDisabled()
    expect(cityUpAfter).toHaveAttribute('aria-disabled', 'true')
    expect(stateDownAfter).not.toBeDisabled()
    expect(stateDownAfter).toHaveAttribute('aria-disabled', 'true')

    // Toggle City College off and verify its notes input hides
    const cityCheckbox = screen.getByRole('checkbox', { name: cityTitle })
    await user.click(cityCheckbox)
    expect(cityCheckbox).not.toBeChecked()
    expect(screen.queryByLabelText(`${cityTitle} notes`)).not.toBeInTheDocument()
    expect(screen.getByText('1 of 2 included')).toBeInTheDocument()

    // Toggle City College back on so both entries are included in the new order
    await user.click(cityCheckbox)
    expect(cityCheckbox).toBeChecked()
    expect(screen.getByLabelText(`${cityTitle} notes`)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /generate & save pdf/i }))
    expect(onGenerate).toHaveBeenCalledTimes(1)
    const payload = onGenerate.mock.calls[0][0]
    expect(payload.overrides.education.map((entry) => entry.institution)).toEqual([
      'City College',
      'State University',
    ])
    expect(payload.overrides.education[1].description).toBe("Dean's List, Distributed Systems TA")
  })

  it('supports certification include toggles, inline text edits, reordering, and empty states', async () => {
    const user = userEvent.setup()
    const onGenerate = vi.fn().mockResolvedValue({ ok: true })
    const certsProp = ['AWS Certified Cloud Practitioner', 'CKA']

    const { rerender } = render(
      <ResumeBuilderModal
        isOpen
        onClose={vi.fn()}
        profileSummary="Backend engineer."
        profileCertifications={certsProp}
        onGenerate={onGenerate}
      />
    )

    await user.click(screen.getByRole('button', { name: /^certifications$/i }))

    // Boundary aria-disabled states and exact aria-labels
    const cert1Up = screen.getByRole('button', { name: 'Move certification 1 up' })
    const cert1Down = screen.getByRole('button', { name: 'Move certification 1 down' })
    const cert2Up = screen.getByRole('button', { name: 'Move certification 2 up' })
    const cert2Down = screen.getByRole('button', { name: 'Move certification 2 down' })
    expect(cert1Up).not.toBeDisabled()
    expect(cert1Up).toHaveAttribute('aria-disabled', 'true')
    expect(cert1Down).not.toBeDisabled()
    expect(cert1Down).not.toHaveAttribute('aria-disabled')
    expect(cert2Up).not.toBeDisabled()
    expect(cert2Up).not.toHaveAttribute('aria-disabled')
    expect(cert2Down).not.toBeDisabled()
    expect(cert2Down).toHaveAttribute('aria-disabled', 'true')

    // Clicking and typing in the certification text input must NOT toggle its checkbox
    const cert1Checkbox = screen.getByRole('checkbox', {
      name: 'Include certification AWS Certified Cloud Practitioner',
    })
    const cert1Input = screen.getByLabelText('Certification 1')
    expect(cert1Checkbox).toBeChecked()
    await user.click(cert1Input)
    expect(cert1Checkbox).toBeChecked()
    await user.clear(cert1Input)
    await user.type(cert1Input, 'AWS Solutions Architect Associate')
    expect(cert1Checkbox).toBeChecked()
    expect(
      screen.getByRole('checkbox', {
        name: 'Include certification AWS Solutions Architect Associate',
      })
    ).toBeChecked()

    // Move certification 2 (CKA) up to position 1
    await user.click(screen.getByRole('button', { name: 'Move certification 2 up' }))
    expect(screen.getByLabelText('Certification 1')).toHaveValue('CKA')
    expect(screen.getByLabelText('Certification 2')).toHaveValue(
      'AWS Solutions Architect Associate'
    )

    // Exclude the second certification and verify its text input becomes disabled
    const cert2Checkbox = screen.getByRole('checkbox', {
      name: 'Include certification AWS Solutions Architect Associate',
    })
    await user.click(cert2Checkbox)
    expect(cert2Checkbox).not.toBeChecked()
    expect(screen.getByLabelText('Certification 2')).toBeDisabled()
    expect(screen.getByText('1 of 2 included')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /generate & save pdf/i }))
    expect(onGenerate).toHaveBeenCalledTimes(1)
    expect(onGenerate.mock.calls[0][0].overrides.certifications).toEqual(['CKA'])

    // Reopen with empty profile lists and verify empty-state copy for education & certifications
    rerender(
      <ResumeBuilderModal
        isOpen={false}
        onClose={vi.fn()}
        profileSummary="Backend engineer."
        onGenerate={onGenerate}
      />
    )
    rerender(
      <ResumeBuilderModal
        isOpen
        onClose={vi.fn()}
        profileSummary="Backend engineer."
        profileEducation={[]}
        profileCertifications={[]}
        onGenerate={onGenerate}
      />
    )

    await user.click(screen.getByRole('button', { name: /^education$/i }))
    expect(
      screen.getByText('No education entries in your master profile yet.')
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^certifications$/i }))
    expect(
      screen.getByText('No certifications in your master profile yet.')
    ).toBeInTheDocument()
  })
})
