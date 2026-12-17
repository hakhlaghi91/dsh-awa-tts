import { TTS_MODELS } from './catalog.js'
import { classifyFailure, withKeyRotation } from './geminiTransport.js'
import { DEFAULT_TEXT_MODELS } from './textModel.js'

const versionOf = (id) => {
  const match = /gemini-(\d+)(?:\.(\d+))?/i.exec(id)
  return match ? [Number(match[1]), Number(match[2] || 0)] : [0, 0]
}

const compareModels = (a, b) => {
  const [aMajor, aMinor] = versionOf(a.id ?? a)
  const [bMajor, bMinor] = versionOf(b.id ?? b)
  if (aMajor !== bMajor) return bMajor - aMajor
  if (aMinor !== bMinor) return bMinor - aMinor
  const rank = (model) => {
    const id = model.id ?? model
    return /pro/i.test(id) ? 2 : /lite/i.test(id) ? 1 : 0
  }
  return rank(a) - rank(b)
}

const describeModel = (id, displayName) => ({
  id,
  label: displayName?.trim() || id,
  hint: /lite/i.test(id)
    ? 'سریع و کم‌هزینه؛ مناسب تولید حجیم'
    : 'کیفیت بالاتر؛ سهمیهٔ روزانه محدود',
})

const isTtsModel = (id) => /tts/i.test(id) && !/pro/i.test(id)
const isTextModel = (id) =>
  /flash/i.test(id) &&
  !/tts|image|embedding|live|audio|video|native|omni|computer|robotics/i.test(id)

/**
 * Discovers TTS and text models from the Gemini model list, caching the result.
 * Falls back to the static catalog when no key works or the request fails.
 */
export class ModelDiscovery {
  constructor({ keyPool, fetchImpl = globalThis.fetch, ttlMs = 3600_000 }) {
    this.keyPool = keyPool
    this.fetchImpl = fetchImpl
    this.ttlMs = ttlMs
    this.cache = null
    this.cacheAt = 0
  }

  async list({ refresh = false, settings, signal }) {
    if (!refresh && this.cache && Date.now() - this.cacheAt < this.ttlMs) {
      return { ...this.cache, cached: true, warning: null }
    }
    try {
      const json = await withKeyRotation({
        keyPool: this.keyPool,
        signal,
        attempts: Math.max(1, this.keyPool.size) * 2 + 1,
        request: async (apiKey) => {
          const url = `${settings.apiBase.replace(/\/+$/, '')}/models?pageSize=500`
          const timeout = AbortSignal.timeout(
            Math.max(10, settings.requestTimeoutSeconds) * 1000,
          )
          const response = await this.fetchImpl(url, {
            headers: { 'x-goog-api-key': apiKey },
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          })
          const text = await response.text()
          if (!response.ok) {
            throw classifyFailure(response.status, text, response.headers)
          }
          return JSON.parse(text)
        },
      })
      const ids = (json.models ?? [])
        .map((model) => ({
          id: String(model.name ?? '').replace(/^models\//, ''),
          displayName: model.displayName,
        }))
        .filter((model) => model.id)
      const models = ids
        .filter((model) => isTtsModel(model.id))
        .map((model) => describeModel(model.id, model.displayName))
        .sort(compareModels)
      const textModels = ids
        .filter((model) => isTextModel(model.id))
        .map((model) => model.id)
        .sort(compareModels)
        .slice(0, 8)
      this.cache = {
        models: models.length > 0 ? models : TTS_MODELS,
        textModels: textModels.length > 0 ? textModels : [...DEFAULT_TEXT_MODELS],
        source: 'gemini',
        fetchedAt: new Date().toISOString(),
      }
      this.cacheAt = Date.now()
      return { ...this.cache, cached: false, warning: null }
    } catch (error) {
      if (this.cache) {
        return { ...this.cache, cached: true, warning: error.message }
      }
      return {
        models: TTS_MODELS,
        textModels: [...DEFAULT_TEXT_MODELS],
        source: 'static',
        fetchedAt: null,
        cached: false,
        warning: error.message,
      }
    }
  }
}
