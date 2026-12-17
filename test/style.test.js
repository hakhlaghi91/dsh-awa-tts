import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chunkCues } from '../src/chunker.js'
import { AwaError } from '../src/errors.js'
import { KeyPool } from '../src/keys.js'
import { SettingsStore } from '../src/settings.js'
import {
  EMOTION_IDS,
  TONE_PRESETS,
  buildStylePrompt,
  heuristicEmotion,
  normalizeEmotionOverrides,
  parseTaggerOutput,
  tagCuesWithAi,
} from '../src/style.js'

const cue = (index, start, end, text) => ({ index, start, end, text })

test('exposes six tone presets plus an off option', () => {
  assert.equal(TONE_PRESETS.length, 7)
  assert.deepEqual(
    TONE_PRESETS.map((preset) => preset.id),
    ['none', 'news', 'storyteller', 'teacher', 'friendly', 'advertisement', 'meditation'],
  )
})

test('builds a style prompt from preset, custom tone and emotion', () => {
  const preset = buildStylePrompt(
    { tonePreset: 'storyteller', tonePrompt: '', stylePrompt: '' },
    'excited',
  )
  assert.match(preset, /storyteller tone/)
  assert.match(preset, /excited/)

  const custom = buildStylePrompt(
    { tonePreset: 'news', tonePrompt: 'با لحن طنز بخوان', stylePrompt: 'آرام' },
    'neutral',
  )
  assert.match(custom, /طنز/)
  assert.doesNotMatch(custom, /news anchor/)
  assert.match(custom, /آرام/)
  assert.doesNotMatch(custom, /Delivery/)

  assert.equal(
    buildStylePrompt(
      { tonePreset: 'none', tonePrompt: '', stylePrompt: '' },
      null,
    ),
    '',
  )
})

test('style prompt carries the selected language', () => {
  assert.match(
    buildStylePrompt(
      { tonePreset: 'none', tonePrompt: '', stylePrompt: '', language: 'fa' },
      null,
    ),
    /Persian \(Farsi\)/,
  )
  assert.equal(
    buildStylePrompt(
      { tonePreset: 'none', tonePrompt: '', stylePrompt: '', language: 'auto' },
      null,
    ),
    '',
  )
})

test('validates manual emotion overrides against cues', () => {
  assert.deepEqual(
    normalizeEmotionOverrides({ 2: 'excited' }, [{ index: 1 }, { index: 2 }]),
    { 2: 'excited' },
  )
  assert.deepEqual(normalizeEmotionOverrides(undefined, []), {})
  assert.throws(
    () => normalizeEmotionOverrides({ 3: 'excited' }, [{ index: 1 }]),
    (error) => error instanceof AwaError && error.code === 'VALIDATION_ERROR',
  )
  assert.throws(
    () => normalizeEmotionOverrides({ 1: 'nope' }, [{ index: 1 }]),
    (error) => error instanceof AwaError && error.code === 'VALIDATION_ERROR',
  )
})

test('heuristic emotions react to punctuation and wording', () => {
  assert.equal(heuristicEmotion('این واقعاً عالی است!'), 'excited')
  assert.equal(heuristicEmotion('چرا اینطور شد؟'), 'curious')
  assert.equal(heuristicEmotion('خیلی خنده‌دار بود 😂'), 'laughs')
  assert.equal(heuristicEmotion('دلم برایش تنگ شده'), 'sad')
  assert.equal(heuristicEmotion('یک جملهٔ سادهٔ خبری.'), 'neutral')
  assert.equal(heuristicEmotion('THIS IS VERY LOUD INDEED!!!'), 'excited')
})

test('parses tagger JSON with fences, unknown emotions and missing indexes', () => {
  const raw = `\`\`\`json
  {"cues":[
    {"index":1,"emotion":"curious","note":"آرام"},
    {"index":2,"emotion":"not-a-real-emotion"},
    {"index":9,"emotion":"angry"}
  ]}
  \`\`\``
  const rows = parseTaggerOutput(raw, new Set([1, 2, 3]))
  assert.deepEqual(rows, [
    { index: 1, emotion: 'curious', note: 'آرام' },
    { index: 2, emotion: 'neutral', note: null },
    { index: 3, emotion: 'neutral', note: null },
  ])
  assert.ok(EMOTION_IDS.has('dramatic'))
  assert.throws(
    () => parseTaggerOutput('no json here', new Set([1])),
    (error) =>
      error instanceof AwaError && error.code === 'EMOTION_TAGGER_ERROR',
  )
  assert.throws(
    () => parseTaggerOutput('{"cues":[', new Set([1])),
    (error) =>
      error instanceof AwaError && error.code === 'EMOTION_TAGGER_ERROR',
  )
})

test('chunking splits on style changes and respects the minimum length', () => {
  const cues = [
    cue(1, 0, 3, 'یک'),
    cue(2, 3, 6, 'دو'),
    cue(3, 6, 9, 'سه'),
    cue(4, 9, 12, 'چهار'),
  ]
  const styleForCue = (item) => (item.index <= 2 ? 'calm' : 'excited')
  const split = chunkCues(cues, {
    targetChunkSeconds: 600,
    maxChunkChars: 6000,
    styleForCue,
    minStyleChunkSeconds: 0,
  })
  assert.deepEqual(
    split.map((chunk) => [chunk.style, chunk.cueCount]),
    [
      ['calm', 2],
      ['excited', 2],
    ],
  )
  const merged = chunkCues(cues, {
    targetChunkSeconds: 600,
    maxChunkChars: 6000,
    styleForCue,
    minStyleChunkSeconds: 60,
  })
  assert.equal(merged.length, 1)
  assert.equal(merged[0].style, 'calm')
})

test('mock tagging is deterministic and needs no key', async () => {
  const cues = [cue(1, 0, 1, 'چرا؟'), cue(2, 1, 2, 'عالی است!')]
  const result = await tagCuesWithAi({
    cues,
    settings: { mock: true },
    keyPool: null,
  })
  assert.equal(result.model, 'heuristic')
  assert.deepEqual(
    result.emotions.map((row) => [row.index, row.emotion]),
    [
      [1, 'curious'],
      [2, 'excited'],
    ],
  )
})

test('AI tagging calls the text model and parses its JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'awa-style-'))
  try {
    const store = new SettingsStore({ dataDir: dir })
    await store.load()
    await store.addKey({ key: 'AIzaSTYLEKEY0001' })
    const pool = new KeyPool({ store, cooldownSeconds: 60, maxFailures: 3 })
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body)
      const prompt = body.contents[0].parts[0].text
      assert.match(prompt, /You are a voice-over director/)
      assert.match(prompt, /DENSITY LEVEL 5/)
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        cues: [
                          { index: 1, emotion: 'curious', note: null },
                          { index: 2, emotion: 'excited', note: 'با انرژی' },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { totalTokenCount: 42 },
          }),
      }
    }
    const result = await tagCuesWithAi({
      cues: [cue(1, 0, 1, 'چرا؟'), cue(2, 1, 2, 'عالی!')],
      settings: {
        mock: false,
        apiBase: 'https://example.test/v1beta',
        emotionModel: 'test-text-model',
        emotionBatchSize: 120,
        retryPerKey: 1,
        requestTimeoutSeconds: 10,
        emotionIntensity: 5,
      },
      keyPool: pool,
      fetchImpl,
    })
    assert.equal(result.model, 'test-text-model')
    assert.equal(result.batchCount, 1)
    assert.deepEqual(
      result.emotions.map((row) => row.emotion),
      ['curious', 'excited'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
