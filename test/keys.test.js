import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AwaError } from '../src/errors.js'
import { GeminiTtsProvider } from '../src/gemini.js'
import { KeyPool } from '../src/keys.js'
import { SettingsStore } from '../src/settings.js'
import { encodeWav } from '../src/audio.js'

const withStore = async (run) => {
  const dir = await mkdtemp(join(tmpdir(), 'awa-keys-'))
  try {
    const store = new SettingsStore({ dataDir: dir })
    await store.load()
    await run(store)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const settings = (overrides = {}) => ({
  model: 'test-model',
  voice: 'Kore',
  stylePrompt: '',
  apiBase: 'https://example.test/v1beta',
  sampleRate: 24000,
  requestTimeoutSeconds: 10,
  retryPerKey: 1,
  ...overrides,
})

const audioResponse = (pcm, rate = 24000) => {
  const data = Buffer.alloc(pcm.length * 2)
  for (let i = 0; i < pcm.length; i += 1) data.writeInt16LE(pcm[i], i * 2)
  return JSON.stringify({
    candidates: [
      {
        content: {
          parts: [
            {
              inlineData: {
                mimeType: `audio/L16;codec=pcm;rate=${rate}`,
                data: data.toString('base64'),
              },
            },
          ],
        },
      },
    ],
    usageMetadata: { totalTokenCount: 10 },
  })
}

const wavResponse = (pcm, rate = 16000) =>
  JSON.stringify({
    candidates: [
      {
        content: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/wav',
                data: encodeWav(pcm, rate).toString('base64'),
              },
            },
          ],
        },
      },
    ],
  })

const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => body,
})

test('rotates to the next key after a 429', async () => {
  await withStore(async (store) => {
    const first = await store.addKey({ key: 'AIzaFIRSTKEY0001', label: 'one' })
    const second = await store.addKey({ key: 'AIzaSECONDKEY0002', label: 'two' })
    const pool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
    const seen = []
    const fetchImpl = async (_url, init) => {
      const key = init.headers['x-goog-api-key']
      seen.push(key)
      if (key === first.key) {
        return response(429, JSON.stringify({ error: { message: 'quota exceeded' } }), {
          'retry-after': '0',
        })
      }
      return response(200, audioResponse(new Int16Array([1, 2, 3, 4])))
    }
    const provider = new GeminiTtsProvider({ keyPool: pool, fetchImpl })
    const result = await provider.synthesize({ text: 'سلام', settings: settings() })
    assert.deepEqual(seen, [first.key, second.key])
    assert.equal(result.keyId, second.id)
    assert.equal(result.pcm.length, 4)
    assert.equal(result.provider, 'gemini')

    const keys = store.maskedKeys()
    assert.equal(keys.find((key) => key.id === first.id).state.status, 'cooling')
    assert.equal(keys.find((key) => key.id === second.id).state.status, 'available')
    assert.ok(keys.every((key) => !key.masked.includes('FIRSTKEY')))
  })
})

test('reports QUOTA_EXHAUSTED when every key is cooling', async () => {
  await withStore(async (store) => {
    await store.addKey({ key: 'AIzaONLYKEY00001' })
    const pool = new KeyPool({ store, cooldownSeconds: 120, maxFailures: 3 })
    const fetchImpl = async () =>
      response(429, JSON.stringify({ error: { message: 'rate limit' } }))
    const provider = new GeminiTtsProvider({ keyPool: pool, fetchImpl })
    await assert.rejects(
      provider.synthesize({ text: 'سلام', settings: settings() }),
      (error) =>
        error instanceof AwaError &&
        error.code === 'QUOTA_EXHAUSTED' &&
        error.details.retryAfterSeconds > 0,
    )
  })
})

test('marks an invalid key exhausted instead of cooling it', async () => {
  await withStore(async (store) => {
    const entry = await store.addKey({ key: 'AIzaBROKENKEY000' })
    const pool = new KeyPool({ store, cooldownSeconds: 1, maxFailures: 3 })
    const fetchImpl = async () =>
      response(401, JSON.stringify({ error: { message: 'API key not valid' } }))
    const provider = new GeminiTtsProvider({ keyPool: pool, fetchImpl })
    await assert.rejects(
      provider.synthesize({ text: 'سلام', settings: settings() }),
      (error) => error instanceof AwaError && error.code === 'QUOTA_EXHAUSTED',
    )
    const [key] = store.maskedKeys()
    assert.equal(key.id, entry.id)
    assert.equal(key.state.status, 'exhausted')
  })
})

test('surfaces non-key provider failures without retrying', async () => {
  await withStore(async (store) => {
    await store.addKey({ key: 'AIzaGOODKEY00001' })
    const pool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      return response(400, JSON.stringify({ error: { message: 'bad voice' } }))
    }
    const provider = new GeminiTtsProvider({ keyPool: pool, fetchImpl })
    await assert.rejects(
      provider.synthesize({ text: 'سلام', settings: settings() }),
      (error) => error instanceof AwaError && error.code === 'GEMINI_HTTP_ERROR',
    )
    assert.equal(calls, 1)
  })
})

test('fails clearly when no key is configured', async () => {
  await withStore(async (store) => {
    const pool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
    const provider = new GeminiTtsProvider({ keyPool: pool })
    await assert.rejects(
      provider.synthesize({ text: 'سلام', settings: settings() }),
      (error) => error instanceof AwaError && error.code === 'NO_API_KEYS',
    )
  })
})

test('decodes WAV audio from newer TTS models and resamples it', async () => {
  await withStore(async (store) => {
    await store.addKey({ key: 'AIzaWAVKEY000001' })
    const pool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
    const source = new Int16Array(1600)
    for (let i = 0; i < source.length; i += 1) source[i] = (i % 100) * 50
    const fetchImpl = async () => response(200, wavResponse(source, 16000))
    const provider = new GeminiTtsProvider({ keyPool: pool, fetchImpl })
    const result = await provider.synthesize({ text: 'سلام', settings: settings() })
    assert.equal(result.mimeType, 'audio/wav')
    assert.equal(result.pcm.length, Math.round(source.length * 1.5))
    assert.ok(rms(result.pcm) > 0)
  })
})

const rms = (pcm) => {
  let sum = 0
  for (const sample of pcm) sum += sample * sample
  return Math.sqrt(sum / pcm.length)
}

test('falls back to GEMINI_API_KEY when no stored key exists', async () => {
  await withStore(async (store) => {
    const previous = process.env.GEMINI_API_KEY
    process.env.GEMINI_API_KEY = 'AIzaENVKEY000001'
    try {
      const pool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
      assert.equal(pool.size, 1)
      const entry = pool.acquire()
      assert.equal(entry.id, 'env')
      assert.equal(entry.key, 'AIzaENVKEY000001')
      await pool.reportSuccess('env')
      // Nothing was persisted to the key store.
      assert.equal(store.maskedKeys().length, 0)
    } finally {
      if (previous === undefined) delete process.env.GEMINI_API_KEY
      else process.env.GEMINI_API_KEY = previous
    }
  })
})
