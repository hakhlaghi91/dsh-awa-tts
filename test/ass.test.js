import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildAss, CAPTION_STYLES } from '../src/ass.js'
import { cuesToSrt, srtTime } from '../src/asr.js'

const CUES = [
  {
    start: 1,
    end: 3,
    text: 'سلام دنیا',
    words: [
      { start: 1, end: 2, text: 'سلام' },
      { start: 2, end: 3, text: 'دنیا' },
    ],
  },
]

describe('caption styles', () => {
  it('every style builds a valid ASS document with one dialogue per cue', () => {
    for (const style of Object.keys(CAPTION_STYLES)) {
      const ass = buildAss(CUES, { style, width: 1080, height: 1920 })
      assert.match(ass, /\[Script Info\]/)
      assert.match(ass, /\[V4\+ Styles\]/)
      assert.equal((ass.match(/^Dialogue:/gm) ?? []).length, 1)
      assert.match(ass, /0:00:01\.00,0:00:03\.00/)
    }
  })

  it('highlight keeps words visible and tints them once spoken', () => {
    const ass = buildAss(CUES, { style: 'highlight' })
    assert.match(ass, /\{\\k\d+\}سلام/)
    assert.match(ass, /\{\\k\d+\}دنیا/)
    // primary (spoken) is yellow, secondary (unspoken) white
    assert.match(ass, /Style: Default,[^,]+,[^,]+,&H0000FFFF,&H00FFFFFF/)
  })

  it('words hides unspoken words', () => {
    const ass = buildAss(CUES, { style: 'words' })
    assert.match(ass, /&H00FFFFFF,&HFF000000/)
  })

  it('pop animates the whole line', () => {
    const ass = buildAss(CUES, { style: 'pop' })
    assert.match(ass, /\\t\(0,140,\\fscx100/)
  })

  it('falls back to plain text without word timings', () => {
    const ass = buildAss([{ start: 0, end: 1, text: 'بدون زمان کلمه' }], { style: 'highlight' })
    assert.match(ass, /,,بدون زمان کلمه/)
  })

  it('escapes braces so ASS tags cannot be injected from the text', () => {
    const ass = buildAss([{ start: 0, end: 1, text: '{\\fs50}خطر' }])
    assert.match(ass, /\(\\fs50\)خطر/)
  })
})

describe('srt helpers', () => {
  it('formats timestamps', () => {
    assert.equal(srtTime(0), '00:00:00,000')
    assert.equal(srtTime(65.5), '00:01:05,500')
    assert.equal(srtTime(3661.25), '01:01:01,250')
  })

  it('serialises cues', () => {
    const srt = cuesToSrt([{ start: 1, end: 2.5, text: 'یک' }, { start: 3, end: 4, text: 'دو' }])
    assert.equal(
      srt,
      '1\n00:00:01,000 --> 00:00:02,500\nیک\n\n2\n00:00:03,000 --> 00:00:04,000\nدو\n',
    )
  })
})
