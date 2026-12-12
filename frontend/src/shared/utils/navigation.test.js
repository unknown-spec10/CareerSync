import { describe, expect, it } from 'vitest'
import { getDashboardPath } from './navigation'

describe('getDashboardPath', () => {
  it('routes students to the student dashboard', () => {
    expect(getDashboardPath('student')).toBe('/student/dashboard')
  })

  it('routes admins to the admin dashboard', () => {
    expect(getDashboardPath('admin')).toBe('/admin/dashboard')
  })

  it('routes an employer to the explicit no-portal screen, not a student route', () => {
    expect(getDashboardPath('employer')).toBe('/no-portal')
    expect(getDashboardPath('employer', '/student/dashboard')).toBe('/no-portal')
  })

  it('keeps the caller-provided fallback for unknown roles', () => {
    expect(getDashboardPath('staff', '/no-portal')).toBe('/no-portal')
    expect(getDashboardPath(undefined, '/login')).toBe('/login')
  })
})
