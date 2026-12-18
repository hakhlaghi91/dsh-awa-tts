import { AwaError } from './errors.js'

const TIMESTAMP =
  /^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})(?:\s+.*)?$/

const padMs = (value) => `${value}`.padEnd(3, '0').slice(0, 3)

export function timestampToSeconds(hours, minutes, seconds, millis) {
  return (
    Number(hours) * 3600 +
    Number(minutes) * 60 +
    Number(seconds) +
    Number(padMs(millis)) / 1000
  )
}

export function formatTimestamp(seconds) {
  const clamped = Math.max(0, Number(seconds) || 0)
  const totalMs = Math.round(clamped * 1000)
  const ms = totalMs % 1000
  const totalSeconds = Math.floor(totalMs / 1000)
  const s = totalSeconds % 60
  const m = Math.floor(totalSeconds / 60) % 60
  const h = Math.floor(totalSeconds / 3600)
  const two = (n) => String(n).padStart(2, '0')
  return `${two(h)}:${two(m)}:${two(s)},${padMs(ms)}`
}

/**
 * Parse SubRip text into ordered cues.
 *
 * Accepts a BOM, CRLF/CR line endings, comma or dot millisecond separators,
 * optional cue numbers, multiline cue text and trailing position settings
 * after the timestamp arrow.
 */
export function parseSrt(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new AwaError('SRT_PARSE_ERROR', 'The SRT input is empty.')
  }
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const blocks = text.split(/\n{2,}/)
  const cues = []
  for (const [blockIndex, rawBlock] of blocks.entries()) {
    const block = rawBlock.trim()
    if (!block) continue
    const lines = block.split('\n')
    let cursor = 0
    if (/^\d+$/.test(lines[0]?.trim() ?? '') && lines.length > 1) cursor = 1
    const timeLine = lines[cursor]?.trim() ?? ''
    const match = TIMESTAMP.exec(timeLine)
    if (!match) {
      throw new AwaError(
        'SRT_PARSE_ERROR',
        `Invalid SRT timestamp line in block ${blockIndex + 1}.`,
        { block: blockIndex + 1, line: timeLine || null },
      )
    }
    const start = timestampToSeconds(match[1], match[2], match[3], match[4])
    const end = timestampToSeconds(match[5], match[6], match[7], match[8])
    if (end < start) {
      throw new AwaError(
        'SRT_PARSE_ERROR',
        `Cue ${blockIndex + 1} ends before it starts.`,
        { block: blockIndex + 1, start, end },
      )
    }
    const textLines = lines.slice(cursor + 1).filter((line) => line.trim() !== '')
    if (textLines.length === 0) {
      throw new AwaError(
        'SRT_PARSE_ERROR',
        `Cue ${blockIndex + 1} has no text.`,
        { block: blockIndex + 1 },
      )
    }
    cues.push({
      index: cues.length + 1,
      sourceIndex: /^\d+$/.test(lines[0]?.trim() ?? '')
        ? Number(lines[0].trim())
        : null,
      start,
      end,
      text: textLines.join('\n'),
    })
  }
  if (cues.length === 0) {
    throw new AwaError('SRT_PARSE_ERROR', 'No SRT cues were found.')
  }
  cues.sort((a, b) => a.start - b.start)
  return cues.map((cue, index) => ({ ...cue, index: index + 1 }))
}

export function serializeSrt(cues) {
  return cues
    .map(
      (cue, index) =>
        `${index + 1}\n${formatTimestamp(cue.start)} --> ${formatTimestamp(cue.end)}\n${cue.text}`,
    )
    .join('\n\n')
    .concat('\n')
}

/**
 * Turn overlapping cues (typical for YouTube auto-captions, which roll the
 * previous line into the next one) into sequential cues.
 *
 * Overlapping neighbours are merged with rolling-text de-duplication, but a
 * merged cue is capped by `maxCueSeconds`/`maxCueChars` so a whole video does
 * not collapse into one cue. When a cap forces a split, the next cue starts at
 * the previous cue's end to keep the result non-overlapping and usable for TTS.
 */
export function normalizeCues(
  cues,
  { maxCueSeconds = 12, maxCueChars = 300 } = {},
) {
  const sorted = [...cues].sort((a, b) => a.start - b.start)
  const out = []
  let previousRaw = ''
  for (const cue of sorted) {
    const text = String(cue.text ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) continue
    const last = out.at(-1)
    const overlaps = last && cue.start < last.end - 0.001
    const withinCap =
      last &&
      Math.max(last.end, cue.end) - last.start <= maxCueSeconds &&
      last.text.length + text.length <= maxCueChars
    if (overlaps && withinCap) {
      let addition = text
      if (previousRaw && text.startsWith(previousRaw)) {
        addition = text.slice(previousRaw.length).trim()
      } else if (last.text.endsWith(text)) {
        addition = ''
      }
      if (addition && !last.text.endsWith(addition)) {
        last.text = `${last.text} ${addition}`.trim()
      }
      last.end = Math.max(last.end, cue.end)
    } else {
      const start = Math.max(cue.start, last?.end ?? 0)
      out.push({
        index: out.length + 1,
        start,
        end: Math.max(cue.end, start + 0.05),
        text,
      })
    }
    previousRaw = text
  }
  return out.map((cue, index) => ({ ...cue, index: index + 1 }))
}
