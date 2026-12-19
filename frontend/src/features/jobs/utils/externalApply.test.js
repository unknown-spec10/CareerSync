import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../../../shared/api/api', () => ({
  default: { post: vi.fn() },
}))

import api from '../../../shared/api/api'
import { startExternalApply, PENDING_APPLY_KEY } from './externalApply'

describe('startExternalApply', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    window.open = vi.fn(() => ({}))
  })

  afterEach(() => {
    sessionStorage.clear()
  })

  it('opens the company tab synchronously, stores the return prompt, and posts click tracking', () => {
    let resolvePost
    api.post.mockReturnValue(new Promise((resolve) => { resolvePost = resolve }))
    const onTracked = vi.fn()
    const job = { id: 55, title: 'SDE Intern', company: 'Acme', apply_url: 'https://acme.example/jobs/55' }

    const result = startExternalApply(job, { onTracked })

    expect(result.opened).toBe(true)
    expect(window.open).toHaveBeenCalledWith(
      'https://acme.example/jobs/55',
      '_blank',
      'noopener,noreferrer'
    )
    expect(api.post).toHaveBeenCalledWith('/api/jobs/55/click')
    expect(JSON.parse(sessionStorage.getItem(PENDING_APPLY_KEY))).toMatchObject({
      jobId: 55,
      title: 'SDE Intern',
      companyName: 'Acme',
    })
    resolvePost({ data: { application: { status: 'in_progress' } } })
    return Promise.resolve().then(() => {
      expect(onTracked).toHaveBeenCalledWith({ status: 'in_progress' })
    })
  })

  it('rejects non-http apply URLs without opening a tab', () => {
    const result = startExternalApply({ id: 1, title: 'Bad', apply_url: 'javascript:alert(1)' })
    expect(result.opened).toBe(false)
    expect(window.open).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
  })
})
