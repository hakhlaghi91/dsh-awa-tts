import assert from 'node:assert/strict'
import test from 'node:test'
import { AwaError } from '../src/errors.js'
import { formatTimestamp, parseSrt, serializeSrt } from '../src/srt.js'

const SAMPLE = `1
00:00:01,000 --> 00:00:03,500
سلام دنیا

2
00:00:04.000 --> 00:00:06.250
<i>خط دوم</i>
ادامه
`

test('parses cues with BOM, CRLF, dot millis and multiline text', () => {
  const input = `\uFEFF${SAMPLE.replace(/\n/g, '\r\n')}`
  const cues = parseSrt(input)
  assert.equal(cues.length, 2)
  assert.deepEqual(
    cues.map((cue) => [cue.index, cue.start, cue.end]),
    [
      [1, 1, 3.5],
      [2, 4, 6.25],
    ],
  )
  assert.equal(cues[1].text, '<i>خط دوم</i>\nادامه')
})

test('accepts cues without sequence numbers and sorts by start', () => {
  const cues = parseSrt(`00:00:05,000 --> 00:00:06,000
دوم

00:00:01,000 --> 00:00:02,000
اول
`)
  assert.deepEqual(
    cues.map((cue) => cue.text),
    ['اول', 'دوم'],
  )
  assert.deepEqual(
    cues.map((cue) => cue.index),
    [1, 2],
  )
})

test('rejects empty input, bad timestamps and empty cues with stable codes', () => {
  for (const input of [
    '',
    '   ',
    '1\nnot a timestamp\nhello\n',
    '1\n00:00:02,000 --> 00:00:01,000\nhello\n',
    '1\n00:00:01,000 --> 00:00:02,000\n',
  ]) {
    assert.throws(
      () => parseSrt(input),
      (error) => error instanceof AwaError && error.code === 'SRT_PARSE_ERROR',
      `expected SRT_PARSE_ERROR for ${JSON.stringify(input)}`,
    )
  }
})

test('formats and round-trips timestamps', () => {
  assert.equal(formatTimestamp(0), '00:00:00,000')
  assert.equal(formatTimestamp(3661.234), '01:01:01,234')
  const cues = parseSrt(SAMPLE)
  const reparsed = parseSrt(serializeSrt(cues))
  assert.deepEqual(
    reparsed.map((cue) => [cue.start, cue.end, cue.text]),
    cues.map((cue) => [cue.start, cue.end, cue.text]),
  )
})
