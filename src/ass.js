/**
 * ASS subtitle generation with caption styles.
 *
 * libass in this environment does not run the bidi algorithm (a right-to-left
 * mark changes nothing), so RTL lines are put into visual order here: words are
 * reversed and word-animated styles are emitted as one event per word with the
 * text accumulated so far. LTR text keeps the plain karaoke tags.
 *
 * @module ass
 */

import { VAZIRMATN } from './ass-metrics.js'

export const CAPTION_STYLES = {
  classic: { label: 'کلاسیک', description: 'متن سفید با حاشیهٔ سیاه' },
  highlight: { label: 'هایلایت کلمه‌به‌کلمه', description: 'کلمهٔ در حال گفتن رنگی می‌شود' },
  words: { label: 'یکی‌یکی', description: 'کلمات به‌ترتیب گفتن ظاهر می‌شوند' },
  karaoke: { label: 'کروکی', description: 'پر شدن نرم هر کلمه' },
  bounce: { label: 'پرش', description: 'کلمهٔ جاری کمی بزرگ می‌شود و برمی‌گردد' },
  zoom: { label: 'زوم', description: 'کلمهٔ جاری بزرگ می‌شود و برمی‌گردد' },
  rainbow: { label: 'رنگین‌کمان', description: 'هر کلمه یک رنگ' },
  typewriter: { label: 'ماشین‌تحریر', description: 'کلمه‌به‌کلمه، هم‌زمان با گفتن، نوشته می‌شود' },
  pop: { label: 'پاپ', description: 'کلمهٔ جاری سبز می‌شود و کوتاه بزرگ و برمی‌گردد' },
  fade: { label: 'محو', description: 'ظهور و محو نرم' },
  slide: { label: 'سرخوردن', description: 'خط از پایین بالا می‌آید' },
  shake: { label: 'لرزش', description: 'خط کمی می‌لرزد' },
  box: { label: 'جعبه', description: 'پس‌زمینهٔ رنگی پشت متن' },
  flash: { label: 'فلش', description: 'کلمهٔ جاری زرد می‌شود و کوتاه می‌پرد' },
  subtle: { label: 'ملایم', description: 'کلمهٔ جاری روشن است و بقیه کم‌رنگ‌تر می‌مانند' },
}

// The motions Concat knows (concat-doc/src/model/look.rs).
const MOTIONS = {
  pop: '\\t(0,100,\\fscx118\\fscy118)\\t(100,240,\\fscx100\\fscy100)',
  bounce: '\\t(0,90,\\fscy130)\\t(90,180,\\fscy90)\\t(180,260,\\fscy100)',
  rise: '',
  fade: '',
}

// Concat's own cutting limits per caption style (chars per line, seconds).
export const LAYOUT_LIMITS = {
  classic: { maxChars: 32, maxSeconds: 3 },
  highlight: { maxChars: 28, maxSeconds: 3 },
  karaoke: { maxChars: 32, maxSeconds: 4 },
  pop: { maxChars: 24, maxSeconds: 2.5 },
  flash: { maxChars: 16, maxSeconds: 1 },
  subtle: { maxChars: 38, maxSeconds: 6 },
  box: { maxChars: 28, maxSeconds: 3 },
}

const WHITE = '&H00FFFFFF'
const YELLOW = '&H0000FFFF'
const TRANSPARENT = '&HFF000000'
const BOX_BLUE = '&HC8A0601'

/** True when the text contains right-to-left letters. */
export const isRtl = (text) => /[\u0590-\u08FF]/.test(String(text))

/**
 * Put an RTL line into visual (left to right) order for a renderer without
 * bidi: reverse the words and move trailing punctuation to the front, which is
 * where a Persian reader expects it.
 */
export const visualOrder = (text) => {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return ''
  const trailing = trimmed.match(/[.,!?;:،؛؟…]+$/)
  const core = trailing ? trimmed.slice(0, -trailing[0].length) : trimmed
  const words = core.split(/\s+/).filter(Boolean).reverse()
  if (trailing) words.unshift(trailing[0])
  return words.join(' ')
}

/**
 * Break an RTL line into display rows. In visual order the string starts with
 * the last spoken words, so the wrapped rows are reversed to put the start of
 * the sentence on the top row.
 */
export const breakVisualLines = (text, { width, fontSize, reverse = false, margin = 40 }) => {
  const words = String(text).split(/\s+/).filter(Boolean)
  if (words.length <= 1) return text
  const perChar = Math.max(0.3, fontSize * 0.64)
  const usable = Math.max(80, width - 2 * (margin ?? 40) - 24)
  const limit = Math.max(4, Math.floor(usable / perChar))
  // Override tags take no room on screen, so only the visible text is measured.
  const visible = (word) => word.replace(/\{[^}]*\}/g, '').length
  const rows = []
  let current = ''
  let currentLength = 0
  for (const word of words) {
    const length = visible(word)
    if (current && currentLength + length + 1 > limit) {
      rows.push(current)
      current = word
      currentLength = length
    } else {
      current = current ? `${current} ${word}` : word
      currentLength += length + (current === word ? 0 : 1)
    }
  }
  if (current) rows.push(current)
  return (reverse ? rows.reverse() : rows).join('\\N')
}

/** "#000000" plus an opacity (0..1) as an ASS &HAABBGGRR colour. */
export const toAssColour = (hex, opacity = 1) => {
  const clean = String(hex ?? '').replace('#', '').padEnd(6, '0').slice(0, 6)
  const alpha = Math.round((1 - Math.min(1, Math.max(0, Number(opacity)))) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase()
  return `&H${alpha}${clean.slice(4, 6)}${clean.slice(2, 4)}${clean.slice(0, 2)}`.toUpperCase()
}

/**
 * Concat's word states: a word already said is plain, the word being said is
 * highlighted (yellow or green, optionally with a motion), the ones still to
 * come can be dimmed to 45% opacity.
 */
const wordState =
  ({ colour = YELLOW, motion = '', dimUpcoming = false } = {}) =>
  (_word, index, current, currentIndex) => {
    // ASS overrides last until changed: every word sets its colour explicitly,
    // or the highlight would spill over the rest of the line.
    if (current) return `{\\1c${colour}${motion}}`
    if (index > currentIndex) return `{\\1c${WHITE}\\alpha&H8C&}`
    return `{\\1c${WHITE}}`
  }

const assTime = (seconds) => {
  const ms = Math.max(0, Math.round(seconds * 1000))
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const cs = Math.floor((ms % 1000) / 10)
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

// Braces open override blocks in ASS, so they are the only thing neutralised.
const escapeText = (text) =>
  String(text)
    .replaceAll('{', '(')
    .replaceAll('}', ')')
    .replaceAll('\n', '\\N')
    .trim()

/**
 * Display form of a piece of text. `visual` reorders RTL text for renderers
 * without bidi (libass here); `logical` keeps it for players that do apply it.
 */
const display = (text, bidi = 'visual') => (bidi === 'visual' && isRtl(text) ? visualOrder(text) : text)

/** BGR colour from a hue, for the rainbow style. */
const hueColour = (index) => {
  const hue = (index * 55) % 360
  const x = 1 - Math.abs(((hue / 60) % 2) - 1)
  const [r, g, b] =
    hue < 60
      ? [1, x, 0]
      : hue < 120
        ? [x, 1, 0]
        : hue < 180
          ? [0, 1, x]
          : hue < 240
            ? [0, x, 1]
            : hue < 300
              ? [x, 0, 1]
              : [1, 0, x]
  const hex = (value) => Math.round(value * 255).toString(16).padStart(2, '0').toUpperCase()
  return `&H00${hex(b)}${hex(g)}${hex(r)}&`
}

/**
 * When only line timing exists (for example after translating an SRT), the
 * line is split into words and the duration is shared by word length.
 */
export const estimatedWords = (cue) => {
  const tokens = String(cue.text ?? '').trim().split(/\s+/).filter(Boolean)
  if (!tokens.length) return []
  const weights = tokens.map((word) => Math.max(2, [...word].length))
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const duration = Math.max(0.2, cue.end - cue.start)
  let cursor = cue.start
  return tokens.map((word, index) => {
    const span = (duration * weights[index]) / total
    const start = cursor
    cursor += span
    return { start, end: cursor, text: word, estimated: true }
  })
}

/** Real word timings when the engine gave them, estimated ones otherwise. */
const wordsFor = (cue) => (cue.words?.length ? cue.words : estimatedWords(cue))

/** Karaoke body for LTR text: one \k tag per word. */
const karaokeBody = (cue, fill = 'k', { rtl = false } = {}) => {
  const words = wordsFor(cue)
  if (!words.length) return null
  // In RTL the words are displayed in reverse, so the running \k clock would
  // follow the display and not the speech. \kt sets each word's own start
  // time, so the colour changes exactly when the word is spoken.
  if (rtl) {
    const parts = []
    for (const word of [...words].reverse()) {
      const at = Math.max(0, Math.round((word.start - cue.start) * 100))
      parts.push(`{\\kt${at}}${escapeText(word.text)} `)
    }
    return parts.join('')
  }
  let cursor = cue.start * 100
  const parts = []
  for (const word of words) {
    const start = Math.max(cursor, word.start * 100)
    const gap = Math.round(start - cursor)
    if (gap > 0) parts.push(`{\\k${gap}}`)
    const duration = Math.max(1, Math.round(word.end * 100 - start))
    parts.push(`{\\${fill}${duration}}${escapeText(word.text)} `)
    cursor = start + duration
  }
  return parts.join('')
}

/**
 * Word animation as one event per word: the words shown so far, each styled by
 * `decorate(word, index, isCurrent)`. RTL lines are joined in reverse so the
 * first spoken word sits on the right.
 */
const wordEvents = (
  cue,
  { decorate = () => '', showAll = false, width = 1080, fontSize = 60, margin = 40, height = 1920, marginBottom = 115, bidi = 'logical' } = {},
) => {
  const words = wordsFor(cue)
  if (!words.length) return []
  const rtl = isRtl(cue.text)
  const events = []
  // Every event draws the same words at the same anchor: only colours change.
  const anchor = `{\\an2\\pos(${Math.round(width / 2)},${Math.round(height - marginBottom)})}`
  words.forEach((word, index) => {
    const from = assTime(word.start)
    const to = assTime(words[index + 1]?.start ?? cue.end)
    const visible = showAll ? words.map((_, i) => i) : words.slice(0, index + 1).map((_, i) => i)
    const pieces = visible.map(
      (i) => `${decorate(words[i], i, i === index, index)}${escapeText(words[i].text)}`,
    )
    const joined = pieces.join(' ')
    // Word events must wrap too, or a long line runs past the margins.
    const text = rtl
      ? joined
      : joined
    events.push(`Dialogue: 0,${from},${to},Default,,0,0,0,,${anchor}${text}`)
  })
  return events
}

/**
 * Wrap words into rows that fit the usable width. Each word is measured with
 * the font's own shaped advances (HarfBuzz, RTL shaping), scaled the way libass
 * scales a style: the font size spans the face's ascent + descent
 * (winAscent + winDescent), not one em.
 */
const layoutRows = (words, { width, fontSize, margin, font }) => {
  const metrics = /^vazirmatn/i.test(String(font ?? '')) ? VAZIRMATN : null
  const space = metrics ? (metrics.space / metrics.lineUnits) * fontSize : fontSize * 0.4
  const measure = (text) =>
    metrics
      ? (advanceUnits(text, metrics) / metrics.lineUnits) * fontSize
      : [...String(text)].length * fontSize * 0.45
  const usable = Math.max(80, width - 2 * margin)
  const rows = []
  let row = []
  let rowWidth = 0
  for (const word of words) {
    const size = measure(word.text)
    if (row.length && rowWidth + space + size > usable) {
      rows.push({ items: row, width: rowWidth })
      row = []
      rowWidth = 0
    }
    rowWidth += (row.length ? space : 0) + size
    row.push({ word, size })
  }
  if (row.length) rows.push({ items: row, width: rowWidth })
  return { rows, space }
}

/** Rows for a plain (not word-by-word) caption; explicit newlines stay breaks. */
const plainRows = (text, { width, fontSize, margin, font }) => {
  const rows = []
  for (const paragraph of String(text).split('\n')) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean).map((word) => ({ text: word }))
    if (words.length) rows.push(...layoutRows(words, { width, fontSize, margin, font }).rows)
  }
  return rows
}

/** Row pitch: a multiple of the font size, 1.35 when unset or invalid. */
const rowPitch = (fontSize, lineHeight) =>
  Math.round(fontSize * (Number(lineHeight) > 0 ? Number(lineHeight) : 1.35))

/** Rows of a plain caption placed at the chosen line height; null for one row. */
const manualRows = (cue, { width, height, fontSize, margin, marginBottom, font, lineHeight }) => {
  const rows = plainRows(cue.text, { width, fontSize, margin, font })
  if (rows.length <= 1) return null
  const gap = rowPitch(fontSize, lineHeight)
  return rows.map((current, rowIndex) => ({
    body: current.items.map(({ word }) => escapeText(word.text)).join(' '),
    y: Math.round(height - marginBottom - (rows.length - 1 - rowIndex) * gap),
  }))
}

// Word-by-word styles drawn as positioned single-word events: a bidi player
// has nothing to reorder inside a one-word run, and each animation applies to
// its own word only. `upcoming` / `current` / `spoken` are the three states.
const POSITIONED_WORD_STYLES = {
  highlight: { upcoming: { dim: true }, current: { colour: YELLOW }, spoken: {} },
  pop: { upcoming: { dim: true }, current: { colour: '&H006BE236', motion: MOTIONS.pop }, spoken: {} },
  flash: { upcoming: { dim: true }, current: { colour: YELLOW, motion: MOTIONS.bounce }, spoken: {} },
  subtle: { upcoming: { dim: true }, current: {}, spoken: {} },
  bounce: { current: { motion: '\\t(0,120,\\fscx118\\fscy118)\\t(120,280,\\fscx100\\fscy100)' } },
  zoom: { current: { motion: '\\t(0,140,\\fscx145\\fscy145)\\t(140,320,\\fscx100\\fscy100)' } },
  rainbow: { rainbow: true },
  words: { reveal: true },
  karaoke: { fill: true },
}

const stateTags = (state = {}) =>
  `${state.colour ? `\\1c${state.colour}` : ''}${state.dim ? '\\alpha&H8C&' : ''}${state.motion ?? ''}`

/** Centre x and y for every word, wrapping at the usable width. */
const wordPositions = (words, { width, height, fontSize, margin, marginBottom, font, lineHeight }) => {
  const rtl = isRtl(words.map((word) => word.text).join(' '))
  const { rows, space } = layoutRows(words, { width, fontSize, margin, font })
  // Row height as a multiple of the font size; the default keeps a little
  // air between two rows, a larger value spreads them out.
  const rowGap = rowPitch(fontSize, lineHeight)
  const placed = []
  rows.forEach((current, rowIndex) => {
    // row 1 is the start of the sentence: the top row
    const y = Math.round(height - marginBottom - (rows.length - 1 - rowIndex) * rowGap)
    // RTL rows start at the right edge, LTR rows at the left; both centred.
    let edge = rtl ? width / 2 + current.width / 2 : width / 2 - current.width / 2
    for (const { word, size } of current.items) {
      const x = Math.round(rtl ? edge - size / 2 : edge + size / 2)
      placed.push({ word, x, y, index: words.indexOf(word) })
      edge += rtl ? -(size + space) : size + space
    }
  })
  return placed
}

/**
 * One Dialogue per word per state, each containing a SINGLE word. A bidi
 * player has nothing to reorder inside a one word run, so the sentence keeps
 * its order while the highlight moves from word to word.
 */
const positionedWordEvents = (
  cue,
  { width, height, fontSize, margin, marginBottom, font = 'Vazirmatn', lineHeight = 1.35, config = POSITIONED_WORD_STYLES.highlight, style = 'Default' },
) => {
  const words = wordsFor(cue)
  if (!words.length) return []
  const events = []
  for (const { word, x, y, index } of wordPositions(words, { width, height, fontSize, margin, marginBottom, font, lineHeight })) {
    const text = escapeText(word.text)
    const at = (from, to, tags) =>
      events.push(`Dialogue: 0,${assTime(from)},${assTime(to)},${style},,0,0,0,,{\\an5\\pos(${x},${y})${tags}}${text}`)
    const start = Math.max(cue.start, word.start)
    const finish = Math.min(cue.end, word.end)
    if (config.rainbow) {
      at(cue.start, cue.end, `\\1c${hueColour(index)}`)
    } else if (config.reveal) {
      if (start < cue.end) at(start, cue.end, '')
    } else if (config.fill) {
      if (start > cue.start) at(cue.start, start, `\\1c${WHITE}`)
      if (finish > start) {
        const centis = Math.max(1, Math.round((finish - start) * 100))
        at(start, finish, `\\kf${centis}`)
      }
      if (cue.end > finish) at(finish, cue.end, `\\1c${YELLOW}`)
    } else {
      if (start > cue.start) at(cue.start, start, stateTags(config.upcoming))
      if (finish > start) at(start, finish, stateTags(config.current))
      if (cue.end > finish) at(finish, cue.end, stateTags(config.spoken))
    }
  }
  return events
}

/**
 * One rectangle around every row of a sentence. Word-by-word captions draw
 * each word as its own event; giving each of those events a semi-transparent
 * box makes overlapping boxes stack and show darker stripes. A single box
 * behind the whole sentence keeps one uniform colour.
 */
const sentenceBox = (cue, { width, height, fontSize, margin, marginBottom, font = 'Vazirmatn', lineHeight = 1.35 }) => {
  const words = wordsFor(cue)
  if (!words.length) return null
  const { rows } = layoutRows(words, { width, fontSize, margin, font })
  if (!rows.length) return null
  const gap = rowPitch(fontSize, lineHeight)
  const outline = Math.max(6, Math.round(fontSize * 0.18))
  const widest = Math.max(...rows.map((row) => row.width))
  const centre = width / 2
  const x = Math.max(0, Math.floor(centre - widest / 2 - outline))
  const right = Math.min(width, Math.ceil(centre + widest / 2 + outline))
  const topY = Math.round(height - marginBottom - (rows.length - 1) * gap)
  const bottomY = Math.round(height - marginBottom)
  const y = Math.max(0, Math.floor(topY - (fontSize / 2 + outline)))
  const bottom = Math.min(height, Math.ceil(bottomY + (fontSize / 2 + outline)))
  if (right <= x || bottom <= y) return null
  return { x, y, width: right - x, height: bottom - y }
}

/** A filled ASS vector rectangle; `colour` is &HAABBGGRR from toAssColour. */
const sentenceBackgroundEvent = (start, end, box, colour) =>
  `Dialogue: 0,${start},${end},Plain,,0,0,0,,{\\an7\\pos(${box.x},${box.y})\\p1\\bord0\\shad0\\1c&H${colour.slice(4, 10)}&\\1a&H${colour.slice(2, 4)}&}m 0 0 l ${box.width} 0 l ${box.width} ${box.height} 0 ${box.height}{\\p0}`

/** Typewriter: each word reveals the text spoken so far, re-centred as it grows. */
const typewriterEvents = (
  cue,
  { width, height, fontSize, margin, marginBottom, font = 'Vazirmatn', lineHeight = 1.35, style = 'Default' },
) => {
  const words = wordsFor(cue)
  if (!words.length) return []
  const events = []
  words.forEach((word, index) => {
    const from = Math.max(cue.start, word.start)
    const to = Math.max(from, words[index + 1]?.start ?? cue.end)
    if (to <= from) return
    const prefix = words.slice(0, index + 1)
    const rows = layoutRows(prefix, { width, fontSize, margin, font }).rows
    const gap = rowPitch(fontSize, lineHeight)
    rows.forEach((current, rowIndex) => {
      const y = Math.round(height - marginBottom - (rows.length - 1 - rowIndex) * gap)
      const body = current.items.map(({ word: item }) => escapeText(item.text)).join(' ')
      events.push(`Dialogue: 0,${assTime(from)},${assTime(to)},${style},,0,0,0,,{\\an2\\pos(${Math.round(width / 2)},${y})}${body}`)
    })
  })
  return events
}

/**
 * Advance width of one word in font units. Letters join according to their
 * baked flags, and a lam + alef pair is the one ligature glyph the font makes.
 */
const advanceUnits = (text, metrics) => {
  const cps = [...String(text)].map((ch) => ch.codePointAt(0))
  const info = (cp) => metrics.adv[cp.toString(16)]
  let total = 0
  for (let i = 0; i < cps.length; i += 1) {
    const cp = cps[i]
    const next = cps[i + 1]
    if (cp === 0x644 && next !== undefined) {
      const ligature = metrics.ligatures[`644+${next.toString(16)}`]
      if (ligature !== undefined) {
        total += ligature
        i += 1
        continue
      }
    }
    const glyph = info(cp)
    if (!glyph) continue
    const before = i > 0 ? info(cps[i - 1]) : null
    const after = next !== undefined ? info(next) : null
    const joinsBefore = Boolean(before && before[4] & 2 && glyph[4] & 1)
    const joinsAfter = Boolean(after && glyph[4] & 2 && after[4] & 1)
    total += joinsBefore && joinsAfter ? glyph[3] : joinsBefore ? glyph[2] : joinsAfter ? glyph[1] : glyph[0]
  }
  return total
}

/**
 * Build a complete ASS document.
 *
 * @param {Array<{start: number, end: number, text: string, words?: Array}>} cues
 * @param {{style?: string, width?: number, height?: number, font?: string, fontScale?: number}} options
 * @returns {string}
 */
export function buildAss(
  cues,
  {
    style = 'classic',
    width = 1080,
    height = 1920,
    font = 'Vazirmatn',
    fontScale = 0.055,
    fontSize = 0,
    bidi = 'logical',
    padding = 40,
    lineHeight = 1.35,
    background = '',
    backgroundOpacity = 0.6,
  } = {},
) {
  const named = CAPTION_STYLES[style] ? style : 'classic'
  const scale = Math.min(0.2, Math.max(0.02, Number(fontScale) || 0.055))
  const size = Number(fontSize) > 0 ? Math.round(Number(fontSize)) : Math.round(Math.min(width, height) * scale)
  const marginBottom = Math.round(height * 0.06)

  const colours =
    named === 'karaoke' || named === 'bounce' || named === 'zoom'
      ? { primary: YELLOW, secondary: WHITE }
      : named === 'words' || named === 'typewriter'
        ? { primary: WHITE, secondary: TRANSPARENT }
        : { primary: WHITE, secondary: WHITE }

  const hasBackground = Boolean(background) || named === 'box'
  const borderStyle = hasBackground ? 3 : 1
  // With BorderStyle 3 libass paints the box with the outline colour, not the
  // back colour, so the chosen background goes there (alpha included).
  const boxColour = background
    ? toAssColour(background, backgroundOpacity)
    : named === 'box'
      ? BOX_BLUE
      : '&H00000000'
  const outlineColour = hasBackground ? boxColour : '&H00000000'
  const backColour = hasBackground ? boxColour : '&H80000000'
  const outline = hasBackground ? Math.max(6, Math.round(size * 0.18)) : 3
  // A box style draws its shadow as a second copy of the box, so keeping the
  // shadow on would paint the box twice and make the chosen opacity stronger.
  const shadow = hasBackground ? 0 : 1
  const margin = Math.min(Math.round(width / 3), Math.max(0, Math.round(padding)))
  // Word-positioned captions (and the logical typewriter) paint one uniform
  // rectangle for the whole sentence instead of a box around every event.
  // Their text events then use a plain style with no box of their own.
  const styledBackground = bidi === 'logical' && hasBackground && (Boolean(POSITIONED_WORD_STYLES[named]) || named === 'typewriter')

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    // 2: no automatic wrapping; the lines are broken here so an RTL block
    // reads from its first line at the top.
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${font},${size},${colours.primary},${colours.secondary},${outlineColour},${backColour},0,0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},2,${margin},${margin},${marginBottom},1`,
    ...(styledBackground
      ? [`Style: Plain,${font},${size},${colours.primary},${colours.secondary},&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,${margin},${margin},${marginBottom},1`]
      : []),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]

  const events = []
  for (const cue of cues) {
    const cueEvents = []
    const text = escapeText(cue.text)
    if (!text) continue
    const start = assTime(cue.start)
    const end = assTime(cue.end)
    const rtl = isRtl(cue.text)
    const line = (body, from = start, to = end) => {
      cueEvents.push(`Dialogue: 0,${from},${to},Default,,0,0,0,,${body}`)
    }
    // For the `...spread ? ... : ...` branches that need a list.
    const lineOnly = (body) => {
      line(body)
      return []
    }
    const rawShown = display(escapeText(cue.text), bidi)
    // Wrap here (WrapStyle 2): in visual order the rows are reversed so the
    // sentence starts on the top row; in logical order the player keeps them.
    const shown = (bidi === 'visual' && rtl)
      ? breakVisualLines(rawShown, { width, fontSize: size, margin, reverse: true })
      : rawShown

    // Every word-by-word style is placed word by word (one word per event), so
    // libass has no multi-word RTL run to reorder and each animation stays on
    // its own word. Plain styles keep one dialogue per row.
    const positionedConfig = bidi === 'logical' ? POSITIONED_WORD_STYLES[named] : null
    const manual = bidi === 'logical' ? manualRows(cue, { width, height, fontSize: size, margin, marginBottom, font, lineHeight }) : null
    const centre = Math.round(width / 2)
    const bottom = Math.round(height - marginBottom)
    const backgroundForSentence = () => {
      if (!styledBackground) return
      const box = sentenceBox(cue, { width, height, fontSize: size, margin, marginBottom, font, lineHeight })
      if (box) cueEvents.push(sentenceBackgroundEvent(start, end, box, boxColour))
    }
    if (positionedConfig) {
      backgroundForSentence()
      cueEvents.push(
        ...positionedWordEvents(cue, { width, height, fontSize: size, margin, marginBottom, font, lineHeight, config: positionedConfig, style: styledBackground ? 'Plain' : 'Default' }),
      )
    } else if (named === 'typewriter' && bidi === 'logical') {
      backgroundForSentence()
      cueEvents.push(...typewriterEvents(cue, { width, height, fontSize: size, margin, marginBottom, font, lineHeight, style: styledBackground ? 'Plain' : 'Default' }))
    } else switch (named) {
      case 'pop':
        cueEvents.push(
          ...wordEvents(cue, { bidi,
            width,
            height,
            fontSize: size,
            margin,
            marginBottom,
            showAll: true,
            decorate: wordState({ colour: '&H006BE236', motion: MOTIONS.pop }),
          }),
        )
        break
      case 'flash':
        cueEvents.push(
          ...wordEvents(cue, { bidi,
            width,
            height,
            fontSize: size,
            margin,
            marginBottom,
            showAll: true,
            decorate: wordState({ colour: YELLOW, motion: MOTIONS.bounce }),
          }),
        )
        break
      case 'subtle':
        cueEvents.push(
          ...wordEvents(cue, { bidi,
            width,
            height,
            fontSize: size,
            margin,
            marginBottom,
            showAll: true,
            decorate: wordState({ colour: WHITE, dimUpcoming: true }),
          }),
        )
        break
      case 'fade':
        if (manual) {
          for (const { body, y } of manual) line(`{\\an2\\pos(${centre},${y})\\fad(250,150)}${body}`)
        } else line(`{\\fad(250,150)}${shown}`)
        break
      case 'slide':
        if (manual) {
          for (const { body, y } of manual) {
            line(`{\\an2\\fad(200,0)\\move(${centre},${y + 60},${centre},${y},0,220)}${body}`)
          }
        } else line(`{\\an2\\fad(200,0)\\move(${centre},${bottom + 60},${centre},${bottom},0,220)}${shown}`)
        break
      case 'shake':
        if (manual) {
          for (const { body, y } of manual) {
            line(`{\\an2\\pos(${centre},${y})\\fad(80,0)\\t(0,60,\\frz2)\\t(60,120,\\frz-2)\\t(120,180,\\frz2)\\t(180,240,\\frz-2)\\t(240,320,\\frz0)}${body}`)
          }
        } else line(`{\\fad(80,0)\\t(0,60,\\frz2)\\t(60,120,\\frz-2)\\t(120,180,\\frz2)\\t(180,240,\\frz-2)\\t(240,320,\\frz0)}${shown}`)
        break
      case 'box':
        if (manual) {
          for (const { body, y } of manual) {
            line(`{\\an2\\fad(200,0)\\move(${centre},${y + 40},${centre},${y},0,220)}${body}`)
          }
        } else line(`{\\an2\\fad(200,0)\\move(${centre},${bottom + 40},${centre},${bottom},0,220)}${shown}`)
        break
      case 'highlight':
        // Only reached with bidi visual; logical mode is positioned above.
        cueEvents.push(
          ...wordEvents(cue, { bidi, width, height, fontSize: size, margin, marginBottom, showAll: true, decorate: wordState() }),
        )
        break
      case 'words':
        line(karaokeBody(cue) ?? text)
        break
      case 'karaoke':
        line(karaokeBody(cue, 'kf') ?? text)
        break
      case 'bounce':
        cueEvents.push(
          ...wordEvents(cue, { bidi, width, height, fontSize: size, margin, marginBottom,
            showAll: true,
            decorate: (_word, _index, current) =>
              current ? `{\\t(0,120,\\fscx118\\fscy118)\\t(120,280,\\fscx100\\fscy100)}` : '',
          }),
        )
        break
      case 'zoom':
        cueEvents.push(
          ...wordEvents(cue, { bidi, width, height, fontSize: size, margin, marginBottom,
            showAll: true,
            decorate: (_word, _index, current) =>
              current ? `{\\t(0,140,\\fscx145\\fscy145)\\t(140,320,\\fscx100\\fscy100)}` : '',
          }),
        )
        break
      case 'rainbow':
        cueEvents.push(
          ...wordEvents(cue, { bidi, width, height, fontSize: size, margin, marginBottom, showAll: true, decorate: (_word, index) => `{\\1c${hueColour(index)}}` }),
        )
        break
      case 'typewriter':
        // Only reached with bidi visual; logical mode is handled above.
        cueEvents.push(...wordEvents(cue, { bidi, width, height, fontSize: size, margin, marginBottom }))
        break
      default: {
        if (manual) {
          for (const { body, y } of manual) line(`{\\an2\\pos(${centre},${y})}${body}`)
        } else line(shown)
        break
      }
    }
    const rows = (text) => (text.match(/\\N/g) ?? []).length + 1
    for (const event of cueEvents) {
      const head = event.slice(0, event.lastIndexOf(',,') + 2)
      const body = event.slice(event.lastIndexOf(',,') + 2)
      events.push({ head, body, rows: rows(body) })
    }
  }
  // One height for the whole file: the block never moves, not even between cues.
  const tallest = Math.max(1, ...events.map((event) => event.rows ?? 1))
  const lines = events.map((event) =>
    typeof event === 'string'
      ? event
      : `${event.head}${'\\N'.repeat(tallest - event.rows)}${event.body}`,
  )
  return `${[...header, ...lines].join('\n')}\n`
}
