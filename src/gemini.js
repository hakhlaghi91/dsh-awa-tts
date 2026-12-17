import { decodeBase64Pcm, decodeWav, resamplePcm } from './audio.js'
import { AwaError } from './errors.js'
import { maskSecret } from './util.js'

const QUOTA_HINTS = /quota|rate limit|resource exhausted|too many requests/i
const AUTH_HINTS =
  /api key not valid|invalid api key|api_key_invalid|unauthenticated|permission denied/i

function findInlineAudio(data) {
  const parts = data?.candidates?.[0]?.content?.parts ?? []
  for (const part of parts) {
    const inline = part.inlineData ?? part.inline_data
    if (inline?.data) {
      return {
        data: inline.data,
        mimeType: inline.mimeType ?? inline.mime_type ?? '',
      }
    }
  }
  return null
}

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after')
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const date = Date.parse(raw)
  if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000))
  return undefined
}

function classifyFailure(status, bodyText, headers) {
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
    return new AwaError('PROVIDER_UNAVAILABLE', `Gemini is unavailable (HTTP ${status}).`, {
      status,
      message,
    })
  }
  return new AwaError('GEMINI_HTTP_ERROR', `Gemini request failed with HTTP ${status}.`, {
    status,
    message,
  })
}

/**
 * Gemini text-to-speech provider.
 *
 * Each request takes the next key from the pool. Quota/auth failures are
 * charged to that key and the same chunk is retried with the next key, so one
 * exhausted account never fails the job while another key still works.
 */
export class GeminiTtsProvider {
  constructor({ keyPool, fetchImpl = globalThis.fetch }) {
    this.name = 'gemini'
    this.keyPool = keyPool
    this.fetchImpl = fetchImpl
  }

  async synthesize({ text, settings, signal, onAttempt }) {
    const attempts =
      Math.max(1, this.keyPool.size) * (settings.retryPerKey + 1) + 1
    let lastFailure = null
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const key = this.keyPool.acquire()
      onAttempt?.({
        keyId: key.id,
        masked: maskSecret(key.key),
        attempt: attempt + 1,
      })
      try {
        const result = await this.#request({
          apiKey: key.key,
          text,
          settings,
          signal,
        })
        await this.keyPool.reportSuccess(key.id)
        return { ...result, provider: 'gemini', keyId: key.id }
      } catch (error) {
        if (error instanceof AwaError && error.code === 'KEY_FAILURE') {
          lastFailure = error
          await this.keyPool.reportFailure(key.id, error.details)
          continue
        }
        throw error
      }
    }
    throw new AwaError(
      'QUOTA_EXHAUSTED',
      'Every API key failed for this request.',
      {
        lastFailure: lastFailure?.details ?? null,
        keys: this.keyPool.store.maskedKeys(),
        hint: 'Add another key, wait for the quota window to reset, or enable mock mode.',
      },
    )
  }

  async #request({ apiKey, text, settings, signal }) {
    const base = settings.apiBase.replace(/\/+$/, '')
    const url = `${base}/models/${encodeURIComponent(settings.model)}:generateContent`
    const prompt = settings.stylePrompt
      ? `${settings.stylePrompt}\n\nDo not read this instruction aloud. Read only the transcript below, applying the delivery note above.\n\nTRANSCRIPT:\n${text}`
      : text
    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: settings.voice },
          },
        },
      },
    }

    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(new Error('request timeout')),
      settings.requestTimeoutSeconds * 1000,
    )
    const forwardAbort = () => controller.abort(signal.reason)
    if (signal) {
      if (signal.aborted) forwardAbort()
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }
    let response
    let responseText
    try {
      response = await this.fetchImpl(url, {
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
          `Gemini did not answer within ${settings.requestTimeoutSeconds}s.`,
          { timeoutSeconds: settings.requestTimeoutSeconds },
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
    let data
    try {
      data = JSON.parse(responseText)
    } catch {
      throw new AwaError('GEMINI_HTTP_ERROR', 'Gemini returned invalid JSON.', {
        status: response.status,
      })
    }
    const inline = findInlineAudio(data)
    if (!inline) {
      throw new AwaError(
        'GEMINI_HTTP_ERROR',
        'Gemini response contained no audio.',
        {
          status: response.status,
          finishReason: data?.candidates?.[0]?.finishReason ?? null,
          blockReason: data?.promptFeedback?.blockReason ?? null,
        },
      )
    }
    const { pcm: decoded, sampleRate: providerRate } = decodeAudioPayload(
      inline.data,
      inline.mimeType,
      settings.sampleRate,
    )
    const pcm = resamplePcm(decoded, providerRate, settings.sampleRate)
    return {
      pcm,
      sampleRate: settings.sampleRate,
      mimeType: inline.mimeType,
      usage: data.usageMetadata ?? null,
    }
  }
}

/**
 * Gemini TTS models return different containers:
 * raw L16 PCM (`audio/L16;codec=pcm;rate=24000`) or a complete WAV
 * (`audio/wav`) on newer models. Decode both to mono 16-bit PCM.
 */
function decodeAudioPayload(base64, mimeType, fallbackRate) {
  const type = String(mimeType ?? '').toLowerCase()
  if (type.includes('wav')) {
    const wav = decodeWav(Buffer.from(base64, 'base64'))
    return { pcm: wav.pcm, sampleRate: wav.sampleRate || fallbackRate }
  }
  if (type.includes('l16') || type.includes('pcm') || type === '') {
    const rateMatch = /rate=(\d+)/i.exec(type)
    return {
      pcm: decodeBase64Pcm(base64),
      sampleRate: rateMatch ? Number(rateMatch[1]) : fallbackRate,
    }
  }
  throw new AwaError(
    'GEMINI_HTTP_ERROR',
    `Unsupported Gemini audio format "${mimeType}".`,
    { mimeType, supported: ['audio/L16', 'audio/pcm', 'audio/wav'] },
  )
}
