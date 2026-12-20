/**
 * Speech to text engines for the editor.
 *
 * Four engines run locally on the phone:
 *   vosk-fa        small Persian Vosk model (fastest)
 *   vosk-en        small English Vosk model
 *   faster-whisper multilingual Whisper through CTranslate2
 *   whisper-fa     Whisper base fine-tuned on Persian, through whisper.cpp
 *
 * Every engine returns cues: {start, end, text, words?} in seconds, where
 * `words` (when the engine gives them) is [{start, end, text}].
 *
 * @module asr
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AwaError } from './errors.js'

/** Run FFmpeg and reject with its stderr tail when it fails. */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args)
    let error = ''
    child.stderr.on('data', (chunk) => {
      error += String(chunk)
    })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolve()
      else reject(new AwaError('FFMPEG_FAILED', `FFmpeg failed: ${error.slice(-500)}`))
    })
  })
}

export const ASR_PYTHON = '/root/asr-venv/bin/python'
export const WHISPER_CLI = '/root/projects/whisper.cpp/build/bin/whisper-cli'

/** Engine table: what each one runs and where its model lives. */
export const STT_ENGINES = {
  'vosk-fa': {
    label: 'Vosk فارسی · سریع',
    language: 'fa',
    kind: 'vosk',
    model: '/root/models/vosk-small-fa',
  },
  'vosk-en': {
    label: 'Vosk انگلیسی · سریع',
    language: 'en',
    kind: 'vosk',
    model: '/root/models/vosk-small-en',
  },
  'faster-whisper': {
    label: 'Faster Whisper · چندزبانه',
    language: null,
    kind: 'faster-whisper',
    model: 'base',
  },
  'whisper-fa': {
    label: 'Whisper فارسی · دقیق',
    language: 'fa',
    kind: 'whisper.cpp',
    model: '/root/models/whisper-base-fa-q8.bin',
  },
}

/** The engines with whether they can run here and now. */
export function sttEngines() {
  return Object.entries(STT_ENGINES).map(([id, engine]) => ({
    id,
    label: engine.label,
    language: engine.language,
    kind: engine.kind,
    available:
      engine.kind === 'whisper.cpp'
        ? existsSync(WHISPER_CLI) && existsSync(engine.model)
        : engine.kind === 'faster-whisper'
          ? existsSync(ASR_PYTHON)
          : existsSync(ASR_PYTHON) && existsSync(engine.model),
  }))
}

/** Run one engine over a 16 kHz mono WAV and return its cues. */
export async function transcribeWav({ wavPath, engineId, language }) {
  const engine = STT_ENGINES[engineId]
  if (!engine) {
    throw new AwaError('VALIDATION_ERROR', `Unknown STT engine "${engineId}".`, {
      allowed: Object.keys(STT_ENGINES),
    })
  }
  if (!sttEngines().find((entry) => entry.id === engineId)?.available) {
    throw new AwaError('STT_UNAVAILABLE', `The engine "${engineId}" is not installed here.`)
  }
  if (engine.kind === 'vosk') return runVosk(engine.model, wavPath)
  if (engine.kind === 'faster-whisper') return runFasterWhisper(engine.model, wavPath, language ?? null)
  return runWhisperCpp(engine.model, wavPath, engine.language)
}

const VOSK_SCRIPT = `
import json, sys, wave
from vosk import Model, KaldiRecognizer, SetLogLevel
SetLogLevel(-1)
model = Model(sys.argv[1])
wf = wave.open(sys.argv[2], 'rb')
rec = KaldiRecognizer(model, wf.getframerate())
rec.SetWords(True)
parts = []
while True:
    data = wf.readframes(4000)
    if not data:
        break
    if rec.AcceptWaveform(data):
        parts.append(json.loads(rec.Result()))
parts.append(json.loads(rec.FinalResult()))
print(json.dumps(parts))
`

const FASTER_WHISPER_SCRIPT = `
import json, sys
from faster_whisper import WhisperModel
model = WhisperModel(sys.argv[1], device='cpu', compute_type='int8')
language = sys.argv[3] or None
segments, info = model.transcribe(sys.argv[2], language=language, beam_size=5, word_timestamps=True)
out = []
for segment in segments:
    out.append({
        'text': segment.text.strip(),
        'start': segment.start,
        'end': segment.end,
        'words': [{'word': w.word, 'start': w.start, 'end': w.end} for w in (segment.words or [])],
    })
print(json.dumps({'language': info.language, 'segments': out}))
`

const collect = (child) =>
  new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolve(stdout)
      else reject(new Error(stderr.trim().slice(-500) || `exit code ${code}`))
    })
  })

async function runVosk(modelPath, wavPath) {
  const child = spawn(ASR_PYTHON, ['-c', VOSK_SCRIPT, modelPath, wavPath])
  let stdout
  try {
    stdout = await collect(child)
  } catch (error) {
    throw new AwaError('STT_FAILED', `Vosk failed: ${error.message}`)
  }
  const parts = JSON.parse(stdout.trim().split('\n').pop())
  return parts
    .filter((part) => part.text)
    .map((part) => ({
      start: part.result?.[0]?.start ?? 0,
      end: part.result?.at(-1)?.end ?? 0,
      text: part.text,
      words: (part.result ?? []).map((word) => ({ start: word.start, end: word.end, text: word.word })),
    }))
}

async function runFasterWhisper(modelName, wavPath, language) {
  const child = spawn(ASR_PYTHON, ['-c', FASTER_WHISPER_SCRIPT, modelName, wavPath, language ?? ''])
  let stdout
  try {
    stdout = await collect(child)
  } catch (error) {
    throw new AwaError('STT_FAILED', `Faster Whisper failed: ${error.message}`)
  }
  const result = JSON.parse(stdout.trim().split('\n').pop())
  return {
    language: result.language,
    cues: result.segments.map((segment) => ({
      start: segment.start,
      end: segment.end,
      text: segment.text,
      words: segment.words,
    })),
  }
}

/** "00:01:02,500" or "00:01:02.500" in seconds. */
export function parseTimestamp(value) {
  const match = String(value).match(/(\d+):(\d+):(\d+)[.,](\d+)/)
  if (!match) return 0
  return (
    Number(match[1]) * 3600 +
    Number(match[2]) * 60 +
    Number(match[3]) +
    Number(match[4].padEnd(3, '0')) / 1000
  )
}

/**
 * Whisper emits sub-word tokens ("س" + "لام"). A token that starts with a
 * space begins a new word, so words are rebuilt by joining tokens until the
 * next space, keeping the first and last timestamp of each group.
 */
export function tokensToWords(tokens) {
  if (!Array.isArray(tokens)) return []
  const words = []
  for (const token of tokens) {
    const text = String(token.text ?? '')
    if (!text.trim()) continue
    const start = Number(token.offsets?.from ?? 0) / 1000
    const end = Number(token.offsets?.to ?? 0) / 1000
    const startsWord = /^\s/.test(text) || words.length === 0
    if (startsWord) {
      words.push({ start, end, text: text.trim() })
    } else {
      const word = words[words.length - 1]
      word.text += text
      word.end = end
    }
  }
  return words
}

async function runWhisperCpp(modelPath, wavPath, language) {
  const dir = await mkdtemp(join(tmpdir(), 'whisper-'))
  const prefix = join(dir, 'out')
  try {
    const child = spawn(WHISPER_CLI, [
      '-m', modelPath,
      '-f', wavPath,
      '-l', language ?? 'auto',
      '-t', '8',
      '-ml', '42',
      '-sow',
      '-ojf',
      '-of', prefix,
      '-np',
    ])
    await collect(child).catch((error) => {
      throw new AwaError('STT_FAILED', `Whisper failed: ${error.message}`)
    })
    const json = JSON.parse(await readFile(`${prefix}.json`, 'utf8'))
    const cues = (json.transcription ?? []).map((entry) => ({
      start: parseTimestamp(entry.timestamps?.from),
      end: parseTimestamp(entry.timestamps?.to),
      text: String(entry.text ?? '').trim(),
      words: tokensToWords(entry.tokens),
    }))
    return { language: language ?? 'auto', cues }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Extract 16 kHz mono audio from any media file. */
export async function extractWav(inputPath, wavPath) {
  await runFfmpeg([
    '-y', '-loglevel', 'error',
    '-i', inputPath,
    '-vn',
    '-ac', '1',
    '-ar', '16000',
    '-f', 'wav',
    wavPath,
  ])
  return wavPath
}

/**
 * Split cues that are too long. Speech engines end a cue on silence, so a
 * speaker who never pauses yields 15 second blocks; this cuts them at word
 * boundaries (using word timings when present, otherwise by text length).
 */
export function resegment(cues, { maxSeconds = 6, maxChars = 84 } = {}) {
  if (!maxSeconds && !maxChars) return cues
  const output = []
  for (const cue of cues) {
    const duration = Math.max(0, cue.end - cue.start)
    const tooLong = (maxSeconds > 0 && duration > maxSeconds) || (maxChars > 0 && cue.text.length > maxChars)
    if (!tooLong) {
      output.push(cue)
      continue
    }
    // Use the words with their own timings when we have them.
    const words = cue.words?.length
      ? cue.words
      : (() => {
          const tokens = String(cue.text).trim().split(/\s+/).filter(Boolean)
          const weights = tokens.map((token) => Math.max(2, [...token].length))
          const total = weights.reduce((sum, weight) => sum + weight, 0) || 1
          let cursor = cue.start
          return tokens.map((token, index) => {
            const span = (duration * weights[index]) / total
            const start = cursor
            cursor += span
            return { start, end: cursor, text: token }
          })
        })()
    let chunk = []
    let chunkChars = 0
    const flush = (force = false) => {
      if (!chunk.length) return
      const previous = output.at(-1)
      const short = chunk.length === 1 || chunk[chunk.length - 1].end - chunk[0].start < 1.2
      // A one word leftover would just flash on screen: keep it with the
      // previous cue when that does not make the cue far too long.
      if (!force && short && previous && chunk.at(-1).end - previous.start <= maxSeconds * 1.6) {
        previous.end = chunk[chunk.length - 1].end
        previous.text = `${previous.text} ${chunk.map((word) => word.text).join(' ')}`.trim()
        previous.words.push(...chunk.map((word) => ({ start: word.start, end: word.end, text: word.text })))
      } else {
        output.push({
          start: chunk[0].start,
          end: chunk[chunk.length - 1].end,
          text: chunk.map((word) => word.text).join(' ').trim(),
          words: chunk.map((word) => ({ start: word.start, end: word.end, text: word.text })),
        })
      }
      chunk = []
      chunkChars = 0
    }
    for (const word of words) {
      const wouldBe = chunkChars + word.text.length + (chunk.length ? 1 : 0)
      const chunkDuration = chunk.length ? word.end - chunk[0].start : 0
      if (
        chunk.length &&
        ((maxChars > 0 && wouldBe > maxChars) || (maxSeconds > 0 && chunkDuration > maxSeconds))
      ) {
        flush()
      }
      chunk.push(word)
      chunkChars += word.text.length + (chunk.length > 1 ? 1 : 0)
    }
    flush(true)
  }
  return output
}

/** Format one time in seconds as an SRT timestamp. */
export function srtTime(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000))
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const rest = ms % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rest).padStart(3, '0')}`
}

/** Turn cues into SRT text. */
export function cuesToSrt(cues) {
  return cues
    .map((cue, index) => `${index + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text}\n`)
    .join('\n')
}
