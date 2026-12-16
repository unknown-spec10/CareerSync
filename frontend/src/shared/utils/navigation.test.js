import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  getDashboardPath,
  POST_LOGIN_REDIRECT_KEY,
  isSafeReturnPath,
  isPathAllowedForRole,
  savePostLoginRedirect,
  consumePostLoginRedirect,
} from './navigation'

describe('getDashboardPath', () => {
  it('routes students to the student dashboard', () => {
    expect(getDashboardPath('student')).toBe('/student/dashboard')
  })

  it('routes admins to the admin dashboard', () => {
    expect(getDashboardPath('admin')).toBe('/admin/dashboard')
  })

  it('routes an employer to the explicit no-portal screen, not a student route', () => {
    expect(getDashboardPath('employer')).toBe('/no-portal')
    expect(getDashboardPath('employer', '/student/dashboard')).toBe(
      '/no-portal',
    )
  })

  it('keeps the caller-provided fallback for unknown roles', () => {
    expect(getDashboardPath('staff', '/no-portal')).toBe('/no-portal')
    expect(getDashboardPath(undefined, '/login')).toBe('/login')
  })
})

describe('navigation post-login redirect helpers', () => {
  beforeEach(() => {
    sessionStorage.clear()
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  describe('isSafeReturnPath', () => {
    it('accepts safe relative in-app paths with query and hash', () => {
      expect(isSafeReturnPath('/student/applications')).toBe(true)
      expect(isSafeReturnPath('/student/profile?tab=resume#skills')).toBe(true)
      expect(isSafeReturnPath('/dashboard/interview/sess-42?mode=coding')).toBe(
        true,
      )
      expect(isSafeReturnPath('/admin/users?page=2')).toBe(true)
      expect(isSafeReturnPath('/results/99')).toBe(true)
    })

    it('rejects open redirects, protocol-relative URLs, backslashes, and schemes', () => {
      expect(isSafeReturnPath('')).toBe(false)
      expect(isSafeReturnPath(null)).toBe(false)
      expect(isSafeReturnPath(undefined)).toBe(false)
      expect(isSafeReturnPath('https://evil.example/phish')).toBe(false)
      expect(isSafeReturnPath('http://evil.example')).toBe(false)
      expect(isSafeReturnPath('javascript:alert(1)')).toBe(false)
      expect(isSafeReturnPath('//evil.example/steal')).toBe(false)
      expect(isSafeReturnPath('/\\evil.example')).toBe(false)
      expect(isSafeReturnPath('/student\n/evil')).toBe(false)
    })

    it('rejects auth loop routes', () => {
      expect(isSafeReturnPath('/login')).toBe(false)
      expect(isSafeReturnPath('/login?reason=session_expired')).toBe(false)
      expect(isSafeReturnPath('/register')).toBe(false)
      expect(isSafeReturnPath('/verify-code?email=a@b.com')).toBe(false)
      expect(isSafeReturnPath('/resend-verification')).toBe(false)
      expect(isSafeReturnPath('/forgot-password')).toBe(false)
      expect(isSafeReturnPath('/reset-password')).toBe(false)
    })
  })

  describe('isPathAllowedForRole', () => {
    it('allows student routes for students and blocks admin/no-portal routes', () => {
      expect(
        isPathAllowedForRole('/student/applications?status=applied', 'student'),
      ).toBe(true)
      expect(isPathAllowedForRole('/dashboard/interview/abc', 'student')).toBe(
        true,
      )
      expect(isPathAllowedForRole('/dashboard/learning-paths', 'student')).toBe(
        true,
      )
      expect(isPathAllowedForRole('/results/7', 'student')).toBe(true)
      expect(isPathAllowedForRole('/jobs', 'student')).toBe(true)
      expect(isPathAllowedForRole('/job/42', 'student')).toBe(true)
      expect(isPathAllowedForRole('/admin/users', 'student')).toBe(false)
      expect(isPathAllowedForRole('/admin/dashboard', 'student')).toBe(false)
      expect(isPathAllowedForRole('/no-portal', 'student')).toBe(false)
    })

    it('allows admin routes for admins and blocks student-only routes', () => {
      expect(isPathAllowedForRole('/admin/users?search=jane', 'admin')).toBe(
        true,
      )
      expect(isPathAllowedForRole('/admin/jobs', 'admin')).toBe(true)
      expect(isPathAllowedForRole('/admin/dashboard', 'admin')).toBe(true)
      expect(isPathAllowedForRole('/jobs', 'admin')).toBe(true)
      expect(isPathAllowedForRole('/student/profile', 'admin')).toBe(false)
      expect(isPathAllowedForRole('/dashboard/interview/abc', 'admin')).toBe(
        false,
      )
      expect(isPathAllowedForRole('/results/7', 'admin')).toBe(false)
      expect(isPathAllowedForRole('/no-portal', 'admin')).toBe(false)
    })

    it('restricts unsupported roles to /no-portal', () => {
      expect(isPathAllowedForRole('/no-portal', 'employer')).toBe(true)
      expect(isPathAllowedForRole('/student/dashboard', 'employer')).toBe(false)
      expect(isPathAllowedForRole('/admin/dashboard', 'employer')).toBe(false)
      expect(isPathAllowedForRole('/student/profile', 'unknown')).toBe(false)
    })
  })

  describe('savePostLoginRedirect & consumePostLoginRedirect', () => {
    it('persists safe paths and consumes them once for an allowed role', () => {
      expect(savePostLoginRedirect('/student/applications?tab=active')).toBe(
        true,
      )
      expect(sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY)).toBe(
        '/student/applications?tab=active',
      )

      expect(consumePostLoginRedirect('student')).toBe(
        '/student/applications?tab=active',
      )
      expect(sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY)).toBeNull()
      expect(consumePostLoginRedirect('student')).toBeNull()
    })

    it('refuses to save unsafe or auth-loop paths', () => {
      expect(savePostLoginRedirect('https://evil.example')).toBe(false)
      expect(savePostLoginRedirect('//evil.example')).toBe(false)
      expect(savePostLoginRedirect('/login')).toBe(false)
      expect(sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY)).toBeNull()
    })

    it('always clears storage on consume even when disallowed for the signed-in role', () => {
      sessionStorage.setItem(POST_LOGIN_REDIRECT_KEY, '/admin/users')
      expect(consumePostLoginRedirect('student')).toBeNull()
      expect(sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY)).toBeNull()
    })

    it('handles unavailable sessionStorage gracefully without throwing', () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError')
      })
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('SecurityError')
      })

      expect(savePostLoginRedirect('/student/profile')).toBe(false)
      expect(consumePostLoginRedirect('student')).toBeNull()
    })
  })
})
