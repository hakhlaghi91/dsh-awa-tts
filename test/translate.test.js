import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { KeyPool } from '../src/keys.js'
import { SettingsStore } from '../src/settings.js'
import {
  discoverDshModels,
  groupCues,
  parseTranslationOutput,
  translateSrt,
} from '../src/translate.js'

const SRT = `1
00:00:00,000 --> 00:00:02,000
Hello world.

2
00:00:02,000 --> 00:00:04,000
How are you?
`

const settings = {
  apiBase: 'https://example.test/v1beta',
  retryPerKey: 1,
  requestTimeoutSeconds: 10,
  translateModel: 'test-model',
  translateBatchChars: 2500,
  dshModelBaseUrl: 'https://dsh.test/v1',
  dshModelName: 'dsh-model',
  dshApiKeyEnv: 'AWA_TEST_DSH_KEY',
}

const geminiResponse = (cues) =>
  JSON.stringify({
    candidates: [
      { content: { parts: [{ text: JSON.stringify({ cues }) }] } },
    ],
  })

test('groups cues by character budget', () => {
  const cues = [
    { index: 1, text: 'a'.repeat(40) },
    { index: 2, text: 'b'.repeat(40) },
    { index: 3, text: 'c'.repeat(40) },
  ]
  assert.deepEqual(
    groupCues(cues, 100).map((group) => group.length),
    [2, 1],
  )
})

test('parses translation JSON and rejects incomplete output', () => {
  const map = parseTranslationOutput(
    '```json\n{"cues":[{"index":1,"text":"سلام"}]}\n```',
    new Set([1]),
  )
  assert.equal(map.get(1), 'سلام')
  assert.throws(
    () =>
      parseTranslationOutput('{"cues":[{"index":1,"text":"سلام"}]}', new Set([1, 2])),
    (error) => error.code === 'TRANSLATION_ERROR',
  )
  assert.throws(
    () => parseTranslationOutput('no json', new Set([1])),
    (error) => error.code === 'TRANSLATION_ERROR',
  )
})

test('translates with rotating Gemini keys and keeps timings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'awa-translate-'))
  try {
    const store = new SettingsStore({ dataDir: dir })
    await store.load()
    await store.addKey({ key: 'AIzaTRANSKEY0001' })
    const pool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body)
      assert.match(body.contents[0].parts[0].text, /colloquial Persian/)
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          geminiResponse([
            { index: 1, text: 'سلام دنیا.' },
            { index: 2, text: 'چطوری؟' },
          ]),
      }
    }
    const result = await translateSrt({ srt: SRT, settings, keyPool: pool, fetchImpl })
    assert.equal(result.cueCount, 2)
    assert.equal(result.method, 'gemini')
    assert.match(result.srt, /سلام دنیا\./)
    assert.match(result.srt, /00:00:02,000 --> 00:00:04,000/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('translates through an OpenAI-compatible DSH endpoint', async () => {
  process.env.AWA_TEST_DSH_KEY = 'test-secret'
  try {
    const fetchImpl = async (url, init) => {
      assert.equal(url, 'https://dsh.test/v1/chat/completions')
      assert.equal(init.headers.authorization, 'Bearer test-secret')
      assert.equal(JSON.parse(init.body).model, 'dsh-model')
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    cues: [
                      { index: 1, text: 'سلام دنیا.' },
                      { index: 2, text: 'چطوری؟' },
                    ],
                  }),
                },
              },
            ],
          }),
      }
    }
    const result = await translateSrt({
      srt: SRT,
      settings,
      method: 'dsh',
      fetchImpl,
    })
    assert.equal(result.method, 'dsh')
    assert.equal(result.model, 'dsh-model')
    assert.match(result.srt, /چطوری؟/)
  } finally {
    delete process.env.AWA_TEST_DSH_KEY
  }
})

test('reports a missing DSH endpoint key clearly', async () => {
  delete process.env.AWA_TEST_DSH_KEY
  await assert.rejects(
    translateSrt({
      srt: SRT,
      settings,
      method: 'dsh',
      fetchImpl: async () => {
        throw new Error('must not be called')
      },
    }),
    (error) => error.code === 'DSH_MODEL_NOT_CONFIGURED',
  )
})

test('DSH method honors a per-call model and needs no key on loopback', async () => {
  delete process.env.AWA_TEST_DSH_KEY
  const localSettings = { ...settings, dshModelBaseUrl: 'http://127.0.0.1:9999/v1' }
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:9999/v1/chat/completions')
    assert.equal(init.headers.authorization, undefined)
    assert.equal(JSON.parse(init.body).model, 'chosen-model')
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  cues: [
                    { index: 1, text: 'سلام دنیا.' },
                    { index: 2, text: 'چطوری؟' },
                  ],
                }),
              },
            },
          ],
        }),
    }
  }
  const result = await translateSrt({
    srt: SRT,
    settings: localSettings,
    method: 'dsh',
    model: 'chosen-model',
    fetchImpl,
  })
  assert.equal(result.model, 'chosen-model')
})

test('lists models from the DSH endpoint', async () => {
  const fetchImpl = async (url) => {
    assert.equal(url, 'https://dsh.test/v1/models')
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () =>
        JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }),
    }
  }
  const result = await discoverDshModels({ settings, fetchImpl })
  assert.deepEqual(result.models, ['model-a', 'model-b'])
  assert.equal(result.baseUrl, 'https://dsh.test/v1')
})
