import { round } from './util.js'

/** Strip SRT markup such as <i>, {\an8} and ASS override tags before TTS. */
export function plainText(text) {
  return String(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\{\\[^}]*\}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Rough spoken duration from character count at a readable rate. */
export function estimateSpeechSeconds(text, charsPerSecond = 13) {
  const cleaned = plainText(text)
  if (!cleaned) return 0
  const characters = [...cleaned].length
  return characters / Math.max(1, charsPerSecond)
}

/**
 * Group consecutive cues into TTS requests.
 *
 * A chunk is closed before it would exceed `targetSeconds` of estimated speech
 * or `maxChars` characters. Larger chunks save API quota; smaller chunks keep
 * the generated audio closer to each cue's own timing.
 */
export function chunkCues(cues, options = {}) {
  // Accept both the public settings names and short internal aliases.
  const targetSeconds = options.targetChunkSeconds ?? options.targetSeconds ?? 240
  const maxChars = options.maxChunkChars ?? options.maxChars ?? 6000
  const charsPerSecond = options.charsPerSecond ?? 13
  const styleForCue =
    typeof options.styleForCue === 'function' ? options.styleForCue : null
  const minStyleChunkSeconds = options.minStyleChunkSeconds ?? 0
  const chunks = []
  let current = null

  const flush = () => {
    if (!current) return
    chunks.push({
      index: chunks.length + 1,
      start: current.start,
      end: current.end,
      durationSeconds: round(current.end - current.start),
      estimatedSeconds: round(current.estimatedSeconds),
      text: current.texts.join(' '),
      cueCount: current.cues.length,
      style: current.style ?? null,
      cues: current.cues,
    })
    current = null
  }

  for (const cue of cues) {
    const text = plainText(cue.text)
    if (!text) continue
    const estimated = estimateSpeechSeconds(text, charsPerSecond)
    const style = styleForCue ? styleForCue(cue) : null
    if (
      current &&
      (current.estimatedSeconds + estimated > targetSeconds ||
        current.chars + text.length > maxChars ||
        (styleForCue &&
          current.style !== style &&
          current.end - current.start >= minStyleChunkSeconds))
    ) {
      flush()
    }
    if (!current) {
      current = {
        start: cue.start,
        end: cue.end,
        texts: [],
        cues: [],
        estimatedSeconds: 0,
        chars: 0,
        style,
      }
    }
    current.cues.push(cue)
    current.texts.push(text)
    current.estimatedSeconds += estimated
    current.chars += text.length
    current.end = Math.max(current.end, cue.end)
  }
  flush()
  return chunks
}

/** Compact chunk description for API responses. */
export function summarizeChunks(chunks) {
  return chunks.map((chunk) => ({
    index: chunk.index,
    start: round(chunk.start),
    end: round(chunk.end),
    durationSeconds: chunk.durationSeconds,
    estimatedSeconds: chunk.estimatedSeconds,
    cueCount: chunk.cueCount,
    textChars: chunk.text.length,
    style: chunk.style ?? null,
    textPreview:
      chunk.text.length > 120 ? `${chunk.text.slice(0, 117)}…` : chunk.text,
  }))
}
