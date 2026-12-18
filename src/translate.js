import { AwaError } from './errors.js'
import { parseSrt, serializeSrt } from './srt.js'
import { TextGenerator } from './textModel.js'

/** Translation styles offered to callers. */
export const TRANSLATE_STYLES = Object.freeze([
  { id: 'colloquial', label: 'فارسی عامیانه', hint: 'روان و محاوره‌ای، مثل گفتار روزمره' },
  { id: 'formal', label: 'فارسی رسمی', hint: 'رسمی و کتابی اما روان' },
])

const STYLE_INSTRUCTION = {
  colloquial:
    'Translate into natural, colloquial Persian (فارسی عامیانه) as Iranians actually speak; keep it smooth and idiomatic, not bookish.',
  formal:
    'Translate into clear, formal Persian (فارسی رسمی، روان و حرفه‌ای).',
}

/** Split cues into groups that fit one model request. */
export function groupCues(cues, maxChars = 2500) {
  const groups = []
  let current = null
  for (const cue of cues) {
    if (current && current.chars + cue.text.length + 1 > maxChars) {
      groups.push(current.cues)
      current = null
    }
    if (!current) current = { cues: [], chars: 0 }
    current.cues.push(cue)
    current.chars += cue.text.length + 1
  }
  if (current) groups.push(current.cues)
  return groups
}

function buildPrompt(cues, style) {
  return [
    'You are a professional subtitle translator.',
    STYLE_INSTRUCTION[style] ?? STYLE_INSTRUCTION.colloquial,
    '',
    'Rules:',
    '- Keep exactly the same cue indexes; never merge, split, add or remove cues.',
    '- Translate the meaning naturally; do not explain or transliterate.',
    '- Keep numbers, names and technical terms as they are normally written in Persian.',
    '- Output STRICT JSON only, no markdown:',
    '{"cues":[{"index":1,"text":"..."}]}',
    '',
    'CUES:',
    ...cues.map((cue) => `${cue.index}. ${cue.text.replace(/\s+/g, ' ')}`),
  ].join('\n')
}

/** Parse a translator's JSON reply into an index → text map. */
export function parseTranslationOutput(raw, expectedIndexes) {
  const text = String(raw ?? '')
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) {
    throw new AwaError('TRANSLATION_ERROR', 'The translator did not return JSON.', {
      preview: text.slice(0, 200),
    })
  }
  let parsed
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new AwaError('TRANSLATION_ERROR', 'The translator JSON is malformed.', {
      preview: text.slice(0, 200),
    })
  }
  const rows = Array.isArray(parsed) ? parsed : parsed.cues
  if (!Array.isArray(rows)) {
    throw new AwaError(
      'TRANSLATION_ERROR',
      'The translator JSON has no "cues" array.',
      { keys: Object.keys(parsed).slice(0, 10) },
    )
  }
  const byIndex = new Map()
  for (const row of rows) {
    const index = Number(row?.index)
    if (!expectedIndexes.has(index) || byIndex.has(index)) continue
    const value = String(row?.text ?? '').trim()
    if (value) byIndex.set(index, value)
  }
  const missing = [...expectedIndexes].filter((index) => !byIndex.has(index))
  if (missing.length > 0) {
    throw new AwaError(
      'TRANSLATION_ERROR',
      'Some cues were not translated.',
      { missing: missing.slice(0, 20), missingCount: missing.length },
    )
  }
  return byIndex
}

const translateGroupWithGemini = async ({
  cues,
  style,
  settings,
  keyPool,
  fetchImpl,
  model,
}) => {
  const generator = new TextGenerator({ keyPool, fetchImpl })
  const result = await generator.generate({
    prompt: buildPrompt(cues, style),
    settings,
    model: model ?? settings.translateModel,
  })
  return { text: result.text, model: result.model, keyId: result.keyId }
}

const isLoopback = (url) =>
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(url)

/** List models from the DSH-model endpoint (OpenAI-compatible /models). */
export async function discoverDshModels({
  settings,
  fetchImpl = globalThis.fetch,
  signal,
}) {
  const base = String(settings.dshModelBaseUrl ?? '').trim().replace(/\/+$/, '')
  if (!base) {
    throw new AwaError(
      'DSH_MODEL_NOT_CONFIGURED',
      'dshModelBaseUrl is empty.',
      { setting: 'dshModelBaseUrl' },
    )
  }
  const envName = String(settings.dshApiKeyEnv ?? 'SUBQ_API_KEY').trim()
  const apiKey = process.env[envName] ?? ''
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {}
  const timeout = AbortSignal.timeout(15000)
  let response
  try {
    response = await fetchImpl(`${base}/models`, {
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (error) {
    throw new AwaError('DSH_MODEL_ERROR', 'Could not reach the DSH model endpoint.', {
      cause: error instanceof Error ? error.message : String(error),
      baseUrl: base,
    })
  }
  const text = await response.text()
  if (!response.ok) {
    let message = text.slice(0, 500)
    try { message = JSON.parse(text)?.error?.message ?? message } catch {}
    throw new AwaError('DSH_MODEL_ERROR', `Listing models failed with HTTP ${response.status}.`, { status: response.status, message, baseUrl: base })
  }
  let data
  try { data = JSON.parse(text) } catch {
    throw new AwaError('DSH_MODEL_ERROR', 'The DSH model endpoint returned invalid JSON.')
  }
  const models = (data?.data ?? data?.models ?? [])
    .map((item) => (typeof item === 'string' ? item : item?.id))
    .filter(Boolean)
  return { baseUrl: base, modelCount: models.length, models }
}

const translateGroupWithDshModel = async ({
  cues,
  style,
  settings,
  fetchImpl,
  signal,
  model,
}) => {
  const base = String(settings.dshModelBaseUrl ?? '').trim().replace(/\/+$/, '')
  const effectiveModel = model ?? settings.dshModelName
  const envName = String(settings.dshApiKeyEnv ?? 'SUBQ_API_KEY').trim()
  const apiKey = process.env[envName] ?? ''
  if (!base) {
    throw new AwaError(
      'DSH_MODEL_NOT_CONFIGURED',
      'dshModelBaseUrl is empty, so the DSH model method is unavailable.',
      { setting: 'dshModelBaseUrl', hint: 'Set it to the OpenAI-compatible endpoint of your DSH model provider.' },
    )
  }
  if (!apiKey && !isLoopback(base)) {
    throw new AwaError(
      'DSH_MODEL_NOT_CONFIGURED',
      `Environment variable ${envName} is not set.`,
      {
        setting: 'dshApiKeyEnv',
        hint: `Export ${envName} in the server environment, or use the Gemini method with a key in Awa's store. If the server was started outside the dsh-awa-tts plugin, restart it from the Plugins card so DSH provider credentials are shared.`,
      },
    )
  }
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(signal.reason)
  if (signal) {
    if (signal.aborted) forwardAbort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  const timer = setTimeout(
    () => controller.abort(new Error('timeout')),
    (settings.requestTimeoutSeconds ?? 300) * 1000,
  )
  let response
  let body
  try {
    response = await (fetchImpl ?? globalThis.fetch)(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: effectiveModel,
        messages: [{ role: 'user', content: buildPrompt(cues, style) }],
      }),
      signal: controller.signal,
    })
    body = await response.text()
  } catch (error) {
    if (signal?.aborted) throw new AwaError('JOB_CANCELLED', 'The request was cancelled.')
    if (controller.signal.aborted) {
      throw new AwaError('REQUEST_TIMEOUT', 'The DSH model did not answer in time.')
    }
    throw new AwaError('DSH_MODEL_ERROR', 'Could not reach the DSH model endpoint.', {
      cause: error instanceof Error ? error.message : String(error),
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
  if (!response.ok) {
    let message = body.slice(0, 500)
    try {
      message = JSON.parse(body)?.error?.message ?? message
    } catch {
      // keep the raw snippet
    }
    throw new AwaError(
      'DSH_MODEL_ERROR',
      `The DSH model request failed with HTTP ${response.status}.`,
      { status: response.status, message },
    )
  }
  let data
  try {
    data = JSON.parse(body)
  } catch {
    throw new AwaError('DSH_MODEL_ERROR', 'The DSH model returned invalid JSON.')
  }
  const output = data?.choices?.[0]?.message?.content
  if (typeof output !== 'string' || !output.trim()) {
    throw new AwaError('DSH_MODEL_ERROR', 'The DSH model returned no text.', {
      model: settings.dshModelName,
    })
  }
  return { text: output, model: effectiveModel, keyId: null }
}

/**
 * Translate every cue of an SRT while preserving its timings.
 *
 * method "gemini" uses the project's rotating Gemini keys; method "dsh" uses an
 * OpenAI-compatible endpoint configured for the DSH model.
 */
export async function translateSrt({
  srt,
  settings,
  keyPool,
  method = 'gemini',
  model,
  style = 'colloquial',
  fetchImpl,
  signal,
}) {
  if (method !== 'gemini' && method !== 'dsh') {
    throw new AwaError('VALIDATION_ERROR', `Unknown translation method "${method}".`, {
      field: 'method',
      allowed: ['gemini', 'dsh'],
    })
  }
  if (!TRANSLATE_STYLES.some((item) => item.id === style)) {
    throw new AwaError('VALIDATION_ERROR', `Unknown translation style "${style}".`, {
      field: 'style',
      allowed: TRANSLATE_STYLES.map((item) => item.id),
    })
  }
  const cues = parseSrt(srt)
  const groups = groupCues(cues, settings.translateBatchChars ?? 2500)
  const translated = new Map()
  const models = new Set()
  for (const group of groups) {
    if (signal?.aborted) {
      throw new AwaError('JOB_CANCELLED', 'The request was cancelled.')
    }
    const expected = new Set(group.map((cue) => cue.index))
    const result =
      method === 'dsh'
        ? await translateGroupWithDshModel({ cues: group, style, settings, fetchImpl, signal, model })
        : await translateGroupWithGemini({
            cues: group,
            style,
            settings,
            keyPool,
            fetchImpl,
            model,
          })
    models.add(result.model)
    for (const [index, text] of parseTranslationOutput(result.text, expected)) {
      translated.set(index, text)
    }
  }
  const output = cues.map((cue) => ({
    ...cue,
    text: translated.get(cue.index) ?? cue.text,
  }))
  return {
    method,
    model: [...models].join(', '),
    style,
    batchCount: groups.length,
    cueCount: cues.length,
    srt: serializeSrt(output),
  }
}
