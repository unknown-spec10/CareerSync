/**
 * API Retry Utility with exponential backoff.
 *
 * SAFETY RULE — do not break this: the interceptor only retries **idempotent**
 * requests (GET/HEAD/OPTIONS) plus 429 responses (rate-limited: the server did
 * not process the request). A retried write can duplicate real work — a timed-out
 * `POST /api/interview/start` that had already committed produces a second
 * session and a second credit charge — so a write must opt in explicitly with
 * `{ retryable: true }` and only when the server treats it idempotently.
 */

const DEFAULT_RETRY_CONFIG = {
  maxRetries: 3,
  initialDelay: 1000, // 1 second
  maxDelay: 10000, // 10 seconds
  backoffMultiplier: 2,
  retryableStatuses: [408, 429, 500, 502, 503, 504],
  retryableErrors: ['ECONNABORTED', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT'],
}

const IDEMPOTENT_METHODS = ['get', 'head', 'options']

/**
 * Request outcomes the UI has already answered: a cancelled read (the user
 * navigated, a page superseded its own fetch) and a 4xx whose message the
 * caller renders inline. Neither is an incident, so neither belongs at
 * `console.error` level or in a retry loop. Network failures and 5xx are not
 * in this set — those stay logged and, where safe, retried.
 */
export const isRequestAborted = (error) => {
  if (!error) return false
  if (error.code === 'ERR_CANCELED' || error.name === 'CanceledError')
    return true
  return (
    error.config?.signal?.aborted === true ||
    error.response?.config?.signal?.aborted === true
  )
}

export const isHandledClientError = (error) => {
  const status = Number(error?.response?.status)
  return isRequestAborted(error) || (status >= 400 && status < 500)
}

/** Log a failure at the level its handling deserves, keeping the user-facing error intact. */
export const logApiFailure = (label, error) => {
  if (isHandledClientError(error)) console.warn(label, error)
  else console.error(label, error)
}

/**
 * A retry must not be able to duplicate a write.
 * - idempotent methods: always eligible
 * - 429: the request was rejected before processing, so any method is safe
 * - anything else: only with an explicit `retryable: true` on the request config
 */
export const mayRetryRequest = (config = {}, error) => {
  if (config.noRetry === true) return false
  const method = String(config.method || 'get').toLowerCase()
  if (IDEMPOTENT_METHODS.includes(method)) return true
  if (config.retryable === true) return true
  return error?.response?.status === 429
}

/**
 * Calculate exponential backoff delay
 */
const calculateDelay = (attempt, config) => {
  const delay =
    config.initialDelay * Math.pow(config.backoffMultiplier, attempt)
  return Math.min(delay, config.maxDelay)
}

/**
 * Determine if error is retryable
 */
const isRetryable = (error, config) => {
  // A cancellation is a deliberate outcome, never a transient failure — even
  // on a GET or a request that opted into write retries.
  if (isRequestAborted(error)) return false

  // Network errors
  if (!error.response && error.code) {
    return config.retryableErrors.includes(error.code)
  }

  // HTTP status codes
  if (error.response) {
    return config.retryableStatuses.includes(error.response.status)
  }

  return false
}

/**
 * Wait for specified duration
 */
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Retry a request with exponential backoff
 * @param {Function} requestFn - Async function that makes the request
 * @param {Object} config - Retry configuration
 * @returns {Promise} - Response or throws error after max retries
 */
export const retryRequest = async (requestFn, config = {}) => {
  const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...config }
  let lastError = null

  for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
    try {
      // First attempt or retry
      const response = await requestFn()
      return response
    } catch (error) {
      lastError = error

      // Check if we should retry
      if (attempt < retryConfig.maxRetries && isRetryable(error, retryConfig)) {
        const delay = calculateDelay(attempt, retryConfig)
        console.warn(
          `Request failed (attempt ${attempt + 1}/${retryConfig.maxRetries + 1}). ` +
            `Retrying in ${delay}ms...`,
          error.message,
        )
        await wait(delay)
        continue
      }

      // Max retries reached or error not retryable
      throw error
    }
  }

  // Should never reach here, but just in case
  throw lastError
}

/**
 * Create a retryable version of an axios instance
 */
export const makeRetryable = (axiosInstance, config = {}) => {
  // Intercept requests and add retry logic
  axiosInstance.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = error.config

      // Avoid infinite retry loops
      if (originalRequest._retry) {
        return Promise.reject(error)
      }

      // Check if retryable
      if (
        isRetryable(error, { ...DEFAULT_RETRY_CONFIG, ...config }) &&
        mayRetryRequest(originalRequest, error)
      ) {
        originalRequest._retry = true
        originalRequest._retryCount = (originalRequest._retryCount || 0) + 1

        if (
          originalRequest._retryCount <=
          (config.maxRetries || DEFAULT_RETRY_CONFIG.maxRetries)
        ) {
          const delay = calculateDelay(originalRequest._retryCount - 1, {
            ...DEFAULT_RETRY_CONFIG,
            ...config,
          })

          console.warn(
            `Request failed (attempt ${originalRequest._retryCount}). ` +
              `Retrying in ${delay}ms...`,
          )

          await wait(delay)
          return axiosInstance(originalRequest)
        }
      }

      return Promise.reject(error)
    },
  )

  return axiosInstance
}

export default retryRequest
