import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { KeyPool } from '../src/keys.js'
import { ModelDiscovery } from '../src/modelDiscovery.js'
import { SettingsStore } from '../src/settings.js'

const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => body,
})

const withStore = async (run) => {
  const dir = await mkdtemp(join(tmpdir(), 'awa-discovery-'))
  try {
    const store = new SettingsStore({ dataDir: dir })
    await store.load()
    await run(store)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const settings = {
  apiBase: 'https://example.test/v1beta',
  requestTimeoutSeconds: 10,
}

test('discovers TTS and text models once and caches the result', async () => {
  await withStore(async (store) => {
    await store.addKey({ key: 'AIzaDISCOVERY01' })
    const keyPool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
    let calls = 0
    const fetchImpl = async (url) => {
      calls += 1
      assert.match(url, /\/models\?pageSize=500$/)
      return response(
        200,
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash-preview-tts', displayName: 'Gemini 2.5 Flash TTS' },
            { name: 'models/gemini-3.8-flash-tts', displayName: 'Gemini 3.8 Flash TTS' },
            { name: 'models/gemini-2.5-pro-preview-tts' },
            { name: 'models/gemini-3.5-flash-lite' },
            { name: 'models/gemini-3.8-flash' },
            { name: 'models/gemini-3.8-flash-image' },
          ],
        }),
      )
    }
    const discovery = new ModelDiscovery({ keyPool, fetchImpl })
    const first = await discovery.list({ settings })
    assert.equal(first.source, 'gemini')
    assert.equal(first.cached, false)
    assert.deepEqual(
      first.models.map((model) => model.id),
      ['gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts'],
    )
    assert.deepEqual(first.textModels, ['gemini-3.8-flash', 'gemini-3.5-flash-lite'])

    const second = await discovery.list({ settings })
    assert.equal(second.cached, true)
    assert.equal(calls, 1)
  })
})

test('falls back to the static catalog when discovery fails', async () => {
  await withStore(async (store) => {
    await store.addKey({ key: 'AIzaDISCOVERY02' })
    const keyPool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
    const discovery = new ModelDiscovery({
      keyPool,
      fetchImpl: async () => {
        throw new Error('offline')
      },
    })
    const result = await discovery.list({ settings })
    assert.equal(result.source, 'static')
    assert.equal(result.models.length, 4)
    assert.match(result.warning, /offline/)
  })
})
