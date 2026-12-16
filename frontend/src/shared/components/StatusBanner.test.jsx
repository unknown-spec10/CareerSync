import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import StatusBanner from './StatusBanner'

describe('StatusBanner', () => {
  it('renders role="status" for info and success tones', () => {
    const { rerender } = render(
      <StatusBanner tone="info">Uploading resume...</StatusBanner>,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Uploading resume...')

    rerender(
      <StatusBanner tone="success" message="Resume uploaded successfully" />,
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Resume uploaded successfully',
    )
  })

  it('renders role="alert" for error and warning tones', () => {
    const { rerender } = render(
      <StatusBanner tone="error">Upload failed</StatusBanner>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Upload failed')

    rerender(
      <StatusBanner
        tone="warning"
        title="Notice"
        message="Connection unstable"
      />,
    )
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Notice')
    expect(alert).toHaveTextContent('Connection unstable')
  })

  it('defaults to info tone with role="status"', () => {
    render(<StatusBanner>Ready</StatusBanner>)
    expect(screen.getByRole('status')).toHaveTextContent('Ready')
  })
})
