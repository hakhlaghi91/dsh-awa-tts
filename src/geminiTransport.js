import { AwaError } from './errors.js'
import { maskSecret } from './util.js'

const QUOTA_HINTS = /quota|rate limit|resource exhausted|too many requests/i
const AUTH_HINTS =
  /api key not valid|invalid api key|api_key_invalid|unauthenticated|permission denied/i

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after')
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const date = Date.parse(raw)
  if (Number.isFinite(date)) {
    return Math.max(0, Math.ceil((date - Date.now()) / 1000))
  }
  return undefined
}

export function classifyFailure(status, bodyText, headers) {
  let message = bodyText.slice(0, 1000)
  try {
    const parsed = JSON.parse(bodyText)
    message = parsed?.error?.message || message
  } catch {
    // keep the raw snippet
  }
  const retryAfterSeconds = parseRetryAfter(headers)
  if (
    status === 429 ||
    ((status === 400 || status === 403) && QUOTA_HINTS.test(message))
  ) {
    return new AwaError('KEY_FAILURE', 'Gemini rate limit or quota reached.', {
      status,
      message,
      retryAfterSeconds,
      permanent: false,
    })
  }
  if (status === 400 && AUTH_HINTS.test(message)) {
    return new AwaError('KEY_FAILURE', 'Gemini rejected this API key.', {
      status,
      message,
      retryAfterSeconds,
      permanent: true,
    })
  }
  if (status === 401 || status === 403) {
    return new AwaError('KEY_FAILURE', 'Gemini rejected this API key.', {
      status,
      message,
      retryAfterSeconds,
      permanent: AUTH_HINTS.test(message) || status === 401,
    })
  }
  if (status >= 500) {
    return new AwaError(
      'PROVIDER_UNAVAILABLE',
      `Gemini is unavailable (HTTP ${status}).`,
      { status, message },
    )
  }
  return new AwaError(
    'GEMINI_HTTP_ERROR',
    `Gemini request failed with HTTP ${status}.`,
    { status, message },
  )
}

/**
 * One JSON POST to Gemini with timeout and cancellation, returning the parsed
 * body. HTTP failures become structured AwaErrors that callers can classify.
 */
export async function postGeminiJson({
  apiKey,
  url,
  body,
  signal,
  timeoutSeconds = 300,
  fetchImpl = globalThis.fetch,
}) {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('request timeout')),
    timeoutSeconds * 1000,
  )
  const forwardAbort = () => controller.abort(signal.reason)
  if (signal) {
    if (signal.aborted) forwardAbort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  let response
  let responseText
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    responseText = await response.text()
  } catch (error) {
    if (signal?.aborted) {
      throw new AwaError('JOB_CANCELLED', 'The job was cancelled.')
    }
    if (controller.signal.aborted) {
      throw new AwaError(
        'REQUEST_TIMEOUT',
        `Gemini did not answer within ${timeoutSeconds}s.`,
        { timeoutSeconds },
      )
    }
    throw new AwaError('PROVIDER_UNAVAILABLE', 'Could not reach Gemini.', {
      cause: error instanceof Error ? error.message : String(error),
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }

  if (!response.ok) {
    throw classifyFailure(response.status, responseText, response.headers)
  }
  try {
    return JSON.parse(responseText)
  } catch {
    throw new AwaError('GEMINI_HTTP_ERROR', 'Gemini returned invalid JSON.', {
      status: response.status,
    })
  }
}

/**
 * Run `request(apiKey)` against the next healthy key, rotating on quota/auth
 * failures. Returns the request result plus the key id that served it.
 */
export async function withKeyRotation({
  keyPool,
  signal,
  onAttempt,
  attempts,
  request,
}) {
  let lastFailure = null
  const total = Math.max(1, attempts)
  for (let attempt = 0; attempt < total; attempt += 1) {
    if (signal?.aborted) {
      throw new AwaError('JOB_CANCELLED', 'The job was cancelled.')
    }
    const key = keyPool.acquire()
    onAttempt?.({
      keyId: key.id,
      masked: maskSecret(key.key),
      attempt: attempt + 1,
    })
    try {
      const result = await request(key.key)
      await keyPool.reportSuccess(key.id)
      return { ...result, keyId: key.id }
    } catch (error) {
      if (error instanceof AwaError && error.code === 'KEY_FAILURE') {
        lastFailure = error
        await keyPool.reportFailure(key.id, error.details)
        continue
      }
      throw error
    }
  }
  throw new AwaError('QUOTA_EXHAUSTED', 'Every API key failed for this request.', {
    lastFailure: lastFailure?.details ?? null,
    keys: keyPool.store.maskedKeys(),
    hint: 'Add another key, wait for the quota window to reset, or enable mock mode.',
  })
}
