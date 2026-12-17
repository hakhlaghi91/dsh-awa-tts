import assert from 'node:assert/strict'
import test from 'node:test'
import {
  chunkCues,
  estimateSpeechSeconds,
  plainText,
  summarizeChunks,
} from '../src/chunker.js'

const cue = (start, end, text) => ({ index: 0, start, end, text })

test('strips SRT and ASS markup before TTS', () => {
  assert.equal(plainText('<i>سلام</i> {\\an8}دنیا'), 'سلام دنیا')
})

test('estimates duration from character count', () => {
  assert.equal(estimateSpeechSeconds('1234567890123', 13), 1)
  assert.equal(estimateSpeechSeconds(''), 0)
})

test('groups cues until the target duration or character cap', () => {
  const cues = [
    cue(0, 2, 'a'.repeat(20)),
    cue(2, 4, 'b'.repeat(20)),
    cue(4, 6, 'c'.repeat(20)),
    cue(6, 8, 'd'.repeat(20)),
  ]
  // 10 chars/s: each cue is 2s, so two cues fit a 5s target.
  const chunks = chunkCues(cues, {
    targetChunkSeconds: 5,
    maxChars: 1000,
    charsPerSecond: 10,
  })
  assert.equal(chunks.length, 2)
  assert.deepEqual(
    chunks.map((chunk) => chunk.cueCount),
    [2, 2],
  )
  assert.deepEqual(
    chunks.map((chunk) => [chunk.start, chunk.end]),
    [
      [0, 4],
      [4, 8],
    ],
  )

  const byChars = chunkCues(cues, {
    targetChunkSeconds: 1000,
    maxChars: 25,
    charsPerSecond: 10,
  })
  assert.deepEqual(
    byChars.map((chunk) => chunk.cueCount),
    [1, 1, 1, 1],
  )
})

test('a single oversized cue still becomes its own chunk', () => {
  const chunks = chunkCues([cue(0, 1, 'x'.repeat(500))], {
    targetChunkSeconds: 5,
    charsPerSecond: 10,
  })
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].cueCount, 1)
  assert.ok(chunks[0].estimatedSeconds > 5)
})

test('skips cues with no speakable text', () => {
  const chunks = chunkCues([cue(0, 1, '<i></i>'), cue(1, 2, 'متن')], {
    targetChunkSeconds: 60,
  })
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].cueCount, 1)
})

test('summarizes chunks without leaking full text', () => {
  const [summary] = summarizeChunks(
    chunkCues([cue(0, 5, 'y'.repeat(200))], { targetChunkSeconds: 60 }),
  )
  assert.equal(summary.cueCount, 1)
  assert.ok(summary.textPreview.length <= 120)
  assert.equal(summary.textChars, 200)
})
