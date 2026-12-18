import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeCues } from '../src/srt.js'
import {
  chooseLanguage,
  parseSubtitleList,
  youtubeVideoId,
} from '../src/youtube.js'

test('extracts video ids from YouTube URLs and bare ids', () => {
  assert.equal(youtubeVideoId('https://youtu.be/x9heroXARm4'), 'x9heroXARm4')
  assert.equal(
    youtubeVideoId('https://youtube.com/shorts/x9heroXARm4?si=abc'),
    'x9heroXARm4',
  )
  assert.equal(
    youtubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10'),
    'dQw4w9WgXcQ',
  )
  assert.equal(youtubeVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ')
  assert.throws(
    () => youtubeVideoId('https://example.com/video'),
    (error) => error.code === 'VALIDATION_ERROR',
  )
})

test('parses yt-dlp subtitle listings and chooses a language', () => {
  const output = `[info] Available automatic captions for x:
Language Name                  Formats
ar-orig  Arabic (Original)     vtt, srt, ttml
ar       Arabic                vtt, srt
en       English               vtt, srt
fa       Persian               vtt, srt
`
  const languages = parseSubtitleList(output)
  assert.deepEqual(
    languages.map((item) => item.code),
    ['ar-orig', 'ar', 'en', 'fa'],
  )
  assert.equal(chooseLanguage(languages, ['en', 'ar']), 'en')
  assert.equal(chooseLanguage(languages, ['ar']), 'ar-orig')
  assert.equal(chooseLanguage(languages, ['xx']), 'ar-orig')
  assert.equal(chooseLanguage([], ['en']), null)
})

test('normalizes overlapping rolling captions', () => {
  const cues = [
    { index: 1, start: 0, end: 5.68, text: 'A' },
    { index: 2, start: 2.16, end: 8.8, text: 'B' },
    { index: 3, start: 5.68, end: 10.24, text: 'B C' },
    { index: 4, start: 10.24, end: 15, text: 'D' },
  ]
  const out = normalizeCues(cues)
  assert.deepEqual(
    out.map((cue) => cue.text),
    ['A B C', 'D'],
  )
  assert.deepEqual(
    out.map((cue) => [cue.start, cue.end]),
    [
      [0, 10.24],
      [10.24, 15],
    ],
  )
  assert.deepEqual(
    out.map((cue) => cue.index),
    [1, 2],
  )
})

test('caps merged captions so a long chain splits into several cues', () => {
  const cues = []
  for (let i = 0; i < 10; i += 1) {
    cues.push({ index: i + 1, start: i * 3, end: i * 3 + 6, text: `part${i}` })
  }
  const out = normalizeCues(cues, { maxCueSeconds: 12, maxCueChars: 300 })
  assert.ok(out.length > 1, `expected several cues, got ${out.length}`)
  for (const cue of out) assert.ok(cue.end - cue.start <= 12.5)
  for (let i = 1; i < out.length; i += 1) {
    assert.ok(out[i].start >= out[i - 1].end - 0.001, 'cues must not overlap')
  }
})
