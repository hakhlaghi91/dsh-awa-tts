import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildAss, CAPTION_STYLES, visualOrder } from '../src/ass.js'
import { cuesToSrt, resegment, srtTime } from '../src/asr.js'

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
  it('every style builds a valid ASS document inside the cue time', () => {
    for (const style of Object.keys(CAPTION_STYLES)) {
      const ass = buildAss(CUES, { style, width: 1080, height: 1920 })
      assert.match(ass, /\[Script Info\]/, style)
      assert.match(ass, /\[V4\+ Styles\]/, style)
      assert.ok((ass.match(/^Dialogue:/gm) ?? []).length >= 1, style)
      assert.match(ass, /0:00:01\.00/, style)
      assert.match(ass, /0:00:03\.00/, style)
    }
  })

  it('highlight pins every word event to the same anchor', () => {
    const ass = buildAss(CUES, { style: 'highlight' })
    const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue'))
    assert.equal(lines.length, 2) // one event per word
    for (const line of lines) assert.match(line, /\\an2\\pos\(\d+,\d+\)/)
    // the anchor is identical, so nothing can shift between events
    const anchors = new Set(lines.map((line) => /\\pos\((\d+),(\d+)\)/.exec(line)[0]))
    assert.equal(anchors.size, 1)
    // display order is reversed: the first spoken word is drawn last
    assert.match(lines[0], /\\1c&H0000FFFF}سلام/)
    assert.match(lines[1], /\\1c&H0000FFFF}دنیا/)
  })

  it('keeps RTL lines in logical order', () => {
    // the helper still exists for callers that need the visual form
    assert.equal(visualOrder('سلام من علی هستم'), 'هستم علی من سلام')
    const ass = buildAss([{ start: 0, end: 2, text: 'سلام من علی هستم' }])
    assert.match(ass, /سلام من علی هستم/)
  })

  it('words hides unspoken words', () => {
    const ass = buildAss(CUES, { style: 'words' })
    assert.match(ass, /&H00FFFFFF,&HFF000000/)
  })

  it('pop highlights the spoken word in green and pops it', () => {
    const ass = buildAss(CUES, { style: 'pop' })
    assert.match(ass, /\\1c&H006BE236/)
    assert.match(ass, /\\t\(0,100,\\fscx118/)
  })

  it('flash bounces and subtle dims the rest', () => {
    assert.match(buildAss(CUES, { style: 'flash' }), /\\fscy130/)
    const subtle = buildAss(CUES, { style: 'subtle' })
    assert.match(subtle, /\\alpha&H8C&/)
  })

  it('bounce and zoom animate each word around its own time', () => {
    for (const style of ['bounce', 'zoom']) {
      const ass = buildAss(CUES, { style })
      assert.match(ass, /\\t\(0,\d+,\\fscx1\d\d/)
      assert.match(ass, /دنیا/)
    }
  })

  it('rainbow colours each word differently', () => {
    const ass = buildAss(CUES, { style: 'rainbow' })
    const colours = new Set([...ass.matchAll(/\\1c(&H[0-9A-F]{8}&)/g)].map((match) => match[1]))
    assert.ok(colours.size >= 2)
  })

  it('typewriter reveals the line word by word', () => {
    const ass = buildAss(CUES, { style: 'typewriter' })
    const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue'))
    assert.equal(lines.length, 2)
    assert.doesNotMatch(lines[0], /دنیا/)
    assert.match(lines[1], /دنیا/)
  })

  it('box uses an opaque background instead of an outline', () => {
    const ass = buildAss(CUES, { style: 'box' })
    const style = ass.split('\n').find((line) => line.startsWith('Style:'))
    const fields = style.split(',')
    assert.equal(fields[15], '3') // BorderStyle: opaque box
    assert.ok(Number(fields[16]) >= 6) // the box padding
  })

  it('puts the chosen background colour and opacity in the box', () => {
    const ass = buildAss(CUES, { background: '#FF0000', backgroundOpacity: 0.5, padding: 24 })
    const style = ass.split('\n').find((line) => line.startsWith('Style:'))
    assert.match(style, /&H800000FF/) // 50% alpha, red in BGR
    assert.match(style, /,2,24,24,/)
  })

  it('estimates word timings when the engine gave none', () => {
    const ass = buildAss([{ start: 0, end: 2, text: 'بدون زمان کلمه' }], { style: 'words' })
    const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue'))
    assert.equal(lines.length, 3)
    // every event keeps the whole line; only the spoken words are visible
    const plain = (line) => line.split(',,').pop().replace(/\{[^}]*\}/g, '').trim()
    for (const line of lines) assert.equal(plain(line), 'بدون زمان کلمه')
    assert.equal((lines[0].match(/\\alpha&H8C&/g) ?? []).length, 2)
    assert.equal((lines[2].match(/\\alpha&H8C&/g) ?? []).length, 0)
  })

  it('escapes braces so ASS tags cannot be injected from the text', () => {
    const ass = buildAss([{ start: 0, end: 1, text: '{\\fs50}خطر' }])
    assert.match(ass, /\(\\fs50\)خطر/)
  })
})

describe('resegment', () => {
  it('splits a long cue at word boundaries with word timings', () => {
    const words = ['سلام', 'من', 'علی', 'هستم', 'و', 'این', 'یک', 'جمله'].map((text, index) => ({
      start: index * 2,
      end: index * 2 + 2,
      text,
    }))
    const cues = resegment([{ start: 0, end: 16, text: words.map((word) => word.text).join(' '), words }], {
      maxSeconds: 6,
      maxChars: 84,
    })
    assert.ok(cues.length >= 3)
    for (const cue of cues) assert.ok(cue.end - cue.start <= 6.5)
    assert.equal(cues.map((cue) => cue.text).join(' '), words.map((word) => word.text).join(' '))
    assert.equal(cues[0].start, 0)
    assert.equal(cues.at(-1).end, 16)
  })

  it('keeps short cues untouched and can be disabled', () => {
    const short = [{ start: 0, end: 2, text: 'کوتاه' }]
    assert.deepEqual(resegment(short), short)
    const long = [{ start: 0, end: 30, text: 'یک '.repeat(40).trim() }]
    assert.deepEqual(resegment(long, { maxSeconds: 0, maxChars: 0 }), long)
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
