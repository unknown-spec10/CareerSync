import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ResumeBuilderModal from './ResumeBuilderModal'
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
    expect(screen.getByRole('button', { name: /tailor this pdf version/i })).toHaveAttribute(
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
    expect(screen.getByRole('button', { name: /tailor this pdf version/i })).toHaveAttribute(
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
    expect(screen.getByRole('button', { name: /tailor this pdf version/i })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })
})
