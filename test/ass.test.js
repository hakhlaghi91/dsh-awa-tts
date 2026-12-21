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

  it('highlight draws one word per event so a bidi player cannot reorder it', () => {
    const ass = buildAss(CUES, { style: 'highlight' })
    const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue'))
    assert.ok(lines.length > 1)
    // each event holds exactly one word: nothing for the player to reorder
    for (const line of lines) {
      const words = line.split(',,').pop().replace(/\{[^}]*\}/g, '').trim().split(/\s+/).filter(Boolean)
      assert.equal(words.length, 1)
    }
    // and the positions decrease: right to left
    const xs = [...new Set(lines.map((line) => Number(/pos\((\d+),/.exec(line)[1])))]
    assert.ok(xs[0] > xs[1])
  })

  it('measures RTL word positions from the font advances, on one row', () => {
    const text = 'من هوش مصنوعی هستم و می‌خوام به شما جوک'
    const words = text
      .split(/\s+/)
      .map((t, i) => ({ start: i * 0.5, end: (i + 1) * 0.5, text: t }))
    const ass = buildAss([{ start: 0, end: 4.5, text, words }], { style: 'highlight', fontSize: 59 })
    const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue'))
    const placed = new Map()
    for (const line of lines) {
      const word = line.slice(line.lastIndexOf(',,') + 2).replace(/\{[^}]*\}/g, '')
      if (!placed.has(word)) {
        const [, x, y] = /pos\((\d+),(\d+)\)/.exec(line)
        placed.set(word, { x: Number(x), y: Number(y) })
      }
    }
    // all words on one row, the first word at the right, each next one to its left
    const order = text.split(/\s+/)
    assert.equal(new Set([...placed.values()].map((p) => p.y)).size, 1)
    for (let i = 1; i < order.length; i += 1) {
      assert.ok(placed.get(order[i]).x < placed.get(order[i - 1]).x, order[i])
    }
    // neighbouring word centres are half their advances plus one space apart
    // (font units / 3500 * 59): first row spans 677px, centred in 1080
    assert.ok(Math.abs(placed.get(order[0]).x - 857) <= 2)
    assert.ok(Math.abs(placed.get(order.at(-1)).x - 236) <= 2)
  })

  it('lays LTR highlight words left to right', () => {
    const text = 'hello brave new world'
    const words = text
      .split(' ')
      .map((t, i) => ({ start: i * 0.5, end: (i + 1) * 0.5, text: t }))
    const ass = buildAss([{ start: 0, end: 2, text, words }], { style: 'highlight', fontSize: 59 })
    const xOf = (word) => {
      const line = ass.split('\n').find((l) => l.endsWith(`}${word}`))
      return Number(/pos\((\d+),/.exec(line)[1])
    }
    assert.ok(xOf('hello') < xOf('brave'))
    assert.ok(xOf('brave') < xOf('new'))
    assert.ok(xOf('new') < xOf('world'))
  })

  it('line height sets the gap between wrapped rows', () => {
    const text = 'من هوش مصنوعی هستم و می‌خوام به شما جوک'
    const words = text
      .split(/\s+/)
      .map((t, i) => ({ start: i * 0.5, end: (i + 1) * 0.5, text: t }))
    const rowsOf = (lineHeight) => {
      const ass = buildAss([{ start: 0, end: 4.5, text, words }], {
        style: 'highlight',
        fontSize: 120,
        lineHeight,
      })
      const ys = new Set()
      for (const line of ass.split('\n')) {
        if (line.startsWith('Dialogue')) ys.add(Number(/pos\(\d+,(\d+)\)/.exec(line)[1]))
      }
      return [...ys].sort((a, b) => a - b)
    }
    const tight = rowsOf(1.2)
    const loose = rowsOf(2)
    assert.equal(tight.length, 2)
    assert.equal(loose.length, 2)
    assert.equal(tight[1] - tight[0], Math.round(120 * 1.2))
    assert.equal(loose[1] - loose[0], 240)
    assert.deepEqual(rowsOf(1.35), rowsOf(undefined))
  })

  it('plain captions also honour line height when they wrap', () => {
    const text = 'من هوش مصنوعی هستم و می‌خوام به شما جوک'
    const ysOf = (lineHeight) => {
      const ass = buildAss([{ start: 0, end: 4.5, text }], {
        style: 'classic',
        fontSize: 120,
        lineHeight,
      })
      return ass
        .split('\n')
        .filter((line) => line.startsWith('Dialogue'))
        .map((line) => Number(/pos\(\d+,(\d+)\)/.exec(line)[1]))
        .sort((a, b) => a - b)
    }
    const tight = ysOf(1.2)
    const loose = ysOf(2)
    assert.equal(tight.length, 2)
    assert.equal(loose.length, 2)
    assert.equal(tight[1] - tight[0], 144)
    assert.equal(loose[1] - loose[0], 240)
    assert.equal(ysOf(undefined)[1] - ysOf(undefined)[0], 162)
  })

  it('honours an exact font size and the default 60% box opacity', () => {
    const ass = buildAss(CUES, { fontSize: 77, background: '#000000', backgroundOpacity: 0.6 })
    const style = ass.split('\n').find((line) => line.startsWith('Style:'))
    assert.equal(style.split(',')[2], '77')
    assert.match(style, /&H66000000/)
    const auto = buildAss(CUES, { width: 1080, height: 1920 })
    const autoStyle = auto.split('\n').find((line) => line.startsWith('Style:'))
    assert.equal(autoStyle.split(',')[2], String(Math.round(1080 * 0.055)))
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
    assert.equal(style.split(',')[17], '0') // no shadow copy: the box paints once
    const plain = buildAss(CUES).split('\n').find((line) => line.startsWith('Style:'))
    assert.equal(plain.split(',')[17], '1')
  })

  it('estimates word timings when the engine gave none', () => {
    const ass = buildAss([{ start: 0, end: 2, text: 'بدون زمان کلمه' }], { style: 'words' })
    const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue'))
    assert.equal(lines.length, 1)
    const tags = [...lines[0].matchAll(/\\k(\d+)}/g)].map((match) => Number(match[1]))
    assert.equal(tags.length, 3)
    assert.ok(tags.every((tag) => tag > 0))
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
