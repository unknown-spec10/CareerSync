import { useState, useEffect } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import secureStorage, { checkSessionValidity } from '../utils/secureStorage'
import { getAuthToken } from '../utils/authToken'
import { endSession } from '../utils/session'
import { getDashboardPath, savePostLoginRedirect } from '../utils/navigation'
import LoadingTransition from './LoadingTransition'

export default function ProtectedRoute({ children, allowedRoles = [] }) {
  const location = useLocation()
  const [loading, setLoading] = useState(true)
  const [isValid, setIsValid] = useState(false)
  const [redirectPath, setRedirectPath] = useState(null)

  useEffect(() => {
    const targetPath = `${location.pathname}${location.search || ''}${location.hash || ''}`

    // Every branch below that rejects the session ends it through
    // `endSession()`: that is the same teardown as an explicit logout, so a
    // token that expired here cannot leave the previous account's `credits` or
    // `user` entries behind for the next sign-in.
    if (!checkSessionValidity()) {
      savePostLoginRedirect(targetPath)
      endSession()
      setRedirectPath('/login?reason=session_expired')
      setLoading(false)
      return
    }

    const token = getAuthToken()
    const user = secureStorage.getItem('user')

    if (!token || !user) {
      savePostLoginRedirect(targetPath)
      setRedirectPath('/login')
      setLoading(false)
      return
    }

    try {
      // Check token expiration
      const payload = JSON.parse(atob(token.split('.')[1]))
      const exp = payload.exp * 1000

      if (Date.now() >= exp) {
        console.warn('Token expired')
        savePostLoginRedirect(targetPath)
        endSession()
        setRedirectPath('/login?reason=session_expired')
        setLoading(false)
        return
      }

      // Check if user has required role
      if (allowedRoles.length > 0 && !allowedRoles.includes(user.role)) {
        // Wrong role: go to the role's own dashboard. A role with no portal
        // resolves to the explicit no-portal screen (never a student route its
        // guard would reject and leave blank).
        setRedirectPath(getDashboardPath(user.role, '/no-portal'))
        setLoading(false)
        return
      }

      // All checks passed
      setIsValid(true)
      setLoading(false)
    } catch (err) {
      // Invalid user data, clear and redirect
      console.error('Auth validation error:', err)
      savePostLoginRedirect(targetPath)
      endSession()
      setRedirectPath('/login?reason=session_expired')
      setLoading(false)
    }
  }, [allowedRoles, location.pathname, location.search, location.hash])

  // Show loading transition
  if (loading) {
    return <LoadingTransition isLoading={true} />
  }

  // Redirect if needed
  if (redirectPath) {
    return <Navigate to={redirectPath} replace />
  }

  // Render children if valid
  return isValid ? children : null
}
