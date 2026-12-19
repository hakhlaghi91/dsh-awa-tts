/**
 * ASS subtitle generation with caption styles.
 *
 * The styles reuse one mechanism - karaoke timing tags (\\k) built from word
 * timings - so a line can highlight the word being spoken, reveal words one by
 * one, or pop in as a whole. Without word timings every style falls back to
 * line timing.
 *
 * @module ass
 */

export const CAPTION_STYLES = {
  classic: {
    label: 'کلاسیک',
    description: 'متن سفید با حاشیهٔ سیاه',
  },
  highlight: {
    label: 'هایلایت کلمه‌به‌کلمه',
    description: 'کلمهٔ در حال گفتن رنگی می‌شود',
  },
  words: {
    label: 'یکی‌یکی',
    description: 'کلمات به‌ترتیب گفتن ظاهر می‌شوند',
  },
  pop: {
    label: 'پاپ',
    description: 'هر خط با بزرگ‌شدن کوتاه ظاهر می‌شود',
  },
}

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

/**
 * Karaoke body for one cue: one \\k tag per word, filled from the word timings
 * (or one tag for the whole line when there are none).
 */
const karaokeBody = (cue) => {
  if (!cue.words?.length) return escapeText(cue.text)
  let cursor = cue.start * 100
  const parts = []
  for (const word of cue.words) {
    const start = Math.max(cursor, word.start * 100)
    const duration = Math.max(1, word.end * 100 - start)
    if (start > cursor) parts.push(`{\\k${Math.round(start - cursor)}}`)
    parts.push(`{\\k${Math.round(duration)}}${escapeText(word.text)} `)
    cursor = start + duration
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

  // Primary is what a word turns into once spoken; secondary is before.
  const colours =
    named === 'highlight'
      ? { primary: '&H0000FFFF', secondary: '&H00FFFFFF' } // yellow over white
      : named === 'words'
        ? { primary: '&H00FFFFFF', secondary: '&HFF000000' } // invisible until spoken
        : { primary: '&H00FFFFFF', secondary: '&H00FFFFFF' }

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
    `Style: Default,${font},${fontSize},${colours.primary},${colours.secondary},&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,${Math.round(height * 0.06)},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]

  const events = []
  for (const cue of cues) {
    const text = escapeText(cue.text)
    if (!text) continue
    if (named === 'pop') {
      events.push(
        `Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Default,,0,0,0,,` +
          `{\\fscx60\\fscy60\\alpha&H80&\\t(0,140,\\fscx100\\fscy100\\alpha&H00&)}${text}`,
      )
    } else if (named === 'highlight' || named === 'words') {
      events.push(`Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Default,,0,0,0,,${karaokeBody(cue)}`)
    } else {
      events.push(`Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Default,,0,0,0,,${text}`)
    }
  }
  return `${[...header, ...events].join('\n')}\n`
}
