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

  it('lays LTR words left to right in every word-by-word style', () => {
    const text = 'hello brave new world'
    const words = text
      .split(' ')
      .map((t, i) => ({ start: i * 0.5, end: (i + 1) * 0.5, text: t }))
    for (const style of ['highlight', 'pop', 'flash', 'subtle', 'bounce', 'zoom', 'rainbow', 'words', 'karaoke']) {
      const ass = buildAss([{ start: 0, end: 2, text, words }], { style, fontSize: 59 })
      const xOf = (word) => {
        const line = ass.split('\n').find((l) => l.endsWith(`}${word}`))
        return Number(/pos\((\d+),/.exec(line)[1])
      }
      assert.ok(xOf('hello') < xOf('brave'), style)
      assert.ok(xOf('brave') < xOf('new'), style)
      assert.ok(xOf('new') < xOf('world'), style)
    }
  })

  it('line height sets the gap between wrapped rows', () => {
    const text = 'من هوش مصنوعی هستم و می‌خوام به شما جوک'
    const words = text
      .split(/\s+/)
      .map((t, i) => ({ start: i * 0.5, end: (i + 1) * 0.5, text: t }))
    const rowsOf = (lineHeight, style = 'highlight') => {
      const ass = buildAss([{ start: 0, end: 4.5, text, words }], {
        style,
        fontSize: 120,
        lineHeight,
      })
      const ys = new Set()
      for (const line of ass.split('\n')) {
        if (line.startsWith('Dialogue')) ys.add(Number(/pos\(\d+,(\d+)\)/.exec(line)[1]))
      }
      return [...ys].sort((a, b) => a - b)
    }
    for (const style of ['highlight', 'pop', 'karaoke', 'rainbow']) {
      const tight = rowsOf(1.2, style)
      const loose = rowsOf(2, style)
      assert.equal(tight.length, 2, style)
      assert.equal(loose.length, 2, style)
      assert.equal(tight[1] - tight[0], Math.round(120 * 1.2), style)
      assert.equal(loose[1] - loose[0], 240, style)
      assert.deepEqual(rowsOf(1.35, style), rowsOf(undefined, style), style)
    }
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

  it('every word-by-word style keeps RTL word order, one word per event', () => {
    const text = 'من هوش مصنوعی هستم و می‌خوام به شما جوک'
    const words = text.split(/\s+/).map((t, i) => ({ start: i * 0.5, end: (i + 1) * 0.5, text: t }))
    const order = text.split(/\s+/)
    for (const style of ['highlight', 'pop', 'flash', 'subtle', 'bounce', 'zoom', 'rainbow', 'words', 'karaoke']) {
      const ass = buildAss([{ start: 0, end: 4.5, text, words }], { style, fontSize: 59 })
      const placed = new Map()
      for (const line of ass.split('\n')) {
        if (!line.startsWith('Dialogue')) continue
        const [, x, y] = /pos\((\d+),(\d+)\)/.exec(line)
        const word = line.slice(line.lastIndexOf(',,') + 2).replace(/\{[^}]*\}/g, '').trim()
        assert.equal(word.split(/\s+/).length, 1, `${style}: ${word}`)
        if (!placed.has(word)) placed.set(word, { x: Number(x), y: Number(y) })
      }
      assert.equal(placed.size, order.length, style)
      assert.equal(new Set([...placed.values()].map((p) => p.y)).size, 1, style)
      for (let i = 1; i < order.length; i += 1) {
        assert.ok(placed.get(order[i]).x < placed.get(order[i - 1]).x, `${style}: ${order[i]}`)
      }
    }
  })

  it('word-by-word animations apply to their own word, not the whole line', () => {
    const words = [
      { start: 0, end: 1, text: 'سلام' },
      { start: 1, end: 2, text: 'دنیا' },
    ]
    const cue = [{ start: 0, end: 2, text: 'سلام دنیا', words }]
    // bounce / zoom: the animated event holds only the current word
    for (const [style, motion] of [['bounce', '\\fscx118'], ['zoom', '\\fscx145']]) {
      const lines = buildAss(cue, { style }).split('\n').filter((line) => line.startsWith('Dialogue'))
      const animated = lines.filter((line) => line.includes(motion))
      assert.ok(animated.length >= 1, style)
      for (const line of animated) {
        const word = line.split(',,').pop().replace(/\{[^}]*\}/g, '').trim()
        assert.equal(word.split(/\s+/).length, 1, `${style} animates one word`)
      }
    }
    // karaoke fills each word over its own duration
    const karaoke = buildAss(cue, { style: 'karaoke' }).split('\n').filter((line) => line.includes('\\kf'))
    assert.equal(karaoke.length, 2)
    for (const line of karaoke) {
      const word = line.split(',,').pop().replace(/\{[^}]*\}/g, '').trim()
      assert.equal(word.split(/\s+/).length, 1)
    }
    // words: the second word does not appear before it is spoken
    const reveal = buildAss(cue, { style: 'words' }).split('\n').filter((line) => line.startsWith('Dialogue'))
    const second = reveal.find((line) => line.includes('دنیا'))
    assert.match(second, /^Dialogue: 0,0:00:01\.00,/)
  })

  it('slide and box sit at the bottom, like the other captions', () => {
    for (const style of ['slide', 'box']) {
      const ass = buildAss(CUES, { style, height: 1920 })
      const move = /\\move\((\d+),(\d+),(\d+),(\d+),/.exec(ass)
      assert.ok(move, style)
      assert.equal(Number(move[4]), 1920 - Math.round(1920 * 0.06), style)
      assert.ok(Number(move[2]) > Number(move[4]), `${style} rises from below`)
    }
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

  it('draws one uniform sentence background behind word-by-word captions', () => {
    const text = 'من هوش مصنوعی هستم و می‌خوام به شما جوک بگم'
    const tokens = text.split(/\s+/)
    const cue = {
      start: 0,
      end: tokens.length * 0.5,
      text,
      words: tokens.map((t, i) => ({ start: i * 0.5, end: (i + 1) * 0.5, text: t })),
    }
    for (const style of ['highlight', 'pop', 'flash', 'subtle', 'bounce', 'zoom', 'rainbow', 'words', 'karaoke', 'typewriter']) {
      const ass = buildAss([cue], {
        style,
        width: 480,
        height: 854,
        fontSize: 40,
        background: '#000000',
        backgroundOpacity: 0.6,
        bidi: 'logical',
      })
      const lines = ass.split('\n')
      const dialogues = lines.filter((line) => line.startsWith('Dialogue'))
      const boxes = dialogues.filter((line) => line.includes('\\p1'))
      // one rectangle for the whole sentence, not one per word
      assert.equal(boxes.length, 1, style)
      assert.equal(dialogues[0], boxes[0], `${style}: background is drawn first`)
      assert.match(boxes[0], /\\1c&H000000&\\1a&H66&/, style)
      // every word event uses the plain style (BorderStyle 1, no outline)
      for (const line of dialogues) {
        if (line === boxes[0]) continue
        assert.equal(line.split(',')[3], 'Plain', style)
      }
      const plain = lines.find((line) => line.startsWith('Style: Plain'))
      const fields = plain.split(',')
      assert.equal(fields[15], '1', style)
      assert.equal(fields[16], '0', style)
      // the rectangle covers every positioned word and all wrapped rows
      const rect = /\\pos\((\d+),(\d+)\)\\p1.*?m 0 0 l (\d+) 0 l (\d+) (\d+)/.exec(boxes[0])
      const [x, y, w, h] = [Number(rect[1]), Number(rect[2]), Number(rect[3]), Number(rect[5])]
      assert.ok(w > 0 && h > 0, style)
      const wordLines = dialogues.filter((line) => line !== boxes[0])
      assert.ok(wordLines.length > 0, style)
      for (const line of wordLines) {
        const [, wx, wy] = /\\pos\((\d+),(\d+)\)/.exec(line)
        assert.ok(Number(wx) >= x && Number(wx) <= x + w, `${style}: x ${wx} inside ${x}..${x + w}`)
        assert.ok(Number(wy) >= y && Number(wy) <= y + h, `${style}: y ${wy} inside ${y}..${y + h}`)
      }
      // this text wraps, so the one rectangle spans more than one row
      assert.ok(h > 40 * 1.35, `${style}: box spans the wrapped rows`)
    }
    const red = buildAss([cue], { style: 'highlight', background: '#FF0000', backgroundOpacity: 0.5, width: 480, height: 854, fontSize: 40 })
    assert.match(red, /\\p1[^}]*\\1c&H0000FF&\\1a&H80&/)
    // without a background nothing extra is drawn
    const plain = buildAss([cue], { style: 'highlight', width: 480, height: 854, fontSize: 40 })
    assert.doesNotMatch(plain, /\\p1/)
    assert.doesNotMatch(plain, /^Style: Plain/m)
  })

  it('estimates word timings when the engine gave none', () => {
    const ass = buildAss([{ start: 0, end: 2, text: 'بدون زمان کلمه' }], { style: 'words' })
    const lines = ass.split('\n').filter((line) => line.startsWith('Dialogue'))
    assert.equal(lines.length, 3)
    // one word per event, each starting later than the previous one
    const starts = lines.map((line) => line.split(',')[1])
    assert.equal(new Set(starts).size, 3)
    assert.match(lines[0], /0:00:00\.00,/)
    assert.match(lines.at(-1), /,0:00:02\.00,/)
    for (const line of lines) {
      const word = line.split(',,').pop().replace(/\{[^}]*\}/g, '').trim()
      assert.equal(word.split(/\s+/).length, 1)
    }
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
