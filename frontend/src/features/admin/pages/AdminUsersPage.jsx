import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  Check,
  Globe,
  Search,
  Shield,
  ShieldOff,
  UserCheck,
  UserX,
  Users,
  Wallet,
  X,
} from 'lucide-react'
import AdminPageHeader from '../components/AdminPageHeader'
import AdminPagination from '../components/AdminPagination'
import AdminStatusBadge from '../components/AdminStatusBadge'
import EmptyState from '../../../shared/components/EmptyState'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import Drawer from '../../../shared/components/Drawer'
import FormField from '../../../shared/components/FormField'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'
import { SkeletonTable } from '../../../shared/components/SkeletonLoader'
import Spinner from '../../../shared/components/Spinner'
import { ToastContainer } from '../../../shared/components/Toast'
import { useDebounce } from '../../../shared/hooks/useDebounce'
import { useStickyScrollPadding } from '../../../shared/hooks/useStickyScrollPadding'
import { useToast } from '../../../shared/hooks/useToast'
import { DEBOUNCE_DELAYS, PAGINATION } from '../../../shared/constants/constants'
import { getApiError } from '../../../shared/utils/apiError'
import { creditActivityLabel } from '../../../shared/utils/credits'
import { focusFirstInvalidField } from '../../../shared/utils/formA11y'
import { formatDate, formatDateTime } from '../utils/formatDate'
import secureStorage from '../../../shared/utils/secureStorage'
import {
  adjustAdminCredits,
  getAdminCreditTransactions,
  getAdminUserDetail,
  getAdminUsers,
  updateAdminUser,
  verifyAdminEmployer,
} from '../api/adminApi'

const PAGE_SIZE = PAGINATION.DEFAULT_PAGE_SIZE
const TRANSACTION_LIMIT = 100

const errorBannerClass =
  'mb-4 flex items-start gap-3 rounded-card border border-error/25 bg-error/10 p-4 text-caption text-error-ink'

function getRoleAction(role) {
  if (role === 'student') {
    return { label: 'Credits', icon: Wallet }
  }
  if (role === 'employer') {
    return { label: 'Company', icon: Building2 }
  }
  return { label: 'Account', icon: Shield }
}

function parseSafeWebsite(website) {
  if (!website || typeof website !== 'string') return null
  const trimmed = website.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) {
    return {
      href: trimmed,
      label: trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
    }
  }
  if (!/\s/.test(trimmed) && !trimmed.includes(':') && trimmed.includes('.')) {
    return {
      href: `https://${trimmed}`,
      label: trimmed.replace(/\/+$/, ''),
    }
  }
  return { href: null, label: trimmed }
}

function formatLocation(city, state) {
  const parts = [city, state].map((p) => (p ? String(p).trim() : '')).filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : ''
}

function UserDrawerHeader({ drawerUser, onClose }) {
  const headerRef = useRef(null)
  useStickyScrollPadding(headerRef, { edge: 'top' })

  return (
    <div
      ref={headerRef}
      className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-hairline bg-surface-overlay px-5 py-4"
    >
      <div className="min-w-0">
        <p className="text-overline uppercase text-primary">
          User account
        </p>
        <h2 className="mt-0.5 truncate font-display text-title text-ink">
          {drawerUser.name || drawerUser.email}
        </h2>
        <p className="mt-0.5 truncate text-[11px] text-ink-muted">
          {drawerUser.email} · <span className="capitalize">{drawerUser.role}</span>
        </p>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close user drawer"
        className="rounded-pill p-2 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink"
      >
        <X className="h-5 w-5" aria-hidden="true" />
      </button>
    </div>
  )
}

export default function AdminUsersPage() {
  const { toasts, removeToast, success: showSuccess, error: showError } = useToast()
  const currentUser = secureStorage.getItem('user')

  const [search, setSearch] = useState('')
  const debouncedSearch = useDebounce(search, DEBOUNCE_DELAYS.SEARCH)

  const [page, setPage] = useState(0)
  const [users, setUsers] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  const [pendingToggle, setPendingToggle] = useState(null)
  const [toggleLoading, setToggleLoading] = useState(false)

  const [drawerUser, setDrawerUser] = useState(null)
  const [drawerTransactions, setDrawerTransactions] = useState([])
  const [drawerApplicantId, setDrawerApplicantId] = useState(null)
  const [drawerBalance, setDrawerBalance] = useState(null)
  const [drawerEmployer, setDrawerEmployer] = useState(null)
  const [verifyingEmployer, setVerifyingEmployer] = useState(false)
  const [verifyError, setVerifyError] = useState('')
  const [drawerLoading, setDrawerLoading] = useState(false)
  const [drawerError, setDrawerError] = useState('')
  const [adjustAmount, setAdjustAmount] = useState('')
  const [adjustReason, setAdjustReason] = useState('')
  const [adjusting, setAdjusting] = useState(false)
  // A toast is deferred while the native drawer <dialog> is open, so credit
  // adjustment errors must be spoken inside the drawer itself.
  const [adjustError, setAdjustError] = useState('')
  const [adjustFieldErrors, setAdjustFieldErrors] = useState({})
  const [lastAdjustment, setLastAdjustment] = useState(null)
  const drawerRequestRef = useRef(0)
  const adjustAmountRef = useRef(null)
  const adjustReasonRef = useRef(null)

  useEffect(() => {
    let active = true
    setLoading(true)

    getAdminUsers({ skip: page * PAGE_SIZE, limit: PAGE_SIZE, search: debouncedSearch })
      .then((data) => {
        if (!active) return
        setUsers(data?.users || [])
        setTotal(data?.total || 0)
        setLoadError('')
      })
      .catch((err) => {
        if (!active) return
        // The table renders this as a banner: do not also toast it.
        setLoadError(getApiError(err, 'Unable to load users'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [page, debouncedSearch, showError])

  const handleSearchChange = (event) => {
    setSearch(event.target.value)
    setPage(0)
  }

  const openToggleDialog = (user) => {
    setPendingToggle({ user, nextActive: !user.is_active })
  }

  const confirmToggle = async () => {
    if (!pendingToggle) return
    const { user, nextActive } = pendingToggle
    setToggleLoading(true)
    try {
      const updated = await updateAdminUser(user.id, { is_active: nextActive })
      setUsers((prev) => prev.map((row) => (row.id === user.id ? { ...row, ...updated } : row)))
      setDrawerUser((prev) => (prev && prev.id === user.id ? { ...prev, ...updated } : prev))
      showSuccess(`${user.email} ${nextActive ? 'reactivated' : 'deactivated'}.`)
    } catch (err) {
      // Includes the backend's self-deactivation rejection.
      showError(getApiError(err, `Unable to ${nextActive ? 'reactivate' : 'deactivate'} this user`))
    } finally {
      setToggleLoading(false)
      setPendingToggle(null)
    }
  }

  const closeDrawer = useCallback(() => {
    drawerRequestRef.current += 1
    setDrawerUser(null)
    setDrawerEmployer(null)
    setVerifyingEmployer(false)
    setVerifyError('')
    setLastAdjustment(null)
    setDrawerError('')
    setAdjustError('')
    setAdjustFieldErrors({})
    setAdjustAmount('')
    setAdjustReason('')
  }, [])

  const openDrawer = async (user) => {
    const requestId = ++drawerRequestRef.current
    const applicantId = user.applicant_id ?? null
    setDrawerUser(user)
    setDrawerTransactions([])
    setDrawerApplicantId(applicantId)
    setDrawerBalance(null)
    setDrawerEmployer(null)
    setVerifyingEmployer(false)
    setVerifyError('')
    setDrawerError('')
    setAdjustError('')
    setAdjustFieldErrors({})
    setLastAdjustment(null)
    setAdjustAmount('')
    setAdjustReason('')

    if (user.role === 'student') {
      setDrawerLoading(true)
      try {
        const data = await getAdminCreditTransactions(
          applicantId != null
            ? { applicantId, limit: TRANSACTION_LIMIT }
            : { userId: user.id, limit: TRANSACTION_LIMIT }
        )
        if (requestId !== drawerRequestRef.current) return
        const transactions = data?.transactions || []
        setDrawerTransactions(transactions)
        setDrawerBalance(data?.current_credits ?? transactions[0]?.balance_after ?? null)
      } catch (err) {
        if (requestId !== drawerRequestRef.current) return
        // The drawer renders this inline: do not also toast it.
        setDrawerError(getApiError(err, 'Unable to load this user’s credit history'))
      } finally {
        if (requestId === drawerRequestRef.current) setDrawerLoading(false)
      }
      return
    }

    if (user.role === 'employer') {
      setDrawerLoading(true)
      try {
        const data = await getAdminUserDetail(user.id)
        if (requestId !== drawerRequestRef.current) return
        setDrawerEmployer(data?.employer ?? null)
        if (data) {
          setDrawerUser((prev) =>
            prev && prev.id === user.id
              ? {
                  ...prev,
                  name: data.name ?? prev.name,
                  email: data.email ?? prev.email,
                  is_active: data.is_active ?? prev.is_active,
                  is_verified: data.is_verified ?? prev.is_verified,
                  created_at: data.created_at ?? prev.created_at,
                }
              : prev
          )
        }
      } catch (err) {
        if (requestId !== drawerRequestRef.current) return
        // The drawer renders this inline: do not also toast it.
        setDrawerError(getApiError(err, 'Unable to load employer profile details'))
      } finally {
        if (requestId === drawerRequestRef.current) setDrawerLoading(false)
      }
      return
    }

    setDrawerLoading(false)
  }

  const handleToggleEmployerVerify = async () => {
    if (!drawerEmployer || verifyingEmployer) return
    const requestId = drawerRequestRef.current
    const employerId = drawerEmployer.id
    const companyName = drawerEmployer.company_name
    const nextVerified = !drawerEmployer.is_verified
    setVerifyingEmployer(true)
    setVerifyError('')
    try {
      const updated = await verifyAdminEmployer(employerId, nextVerified)
      if (requestId !== drawerRequestRef.current) return
      setDrawerEmployer((prev) =>
        prev && prev.id === employerId
          ? {
              ...prev,
              ...updated,
              is_verified: Boolean(updated?.is_verified ?? nextVerified),
            }
          : prev
      )
      showSuccess(`${companyName} ${nextVerified ? 'verified' : 'verification revoked'}.`)
    } catch (err) {
      if (requestId !== drawerRequestRef.current) return
      // A toast is deferred while the native drawer <dialog> is open, so show
      // employer verification errors inline inside the drawer.
      setVerifyError(getApiError(err, 'Unable to update employer verification'))
    } finally {
      if (requestId === drawerRequestRef.current) setVerifyingEmployer(false)
    }
  }

  const handleAdjustCredits = async (event) => {
    event.preventDefault()
    if (!drawerUser || !drawerApplicantId) return

    const amount = Number(adjustAmount)
    const reason = adjustReason.trim()

    // Never close the drawer on a validation failure: link each failing
    // control to its persistent inline error and focus the first invalid field.
    const nextErrors = {}
    if (!Number.isInteger(amount) || amount === 0) {
      nextErrors.amount = 'Enter a non-zero whole number of credits.'
    }
    if (reason.length < 10) {
      nextErrors.reason = 'Add a reason of at least 10 characters for the audit trail.'
    }
    if (Object.keys(nextErrors).length > 0) {
      setAdjustFieldErrors(nextErrors)
      setAdjustError('')
      focusFirstInvalidField(
        { amount: adjustAmountRef, reason: adjustReasonRef },
        nextErrors
      )
      return
    }

    setAdjustFieldErrors({})
    setAdjustError('')
    setAdjusting(true)
    const before = drawerBalance
    try {
      const result = await adjustAdminCredits({
        applicantId: drawerApplicantId,
        amount,
        reason,
      })
      const after = result?.current_credits ?? null
      setLastAdjustment({ before, after, amount })
      setDrawerBalance(after)
      if (result?.transaction) {
        setDrawerTransactions((prev) => [
          {
            ...result.transaction,
            applicant_id: drawerApplicantId,
            user_email: drawerUser.email,
          },
          ...prev,
        ])
      }
      showSuccess(
        `${amount > 0 ? 'Added' : 'Deducted'} ${Math.abs(amount)} credits for ${drawerUser.email}.`
      )
      setAdjustAmount('')
      setAdjustReason('')
    } catch (err) {
      setAdjustError(getApiError(err, 'Unable to adjust credits for this user'))
    } finally {
      setAdjusting(false)
    }
  }

  const adjustDisabled = !drawerApplicantId || adjusting
  const drawerRoleAction = drawerUser ? getRoleAction(drawerUser.role) : null
  const employerWebsite = parseSafeWebsite(drawerEmployer?.website)
  const employerLocation = formatLocation(
    drawerEmployer?.location_city,
    drawerEmployer?.location_state
  )

  return (
    <div className="pb-8">
      <AdminPageHeader
        title="Users"
        description="Search accounts, review access, and manage role-specific details."
      />

      <div className="surface-card mb-4 flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <label className="relative block w-full sm:max-w-md">
          <span className="sr-only">Search users by email or name</span>
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-subtle"
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={handleSearchChange}
            placeholder="Search by email or name"
            aria-label="Search users by email or name"
            className="app-input w-full !pl-9"
          />
        </label>
        <p role="status" className="text-caption text-ink-muted">
          {total} account{total === 1 ? '' : 's'} matching the current search
        </p>
      </div>

      {loadError && (
        <div className={errorBannerClass} role="alert">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{loadError}</span>
        </div>
      )}

      <div className="overflow-hidden rounded-panel border border-hairline bg-surface-raised shadow-soft-sm">
        {loading ? (
          <div className="p-4">
            <SkeletonTable rows={5} columns={5} />
          </div>
        ) : users.length === 0 ? (
          <EmptyState
            icon={Users}
            title="No users found"
            description="Try a different email or name, or clear the search."
          />
        ) : (
          <div
            className="overflow-x-auto"
            role="region"
            aria-labelledby="admin-users-caption"
            tabIndex={0}
          >
            {/* Focusable so keyboard users can scroll the overflow; named so
                screen readers can find the region. */}
            <table className="min-w-full text-left text-caption">
              <caption id="admin-users-caption" className="sr-only">
                User accounts matching the current search, with role, status, join date and actions
              </caption>
              <thead className="bg-surface-sunken text-ink-subtle uppercase tracking-[0.12em] text-overline">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold">User</th>
                  <th scope="col" className="hidden px-4 py-3 font-semibold md:table-cell">Role</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Status</th>
                  <th scope="col" className="hidden px-4 py-3 font-semibold md:table-cell">Joined</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => {
                  const isSelf = currentUser?.id === user.id
                  const cannotSelfDeactivate = isSelf && user.is_active
                  const { label: actionLabel, icon: ActionIcon } = getRoleAction(user.role)
                  const isDrawerSelected = drawerUser?.id === user.id
                  return (
                    <tr
                      key={user.id}
                      className={`border-b border-hairline transition-colors hover:bg-surface-sunken ${
                        isDrawerSelected ? 'bg-primary-500/5' : ''
                      }`}
                    >
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <p className="font-semibold text-ink">
                            {user.name || 'Unnamed user'}
                          </p>
                          {isSelf && (
                            <span className="rounded-pill border border-primary-500/20 bg-primary-500/10 px-2 py-0.5 text-[10px] font-semibold text-primary">
                              You
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] text-ink-muted">
                          {user.email}
                        </p>
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] capitalize text-ink-muted md:table-cell">
                        {user.role}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <AdminStatusBadge status={user.is_active ? 'active' : 'inactive'} />
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] text-ink-muted md:table-cell">
                        {formatDate(user.created_at)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => openDrawer(user)}
                            aria-label={`${actionLabel} for ${user.email}`}
                            className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5"
                          >
                            <ActionIcon className="h-3.5 w-3.5" aria-hidden="true" />
                            {actionLabel}
                          </button>
                          <button
                            type="button"
                            disabled={cannotSelfDeactivate}
                            onClick={() => openToggleDialog(user)}
                            aria-label={`${user.is_active ? 'Deactivate' : 'Reactivate'} ${user.email}`}
                            title={
                              cannotSelfDeactivate
                                ? 'Cannot deactivate your own account'
                                : `${user.is_active ? 'Deactivate' : 'Reactivate'} ${user.email}`
                            }
                            className={`inline-flex h-9 w-9 items-center justify-center rounded-card border transition-colors ${
                              cannotSelfDeactivate
                                ? 'cursor-not-allowed border-hairline bg-surface-sunken text-ink-subtle opacity-50'
                                : user.is_active
                                  ? 'border-error/25 bg-error/10 text-error-ink hover:bg-error/15'
                                  : 'border-success/25 bg-success/10 text-success-ink hover:bg-success/15'
                            }`}
                          >
                            {user.is_active ? (
                              <UserX className="h-4 w-4" aria-hidden="true" />
                            ) : (
                              <UserCheck className="h-4 w-4" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {users.length > 0 && (
          <AdminPagination
            page={page}
            pageSize={PAGE_SIZE}
            total={total}
            onPageChange={(next) => {
              setLoading(true)
              setPage(Math.max(0, next))
            }}
            loading={loading}
          />
        )}
      </div>

      <ConfirmDialog
        isOpen={Boolean(pendingToggle)}
        title={pendingToggle?.nextActive ? 'Reactivate user?' : 'Deactivate user?'}
        message={
          pendingToggle
            ? pendingToggle.nextActive
              ? `Reactivate ${pendingToggle.user.email}? They will be able to sign in again.`
              : `Deactivate ${pendingToggle.user.email}? They will be signed out and blocked from signing in until reactivated.`
            : ''
        }
        confirmLabel={pendingToggle?.nextActive ? 'Reactivate' : 'Deactivate'}
        destructive={!pendingToggle?.nextActive}
        loading={toggleLoading}
        onConfirm={confirmToggle}
        onClose={() => {
          if (!toggleLoading) setPendingToggle(null)
        }}
      />

      <Drawer
        isOpen={Boolean(drawerUser)}
        onClose={closeDrawer}
        title={
          drawerUser && drawerRoleAction
            ? `${drawerRoleAction.label} for ${drawerUser.email}`
            : undefined
        }
      >
        {drawerUser && (
          <ScrollableRegion
            label="User account details"
            className="flex h-full min-h-0 flex-col overflow-y-auto"
          >
            <UserDrawerHeader drawerUser={drawerUser} onClose={closeDrawer} />

            {drawerUser.role === 'student' ? (
              <div className="space-y-6 px-5 py-5">
                <section>
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-body font-bold text-ink">
                      Credit adjustments
                    </h3>
                    <AdminStatusBadge status={drawerUser.is_active ? 'active' : 'inactive'} />
                  </div>

                  <div
                    data-testid="credit-balance-summary"
                    className="flex items-center justify-between gap-3 rounded-card border border-hairline bg-surface-sunken p-4"
                  >
                    <div>
                      <p className="text-overline uppercase text-ink-subtle">
                        Before
                      </p>
                      <p
                        data-testid="balance-before"
                        className="mt-1 font-display text-title text-ink"
                      >
                        {lastAdjustment?.before ?? drawerBalance ?? '—'}
                      </p>
                    </div>
                    <ArrowRight className="h-5 w-5 text-ink-subtle" aria-hidden="true" />
                    <div className="text-right">
                      <p className="text-overline uppercase text-ink-subtle">
                        After
                      </p>
                      <p
                        data-testid="balance-after"
                        className="mt-1 font-display text-title text-ink"
                      >
                        {lastAdjustment?.after ?? drawerBalance ?? '—'}
                      </p>
                    </div>
                  </div>

                  {drawerLoading ? (
                    <p className="mt-2 text-[11px] text-ink-muted">
                      Loading credit account…
                    </p>
                  ) : (
                    <>
                      {!drawerApplicantId && (
                        <div className="mt-4 rounded-card border border-warning/25 bg-warning/10 p-3 text-[11px] text-warning-ink">
                          This student has not finished setting up their profile yet. Credit
                          adjustments will be available once profile setup is complete.
                        </div>
                      )}
                      {adjustError && (
                        <div className={`mt-4 ${errorBannerClass}`} role="alert">
                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                          <span>{adjustError}</span>
                        </div>
                      )}
                      <form onSubmit={handleAdjustCredits} noValidate className="mt-4 space-y-3">
                        <div
                          className={`grid grid-cols-1 gap-3 ${
                            drawerApplicantId ? 'sm:grid-cols-2' : ''
                          }`}
                        >
                          <FormField
                            ref={adjustAmountRef}
                            id="adjust-amount"
                            label="Amount"
                            labelClassName="mb-1 block text-caption font-semibold text-ink"
                            type="number"
                            value={adjustAmount}
                            onChange={(event) => {
                              setAdjustAmount(event.target.value)
                              if (adjustFieldErrors.amount) {
                                setAdjustFieldErrors((prev) => ({ ...prev, amount: '' }))
                              }
                            }}
                            min={-1000}
                            max={1000}
                            step={1}
                            required
                            disabled={!drawerApplicantId}
                            placeholder="e.g. 25 or -10"
                            error={adjustFieldErrors.amount}
                            className="app-input w-full disabled:cursor-not-allowed disabled:opacity-60"
                          />
                          {drawerApplicantId && (
                            <FormField
                              id="adjust-applicant"
                              label="Applicant"
                              labelClassName="mb-1 block text-caption font-semibold text-ink"
                              type="text"
                              value={`#${drawerApplicantId}`}
                              readOnly
                              aria-label="Applicant id"
                              className="app-input w-full opacity-70"
                            />
                          )}
                        </div>
                        <FormField
                          ref={adjustReasonRef}
                          id="adjust-reason"
                          as="textarea"
                          label="Reason (audit trail)"
                          labelClassName="mb-1 block text-caption font-semibold text-ink"
                          value={adjustReason}
                          onChange={(event) => {
                            setAdjustReason(event.target.value)
                            if (adjustFieldErrors.reason) {
                              setAdjustFieldErrors((prev) => ({ ...prev, reason: '' }))
                            }
                          }}
                          minLength={10}
                          maxLength={255}
                          rows={2}
                          required
                          disabled={!drawerApplicantId}
                          placeholder="At least 10 characters explaining this adjustment"
                          hint="Positive values add credits; negative values deduct. Every change is written to the audit log."
                          hintClassName="mt-1 text-[11px] text-ink-muted"
                          error={adjustFieldErrors.reason}
                          className="app-textarea w-full resize-y disabled:cursor-not-allowed disabled:opacity-60"
                        />
                        <button
                          type="submit"
                          disabled={adjustDisabled}
                          aria-busy={adjusting}
                          className="app-btn-primary app-btn-sm inline-flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {adjusting ? <Spinner className="h-4 w-4" /> : <Check className="h-4 w-4 shrink-0" />}
                          <span>Apply adjustment</span>
                        </button>
                      </form>
                    </>
                  )}
                </section>

                <section>
                  <h3 className="mb-2 text-body font-bold text-ink">
                    Recent transactions
                  </h3>
                  {drawerError && (
                    <div className={errorBannerClass} role="alert">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{drawerError}</span>
                    </div>
                  )}
                  {drawerTransactions.length === 0 && !drawerLoading ? (
                    <p className="rounded-card border border-hairline bg-surface-sunken p-3 text-[11px] text-ink-muted">
                      No credit transactions recorded for this user yet.
                    </p>
                  ) : (
                    <ul className="divide-y divide-hairline overflow-hidden rounded-card border border-hairline">
                      {drawerTransactions.slice(0, 20).map((tx) => (
                        <li key={tx.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <AdminStatusBadge status={tx.transaction_type} />
                              <span className="text-[11px] text-ink-muted">
                                {tx.activity_type && tx.activity_type.trim()
                                  ? creditActivityLabel(tx.activity_type)
                                  : 'Adjustment'}
                              </span>
                            </div>
                            <p className="mt-1 truncate text-[11px] text-ink-muted">
                              {tx.description || 'No description'}
                            </p>
                          </div>
                          <div className="shrink-0 text-right">
                            <p
                              className={`text-caption font-bold ${
                                Number(tx.amount) >= 0
                                  ? 'text-success-ink'
                                  : 'text-error-ink'
                              }`}
                            >
                              {Number(tx.amount) > 0 ? '+' : ''}
                              {tx.amount}
                            </p>
                            <p className="text-[10px] text-ink-subtle">
                              bal {tx.balance_after ?? '—'} · {formatDateTime(tx.created_at)}
                            </p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            ) : drawerUser.role === 'employer' ? (
              <div className="space-y-6 px-5 py-5">
                <section>
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-body font-bold text-ink">
                      Company profile
                    </h3>
                    <AdminStatusBadge status={drawerUser.is_active ? 'active' : 'inactive'} />
                  </div>

                  {drawerLoading ? (
                    <p className="rounded-card border border-hairline bg-surface-sunken p-4 text-caption text-ink-muted">
                      Loading company profile…
                    </p>
                  ) : drawerError ? (
                    <div className={errorBannerClass} role="alert">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{drawerError}</span>
                    </div>
                  ) : !drawerEmployer ? (
                    <p className="rounded-card border border-hairline bg-surface-sunken p-4 text-caption text-ink-muted">
                      This employer account has not set up a company profile yet.
                    </p>
                  ) : (
                    <>
                      <div className="space-y-3 rounded-card border border-hairline bg-surface-sunken p-4">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-semibold text-ink">
                              {drawerEmployer.company_name}
                            </p>
                            <p className="mt-0.5 text-[11px] text-ink-muted">
                              {employerLocation || 'Location not specified'}
                            </p>
                          </div>
                          <AdminStatusBadge
                            status={drawerEmployer.is_verified ? 'verified' : 'unverified'}
                          />
                        </div>

                        <div className="flex items-center gap-1.5 border-t border-hairline pt-2.5 text-caption">
                          <Globe className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
                          {employerWebsite ? (
                            employerWebsite.href ? (
                              <a
                                href={employerWebsite.href}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="truncate font-medium text-primary hover:underline"
                              >
                                {employerWebsite.label}
                              </a>
                            ) : (
                              <span className="truncate text-ink-muted">
                                {employerWebsite.label}
                              </span>
                            )
                          ) : (
                            <span className="text-ink-muted">No website listed</span>
                          )}
                        </div>
                      </div>

                      {verifyError && (
                        <div className={`mt-4 ${errorBannerClass}`} role="alert">
                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                          <span>{verifyError}</span>
                        </div>
                      )}

                      <div className="mt-4">
                        <button
                          type="button"
                          onClick={handleToggleEmployerVerify}
                          disabled={verifyingEmployer}
                          aria-busy={verifyingEmployer}
                          className={`${
                            drawerEmployer.is_verified ? 'app-btn-secondary' : 'app-btn-primary'
                          } app-btn-sm inline-flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60`}
                        >
                          {verifyingEmployer ? (
                            <Spinner className="h-4 w-4" />
                          ) : drawerEmployer.is_verified ? (
                            <ShieldOff className="h-4 w-4 shrink-0" aria-hidden="true" />
                          ) : (
                            <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                          )}
                          <span>
                            {drawerEmployer.is_verified ? 'Revoke verification' : 'Verify employer'}
                          </span>
                        </button>
                        <p className="mt-2 text-center text-[11px] text-ink-muted">
                          Verification status is recorded in the admin audit log.
                        </p>
                      </div>
                    </>
                  )}
                </section>

                <section className="border-t border-hairline pt-5">
                  <h3 className="mb-3 text-body font-bold text-ink">
                    Job listings
                  </h3>
                  <div
                    data-testid="employer-job-counts"
                    className="rounded-card border border-hairline bg-surface-raised p-4"
                  >
                    <div className="grid grid-cols-3 divide-x divide-hairline text-center">
                      <div className="px-2">
                        <p className="text-[11px] text-ink-muted">Pending</p>
                        <p
                          data-testid="employer-jobs-pending"
                          className="mt-0.5 font-display text-title text-ink"
                        >
                          {drawerEmployer?.job_counts?.pending ?? 0}
                        </p>
                      </div>
                      <div className="px-2">
                        <p className="text-[11px] text-ink-muted">Approved</p>
                        <p
                          data-testid="employer-jobs-approved"
                          className="mt-0.5 font-display text-title text-ink"
                        >
                          {drawerEmployer?.job_counts?.approved ?? 0}
                        </p>
                      </div>
                      <div className="px-2">
                        <p className="text-[11px] text-ink-muted">Total</p>
                        <p
                          data-testid="employer-jobs-total"
                          className="mt-0.5 font-display text-title text-ink"
                        >
                          {drawerEmployer?.job_counts?.total ?? 0}
                        </p>
                      </div>
                    </div>
                  </div>
                  <Link
                    to="/admin/jobs"
                    className="app-btn-secondary app-btn-sm mt-3 inline-flex w-full items-center justify-center"
                  >
                    Review listings in Jobs
                  </Link>
                </section>

                <section className="border-t border-hairline pt-5">
                  <h3 className="mb-3 text-body font-bold text-ink">
                    Account details
                  </h3>
                  <dl className="space-y-2.5 text-caption">
                    <div className="flex items-center justify-between py-0.5">
                      <dt className="text-ink-muted">Email verified</dt>
                      <dd className="font-medium text-ink">
                        {drawerUser.is_verified ? 'Yes' : 'No'}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between py-0.5">
                      <dt className="text-ink-muted">Joined</dt>
                      <dd className="font-medium text-ink">
                        {formatDate(drawerUser.created_at)}
                      </dd>
                    </div>
                  </dl>
                </section>
              </div>
            ) : (
              <div className="space-y-6 px-5 py-5">
                <section>
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-body font-bold text-ink">
                      Account summary
                    </h3>
                    <AdminStatusBadge status={drawerUser.is_active ? 'active' : 'inactive'} />
                  </div>
                  <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                    <dl className="space-y-2.5 text-caption">
                      <div className="flex items-center justify-between gap-3 py-0.5">
                        <dt className="text-ink-muted">Email</dt>
                        <dd className="truncate font-medium text-ink">{drawerUser.email}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3 py-0.5">
                        <dt className="text-ink-muted">Role</dt>
                        <dd className="font-medium capitalize text-ink">{drawerUser.role}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-3 py-0.5">
                        <dt className="text-ink-muted">Status</dt>
                        <dd className="font-medium text-ink">
                          {drawerUser.is_active ? 'Active' : 'Inactive'}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-3 py-0.5">
                        <dt className="text-ink-muted">Email verified</dt>
                        <dd className="font-medium text-ink">
                          {drawerUser.is_verified ? 'Yes' : 'No'}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-3 py-0.5">
                        <dt className="text-ink-muted">Joined</dt>
                        <dd className="font-medium text-ink">
                          {formatDate(drawerUser.created_at)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </section>
              </div>
            )}
          </ScrollableRegion>
        )}
      </Drawer>

      <ToastContainer toasts={toasts} removeToast={removeToast} />
    </div>
  )
}
