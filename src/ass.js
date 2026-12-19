/**
 * ASS subtitle generation with caption styles.
 *
 * Every animation is built from the standard ASS override tags (documented at
 * https://aegisub.org/docs/latest/ass_tags/): karaoke timing (\\k, \\kf) from
 * the word timings, transforms (\\t) for the motion, and the line tags
 * (\\move, \\fad, \\frz) for the whole-line effects.
 *
 * @module ass
 */

export const CAPTION_STYLES = {
  classic: { label: 'کلاسیک', description: 'متن سفید با حاشیهٔ سیاه' },
  highlight: { label: 'هایلایت کلمه‌به‌کلمه', description: 'کلمهٔ در حال گفتن رنگی می‌شود' },
  words: { label: 'یکی‌یکی', description: 'کلمات به‌ترتیب گفتن ظاهر می‌شوند' },
  karaoke: { label: 'کروکی', description: 'پر شدن نرم هر کلمه' },
  bounce: { label: 'پرش', description: 'هر کلمه کمی بزرگ و برگشت' },
  zoom: { label: 'زوم', description: 'کلمهٔ در حال گفتن بزرگ می‌شود' },
  rainbow: { label: 'رنگین‌کمان', description: 'هر کلمه یک رنگ' },
  typewriter: { label: 'ماشین‌تحریر', description: 'حرف‌به‌حرف نوشته می‌شود' },
  pop: { label: 'پاپ', description: 'هر خط با بزرگ‌شدن کوتاه ظاهر می‌شود' },
  fade: { label: 'محو', description: 'ظهور و محو نرم' },
  slide: { label: 'سرخوردن', description: 'خط از پایین بالا می‌آید' },
  shake: { label: 'لرزش', description: 'خط کمی می‌لرزد' },
  box: { label: 'جعبه', description: 'پس‌زمینهٔ رنگی پشت متن' },
}

const WHITE = '&H00FFFFFF'
const YELLOW = '&H0000FFFF'
const TRANSPARENT = '&HFF000000'
const BOX_BLUE = '&HC8A0601'

const assTime = (seconds) => {
  const ms = Math.max(0, Math.round(seconds * 1000))
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const cs = Math.floor((ms % 1000) / 10)
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

// Braces open override blocks in ASS, so they are the only thing neutralised;
// a backslash stays as typed (only \N is special and that comes from newlines).
const escapeText = (text) =>
  String(text)
    .replaceAll('{', '(')
    .replaceAll('}', ')')
    .replaceAll('\n', '\\N')
    .trim()

/** BGR colour from a hue, for the rainbow style. */
const hueColour = (index) => {
  const hue = (index * 55) % 360
  const c = 1
  const x = 1 - Math.abs(((hue / 60) % 2) - 1)
  const [r, g, b] =
    hue < 60
      ? [c, x, 0]
      : hue < 120
        ? [x, c, 0]
        : hue < 180
          ? [0, c, x]
          : hue < 240
            ? [0, x, c]
            : hue < 300
              ? [x, 0, c]
              : [c, 0, x]
  const hex = (value) => Math.round(value * 255).toString(16).padStart(2, '0').toUpperCase()
  return `&H00${hex(b)}${hex(g)}${hex(r)}&`
}

/**
 * When only line timing exists (for example after translating an SRT), the
 * line is split into words and the duration is shared by word length, so a
 * karaoke style still animates reasonably. It is an estimate, not a measure.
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

/**
 * One karaoke block per word. `decorate(word, atMs, index)` returns extra tags
 * placed in the same override block as the karaoke tag of that word.
 */
const wordBlocks = (cue, { fill = 'k', decorate = () => '' } = {}) => {
  const words = wordsFor(cue)
  if (!words.length) return null
  const lineStart = cue.start
  let cursor = cue.start * 100
  const parts = []
  words.forEach((word, index) => {
    const start = Math.max(cursor, word.start * 100)
    const duration = Math.max(1, Math.round(word.end * 100 - start))
    const gap = Math.round(start - cursor)
    if (gap > 0) parts.push(`{\\k${gap}}`)
    const at = Math.max(0, Math.round((start - lineStart * 100) * 10))
    parts.push(`{\\${fill}${duration}${decorate(word, at, index)}}${escapeText(word.text)} `)
    cursor = start + duration
  })
  return parts.join('')
}

/** Per-character karaoke, each character sharing its word's duration. */
const characterBlocks = (cue) => {
  const words = wordsFor(cue)
  if (!words.length) return null
  const parts = []
  let cursor = cue.start * 100
  for (const word of words) {
    const start = Math.max(cursor, word.start * 100)
    const total = Math.max(1, Math.round(word.end * 100 - start))
    const chars = [...escapeText(word.text)]
    if (start > cursor) parts.push(`{\\k${Math.round(start - cursor)}}`)
    const each = Math.max(1, Math.round(total / Math.max(1, chars.length)))
    for (const char of chars) parts.push(`{\\k${each}}${char}`)
    cursor = start + total
  }
  return parts.join('')
}

/**
 * Build a complete ASS document.
 *
 * @param {Array<{start: number, end: number, text: string, words?: Array}>} cues
 * @param {{style?: string, width?: number, height?: number, font?: string}} options
 * @returns {string}
 */
export function buildAss(cues, { style = 'classic', width = 1080, height = 1920, font = 'Vazirmatn' } = {}) {
  const named = CAPTION_STYLES[style] ? style : 'classic'
  const fontSize = Math.round(Math.min(width, height) * 0.055)
  const marginBottom = Math.round(height * 0.06)

  const colours =
    named === 'highlight' || named === 'karaoke' || named === 'bounce' || named === 'zoom'
      ? { primary: YELLOW, secondary: WHITE }
      : named === 'words' || named === 'typewriter'
        ? { primary: WHITE, secondary: TRANSPARENT }
        : named === 'rainbow'
          ? { primary: WHITE, secondary: WHITE }
          : { primary: WHITE, secondary: WHITE }

  const borderStyle = named === 'box' ? 3 : 1
  const backColour = named === 'box' ? BOX_BLUE : '&H80000000'
  const outline = named === 'box' ? 12 : 3

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${font},${fontSize},${colours.primary},${colours.secondary},&H00000000,${backColour},0,0,0,0,100,100,0,0,${borderStyle},${outline},1,2,40,40,${marginBottom},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]

  const events = []
  for (const cue of cues) {
    const text = escapeText(cue.text)
    if (!text) continue
    const start = assTime(cue.start)
    const end = assTime(cue.end)
    const line = (body) => `Dialogue: 0,${start},${end},Default,,0,0,0,,${body}`

    switch (named) {
      case 'pop':
        events.push(line(`{\\fscx60\\fscy60\\alpha&H80&\\t(0,140,\\fscx100\\fscy100\\alpha&H00&)}${text}`))
        break
      case 'fade':
        events.push(line(`{\\fad(250,150)}${text}`))
        break
      case 'slide':
        events.push(
          line(
            `{\\an2\\fad(200,0)\\move(${Math.round(width / 2)},${marginBottom + 60},${Math.round(width / 2)},${marginBottom},0,220)}${text}`,
          ),
        )
        break
      case 'shake':
        events.push(
          line(
            `{\\fad(80,0)\\t(0,60,\\frz2)\\t(60,120,\\frz-2)\\t(120,180,\\frz2)\\t(180,240,\\frz-2)\\t(240,320,\\frz0)}${text}`,
          ),
        )
        break
      case 'box':
        events.push(line(`{\\fad(120,120)}${text}`))
        break
      case 'highlight':
      case 'words':
        events.push(line(wordBlocks(cue) ?? text))
        break
      case 'karaoke':
        events.push(line(wordBlocks(cue, { fill: 'kf' }) ?? text))
        break
      case 'bounce':
        events.push(
          line(
            wordBlocks(cue, {
              decorate: (_word, at) =>
                `\\t(${at},${at + 120},\\fscx118\\fscy118)\\t(${at + 120},${at + 280},\\fscx100\\fscy100)`,
            }) ?? text,
          ),
        )
        break
      case 'zoom':
        events.push(
          line(
            wordBlocks(cue, {
              decorate: (_word, at) =>
                `\\t(${at},${at + 140},\\fscx145\\fscy145)\\t(${at + 140},${at + 300},\\fscx100\\fscy100)`,
            }) ?? text,
          ),
        )
        break
      case 'rainbow':
        events.push(line(wordBlocks(cue, { decorate: (_word, _at, index) => `\\1c${hueColour(index)}` }) ?? text))
        break
      case 'typewriter':
        events.push(line(characterBlocks(cue) ?? text))
        break
      default:
        events.push(line(text))
    }
  }
  return `${[...header, ...events].join('\n')}\n`
}
