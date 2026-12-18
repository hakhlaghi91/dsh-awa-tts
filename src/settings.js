import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AwaError } from './errors.js'
import { isPlainObject, maskSecret, newId, writeJsonAtomic } from './util.js'
import { TONE_PRESET_IDS } from './style.js'
import { LANGUAGE_IDS } from './catalog.js'

export const DEFAULT_SETTINGS = Object.freeze({
  /** Gemini TTS model used for every request. */
  model: 'gemini-3.8-flash-tts',
  /** Prebuilt Gemini voice name. */
  voice: 'Kore',
  /** Explicit spoken language; auto lets the model detect it. */
  language: 'auto',
  /** Reading style preset (see GET /api/providers). */
  tonePreset: 'none',
  /** Custom tone instruction; overrides the preset when non-empty. */
  tonePrompt: '',
  /** Low-level extra style instruction. */
  stylePrompt: '',
  /** Let a text model choose an emotion per subtitle cue. */
  autoEmotion: false,
  /** Gemini text model used for emotion tagging. */
  emotionModel: 'gemini-3.5-flash-lite',
  /** Cues per tagging request. */
  emotionBatchSize: 120,
  /** Tagger expressiveness, 1 (sparse) to 5 (dense). */
  emotionIntensity: 3,
  /** Do not start a style-driven chunk shorter than this. */
  minStyleChunkSeconds: 5,
  /** Python interpreter that provides youtube-transcript-api and yt-dlp. */
  pythonBin: '',
  ytdlpBinary: '',
  ytdlpExtraArgs: [],
  /** Preferred subtitle language for extraction; auto picks the original. */
  subtitleLanguage: 'auto',
  /** Timeout for one subtitle extraction command. */
  extractionTimeoutSeconds: 120,
  /** Gemini text model used for SRT translation. */
  translateModel: 'gemini-3.5-flash-lite',
  /** Translation voice: colloquial or formal Persian. */
  translateStyle: 'colloquial',
  /** Cues are grouped up to this many characters per translation request. */
  translateBatchChars: 2500,
  /** OpenAI-compatible endpoint for the "same model as DSH" method. */
  dshModelBaseUrl: 'https://api.subq.ai/v1',
  /** Model id sent to that endpoint. */
  dshModelName: 'subq-savant-1.4',
  /** Environment variable holding that endpoint's API key. */
  dshApiKeyEnv: 'SUBQ_API_KEY',
  /** Optional explicit path to the DSH profile cordis patch. */
  dshConfigPath: '',
  /** REST base URL; overridable for proxies and tests. */
  apiBase: 'https://generativelanguage.googleapis.com/v1beta',
  /** Soft target for the estimated spoken duration of one TTS request. */
  targetChunkSeconds: 240,
  /** Hard character cap for one TTS request (Gemini TTS input limit is 8192 tokens). */
  maxChunkChars: 6000,
  /** Reading-rate assumption used for chunking and duration estimates. */
  charsPerSecond: 13,
  /** Timeline/output sample rate in Hz. */
  sampleRate: 24000,
  /** Maximum time compression/expansion applied to a chunk (0.25 = ±25%). */
  maxTimeStretch: 0.25,
  /** A single TTS request never waits longer than this. */
  requestTimeoutSeconds: 300,
  /** Attempts per key before moving to the next one. */
  retryPerKey: 1,
  /** Cooldown for a rate-limited key. */
  keyCooldownSeconds: 60,
  /** How many keys may be marked exhausted before they are all unusable. */
  maxKeyFailures: 3,
  /** Jobs processed in parallel. */
  concurrency: 1,
  /** Generate a synthetic tone instead of calling Gemini (for tests/demos). */
  mock: false,
  /** Keep generated WAV files on disk. */
  keepJobAudio: true,
  /** Final container: wav (lossless) or mp3. */
  outputFormat: 'wav',
  /** MP3 bitrate in kbps. */
  mp3Bitrate: 64,
  /** Maximum log rows retained per job. */
  logLimit: 2000,
})

const RULES = {
  model: { type: 'string', minLength: 1, maxLength: 200 },
  voice: { type: 'string', minLength: 1, maxLength: 100 },
  language: { type: 'string', values: LANGUAGE_IDS },
  tonePreset: { type: 'string', values: TONE_PRESET_IDS },
  tonePrompt: { type: 'string', maxLength: 2000 },
  stylePrompt: { type: 'string', maxLength: 2000 },
  autoEmotion: { type: 'boolean' },
  emotionModel: { type: 'string', minLength: 1, maxLength: 200 },
  emotionBatchSize: { type: 'number', min: 20, max: 400, integer: true },
  emotionIntensity: { type: 'number', min: 1, max: 5, integer: true },
  minStyleChunkSeconds: { type: 'number', min: 0, max: 60 },
  pythonBin: { type: 'string', maxLength: 500 },
  ytdlpBinary: { type: 'string', maxLength: 500 },
  ytdlpExtraArgs: { type: 'array', items: { type: 'string', maxLength: 2000 }, maxItems: 64 },
  subtitleLanguage: { type: 'string', maxLength: 50 },
  extractionTimeoutSeconds: { type: 'number', min: 10, max: 600, integer: true },
  translateModel: { type: 'string', minLength: 1, maxLength: 200 },
  translateStyle: { type: 'string', values: ['colloquial', 'formal'] },
  translateBatchChars: { type: 'number', min: 500, max: 8000, integer: true },
  dshModelBaseUrl: { type: 'string', maxLength: 300 },
  dshModelName: { type: 'string', minLength: 1, maxLength: 200 },
  dshApiKeyEnv: { type: 'string', minLength: 1, maxLength: 100 },
  dshConfigPath: { type: 'string', maxLength: 500 },
  apiBase: { type: 'url' },
  targetChunkSeconds: { type: 'number', min: 10, max: 480 },
  maxChunkChars: { type: 'number', min: 200, max: 8000, integer: true },
  charsPerSecond: { type: 'number', min: 4, max: 40 },
  sampleRate: { type: 'number', min: 8000, max: 48000, integer: true },
  maxTimeStretch: { type: 'number', min: 0, max: 0.5 },
  requestTimeoutSeconds: { type: 'number', min: 10, max: 900 },
  retryPerKey: { type: 'number', min: 0, max: 5, integer: true },
  keyCooldownSeconds: { type: 'number', min: 0, max: 3600 },
  maxKeyFailures: { type: 'number', min: 1, max: 100, integer: true },
  concurrency: { type: 'number', min: 1, max: 4, integer: true },
  mock: { type: 'boolean' },
  keepJobAudio: { type: 'boolean' },
  outputFormat: { type: 'string', values: ['wav', 'mp3'] },
  mp3Bitrate: { type: 'number', min: 32, max: 160, integer: true },
  logLimit: { type: 'number', min: 100, max: 100000, integer: true },
}

function validateSetting(name, value) {
  const rule = RULES[name]
  if (!rule) {
    throw new AwaError('VALIDATION_ERROR', `Unknown setting "${name}".`, {
      setting: name,
      allowed: Object.keys(RULES),
    })
  }
  if (rule.values) {
    if (typeof value !== 'string' || !rule.values.includes(value)) {
      throw new AwaError('VALIDATION_ERROR', `Setting "${name}" must be one of the allowed values.`, {
        setting: name,
        allowed: rule.values,
        received: value,
      })
    }
    return value
  }
  if (rule.type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new AwaError('VALIDATION_ERROR', `Setting "${name}" must be a boolean.`, { setting: name, received: typeof value })
    }
    return value
  }
  if (rule.type === 'array') {
    if (!Array.isArray(value)) {
      throw new AwaError('VALIDATION_ERROR', `Setting "${name}" must be an array.`, { setting: name, received: typeof value })
    }
    if (value.length > (rule.maxItems ?? Infinity)) {
      throw new AwaError('VALIDATION_ERROR', `Setting "${name}" has too many items.`, { setting: name, maxItems: rule.maxItems ?? null })
    }
    return value.map((item) => {
      if (rule.items?.type === 'string' && typeof item !== 'string') {
        throw new AwaError('VALIDATION_ERROR', `Setting "${name}" accepts strings only.`, { setting: name })
      }
      const text = String(item)
      if (text.length > (rule.items?.maxLength ?? Infinity)) {
        throw new AwaError('VALIDATION_ERROR', `Setting "${name}" has an item that is too long.`, { setting: name })
      }
      return text
    })
  }
  if (rule.type === 'string' || rule.type === 'url') {
    if (typeof value !== 'string') {
      throw new AwaError('VALIDATION_ERROR', `Setting "${name}" must be a string.`, { setting: name, received: typeof value })
    }
    const text = value.trim()
    if (rule.type === 'url') {
      try {
        const url = new URL(text)
        if (!/^https?:$/.test(url.protocol)) throw new Error('protocol')
      } catch {
        throw new AwaError('VALIDATION_ERROR', `Setting "${name}" must be an http(s) URL.`, { setting: name })
      }
    }
    if (text.length < (rule.minLength ?? 0) || text.length > (rule.maxLength ?? Infinity)) {
      throw new AwaError('VALIDATION_ERROR', `Setting "${name}" has an invalid length.`, {
        setting: name,
        minLength: rule.minLength ?? 0,
        maxLength: rule.maxLength ?? null,
      })
    }
    return text
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AwaError('VALIDATION_ERROR', `Setting "${name}" must be a finite number.`, { setting: name, received: typeof value })
  }
  if (rule.integer && !Number.isInteger(value)) {
    throw new AwaError('VALIDATION_ERROR', `Setting "${name}" must be an integer.`, { setting: name })
  }
  if (value < rule.min || value > rule.max) {
    throw new AwaError('VALIDATION_ERROR', `Setting "${name}" is out of range.`, {
      setting: name,
      min: rule.min,
      max: rule.max,
      received: value,
    })
  }
  return value
}

/** Validate a partial settings patch over a base without persisting it. */
export function mergeSettings(base, patch) {
  if (!isPlainObject(patch)) {
    throw new AwaError('VALIDATION_ERROR', 'Settings patch must be a JSON object.')
  }
  const next = { ...base }
  for (const [name, value] of Object.entries(patch)) {
    next[name] = validateSetting(name, value)
  }
  return next
}

function validateKey(key) {
  if (typeof key !== 'string') {
    throw new AwaError('VALIDATION_ERROR', 'API key must be a string.')
  }
  const text = key.trim()
  if (text.length < 8 || text.length > 512 || /\s/.test(text)) {
    throw new AwaError('VALIDATION_ERROR', 'API key must be 8-512 visible characters without whitespace.')
  }
  return text
}

/**
 * Persistent settings and API-key state under one data directory.
 * Settings live in settings.json; keys in keys.json (mode 0600).
 */
export class SettingsStore {
  constructor({ dataDir }) {
    this.dataDir = dataDir
    this.settingsPath = join(dataDir, 'settings.json')
    this.keysPath = join(dataDir, 'keys.json')
    this.settings = { ...DEFAULT_SETTINGS }
    this.keys = []
    this.loaded = false
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.settingsPath, 'utf8'))
      this.settings = { ...DEFAULT_SETTINGS, ...parsed }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    try {
      const parsed = JSON.parse(await readFile(this.keysPath, 'utf8'))
      this.keys = Array.isArray(parsed.keys) ? parsed.keys : []
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    this.loaded = true
  }

  get() {
    return { ...this.settings }
  }

  async update(patch) {
    if (!isPlainObject(patch)) {
      throw new AwaError('VALIDATION_ERROR', 'Settings patch must be a JSON object.')
    }
    const next = mergeSettings(this.settings, patch)
    this.settings = next
    await writeJsonAtomic(this.settingsPath, next)
    return this.get()
  }

  async reset() {
    this.settings = { ...DEFAULT_SETTINGS }
    await writeJsonAtomic(this.settingsPath, this.settings)
    return this.get()
  }

  async saveKeys() {
    await writeJsonAtomic(this.keysPath, { keys: this.keys })
  }

  async addKey({ key, label }) {
    const value = validateKey(key)
    if (this.keys.some((entry) => entry.key === value)) {
      throw new AwaError('VALIDATION_ERROR', 'This API key is already configured.')
    }
    const entry = {
      id: newId('key', 4),
      label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : null,
      key: value,
      createdAt: new Date().toISOString(),
      state: {
        status: 'available',
        failures: 0,
        cooldownUntil: null,
        lastUsedAt: null,
        lastError: null,
      },
    }
    this.keys.push(entry)
    await this.saveKeys()
    return entry
  }

  async removeKey(id) {
    const index = this.keys.findIndex((entry) => entry.id === id)
    if (index < 0) throw new AwaError('NOT_FOUND', `API key "${id}" was not found.`)
    const [removed] = this.keys.splice(index, 1)
    await this.saveKeys()
    return removed
  }

  async resetKey(id) {
    const entry = this.keys.find((item) => item.id === id)
    if (!entry) throw new AwaError('NOT_FOUND', `API key "${id}" was not found.`)
    entry.state = { status: 'available', failures: 0, cooldownUntil: null, lastUsedAt: null, lastError: null }
    await this.saveKeys()
    return entry
  }

  maskedKeys() {
    return this.keys.map((entry) => ({
      id: entry.id,
      label: entry.label,
      masked: maskSecret(entry.key),
      createdAt: entry.createdAt,
      state: { ...entry.state },
    }))
  }
}
