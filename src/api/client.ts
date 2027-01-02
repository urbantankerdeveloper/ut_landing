import { useAuthStore } from '../stores/authStore'
import { useServerStatusStore } from '../stores/serverStatusStore'
import { notifyError, notifySuccess, describeError, markReported } from '../utils/notify'
import { resolveWriteMessage } from '../content/writeMessages'
import { API_URL } from '../lib/apiBase'
import { ApiError } from './errors'
import { performSignOutCleanup } from '../services/signOutCleanup'

export { ApiError }

// silent: true skips the toast for calls whose failure the screen handles itself (for example, a session check).
// successMessage overrides the default saved text for a write that succeeds.
export type ApiRequestInit = RequestInit & { silent?: boolean; successMessage?: string; timeoutMs?: number }
type PhoneVerificationHandler = () => Promise<boolean>

const REQUEST_TIMEOUT_MS = 12_000
// The first call after an API instance wakes can fail or be slow. Only idempotent GETs are retried.
const MAX_GET_ATTEMPTS = 3
const RETRY_BASE_DELAY_MS = 800
// A request still pending after this long shows the "waking up the server" notice.
const SLOW_REQUEST_MS = 3_000
let refreshInFlight: Promise<string | null> | null = null
let phoneVerificationHandler: PhoneVerificationHandler | null = null

export function registerPhoneVerificationHandler(handler: PhoneVerificationHandler) {
  phoneVerificationHandler = handler
  return () => {
    if (phoneVerificationHandler === handler) phoneVerificationHandler = null
  }
}

function authHeaders() {
  const token = useAuthStore.getState().accessToken
  return token ? { Authorization: `Bearer ${token}` } : {}
}

function createTimedSignal(externalSignal?: AbortSignal | null, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs)
  const relayAbort = () => controller.abort(externalSignal?.reason)
  if (externalSignal?.aborted) relayAbort()
  else externalSignal?.addEventListener('abort', relayAbort, { once: true })
  return {
    signal: controller.signal,
    dispose: () => {
      window.clearTimeout(timeout)
      externalSignal?.removeEventListener('abort', relayAbort)
    },
  }
}

async function refreshSession() {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      const timed = createTimedSignal()
      try {
        const response = await fetch(`${API_URL}/auth/refresh`, {
          method: 'POST',
          credentials: 'include',
          signal: timed.signal,
        })
        if (!response.ok) return null
        const body = await response.json() as { accessToken?: string; token?: string }
        const token = body.accessToken ?? body.token
        if (!token) return null
        useAuthStore.getState().setAccessToken(token)
        return token
      } finally {
        timed.dispose()
      }
    })().finally(() => { refreshInFlight = null })
  }
  return refreshInFlight
}

function isNetworkFailure(error: unknown) {
  if (error instanceof ApiError) return false
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')
}

function waitBeforeRetry(delayMs: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      window.clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function apiFetch<T>(path: string, init: ApiRequestInit = {}, retry = true): Promise<T> {
  const { silent, successMessage, timeoutMs, ...requestInit } = init
  const method = (requestInit.method ?? 'GET').toUpperCase()
  const write = method !== 'GET' ? resolveWriteMessage(method, path) : undefined
  let phoneVerificationRetryAttempted = false
  try {
    let result: T
    try {
      result = await requestWithRetries<T>(path, requestInit, retry, timeoutMs)
    } catch (error) {
      if (phoneVerificationRetryAttempted
        || !(error instanceof ApiError)
        || error.code !== 'PHONE_NOT_VERIFIED'
        || path.startsWith('/auth/')
        || !phoneVerificationHandler) throw error
      phoneVerificationRetryAttempted = true
      const verified = await phoneVerificationHandler()
      if (!verified) throw error
      result = await requestWithRetries<T>(path, requestInit, retry, timeoutMs)
    }
    // Successful writes confirm to the user for every role. Reads stay quiet.
    if (write && !write.silent && !silent) notifySuccess(successMessage ?? write.message)
    return result
  } catch (error) {
    if (!silent && !requestInit.signal?.aborted) notifyError(describeError(error))
    markReported(error)
    throw error
  }
}

async function requestWithRetries<T>(path: string, init: RequestInit, retry: boolean, timeoutMs?: number): Promise<T> {
  const isIdempotent = (init.method ?? 'GET').toUpperCase() === 'GET'
  let slow = false
  const slowTimer = window.setTimeout(() => {
    slow = true
    useServerStatusStore.getState().markSlow()
  }, SLOW_REQUEST_MS)
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await apiFetchOnce<T>(path, init, retry, timeoutMs)
      } catch (error) {
        const canRetry = isIdempotent && attempt < MAX_GET_ATTEMPTS && isNetworkFailure(error) && !init.signal?.aborted
        if (!canRetry) throw error
        await waitBeforeRetry(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), init.signal)
      }
    }
  } finally {
    window.clearTimeout(slowTimer)
    if (slow) useServerStatusStore.getState().markSettled()
  }
}

async function apiFetchOnce<T>(path: string, init: RequestInit, retry: boolean, timeoutMs?: number, refreshAttempted = false): Promise<T> {
  const auth = useAuthStore.getState()
  if (auth.user?.id?.startsWith('test-only-')) {
    throw new ApiError(
      'Test-only sessions cannot access the live API.',
      403,
      undefined,
      'TEST_LOGIN_API_DISABLED',
    )
  }
  if (retry && auth.user && !auth.accessToken && !path.startsWith('/auth/')) {
    if (!await refreshSession()) return apiFetchOnce<T>(path, init, false, timeoutMs)
  }

  const timed = createTimedSignal(init.signal, timeoutMs)
  try {
    const headers = new Headers(init.headers)
    if (typeof init.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
    const authorization = authHeaders().Authorization
    if (authorization && !headers.has('Authorization')) headers.set('Authorization', authorization)
    const response = await fetch(`${API_URL}${path}`, { ...init, headers, credentials: 'include', signal: timed.signal })
    if (response.status === 401 && !path.startsWith('/auth/')) {
      if (refreshAttempted) {
        if (hasSession) await performSignOutCleanup()
      } else if (retry) {
        let refreshed: string | null = null
        try {
          refreshed = await refreshSession()
        } catch (error) {
          if (timed.signal.aborted) throw timed.signal.reason ?? error
        }
        if (refreshed) return await apiFetchOnce<T>(path, init, false, timeoutMs, true)
        if (hasSession) await performSignOutCleanup()
      }
    }
    if (!response.ok) {
      let message = `Request failed: ${response.status}`
      let serverMessage: string | undefined
      let code: string | undefined
      let retryAfterSeconds: number | undefined
      try {
        const body = await response.json() as { error?: unknown; code?: unknown; retryAfter?: unknown; retryAfterSeconds?: unknown }
        if (typeof body.error === 'string' && body.error.trim()) {
          message = body.error
          serverMessage = body.error
        }
        if (typeof body.code === 'string') code = body.code
        const bodyRetryAfter = body.retryAfterSeconds ?? body.retryAfter
        if (typeof bodyRetryAfter === 'number' && Number.isFinite(bodyRetryAfter)) retryAfterSeconds = bodyRetryAfter
        else if (typeof bodyRetryAfter === 'string' && /^\d+$/.test(bodyRetryAfter)) retryAfterSeconds = Number(bodyRetryAfter)
      } catch {
        // Keep the HTTP status message when the server did not return JSON.
      }
      const retryAfterHeader = response.headers.get('Retry-After')
      if (retryAfterSeconds === undefined && retryAfterHeader) {
        const seconds = Number(retryAfterHeader)
        if (Number.isFinite(seconds)) retryAfterSeconds = Math.max(0, seconds)
        else {
          const date = Date.parse(retryAfterHeader)
          if (Number.isFinite(date)) retryAfterSeconds = Math.max(0, Math.ceil((date - Date.now()) / 1000))
        }
      }
      throw new ApiError(message, response.status, serverMessage, code, retryAfterSeconds)
    }
    if (response.status === 204) return undefined as T
    return response.json() as Promise<T>
  } finally { timed.dispose() }
}
