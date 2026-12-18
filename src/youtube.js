import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AwaError } from './errors.js'
import { normalizeCues, parseSrt, serializeSrt } from './srt.js'
import { round } from './util.js'

const DEFAULT_PYTHON = '/root/projects/.dsh/venvs/persian-dubbing/bin/python'

/** Resolve the Python interpreter that has youtube-transcript-api and yt-dlp. */
export function pythonBinary(settings = {}) {
  if (settings.pythonBin) return settings.pythonBin
  if (process.env.AWA_PYTHON_BIN) return process.env.AWA_PYTHON_BIN
  return existsSync(DEFAULT_PYTHON) ? DEFAULT_PYTHON : 'python3'
}

/** Accept a full YouTube URL or a bare 11-character video id. */
export function youtubeVideoId(input) {
  const text = String(input ?? '').trim()
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text
  const patterns = [
    /youtube\.com\/(?:watch\?[^#\s]*v=|shorts\/|embed\/|live\/|v\/)([A-Za-z0-9_-]{11})/,
    /youtu\.be\/([A-Za-z0-9_-]{11})/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match) return match[1]
  }
  throw new AwaError('VALIDATION_ERROR', 'Not a YouTube video URL or id.', {
    field: 'url',
    received: text.slice(0, 200),
  })
}

/** Provider credentials stay out of helper processes. */
const SECRET_ENV = /(?:^|_)(?:API_KEY|KEY|TOKEN|SECRET|PASSWORD)$/i
const helperEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !SECRET_ENV.test(name)),
  )

const run = (command, args, { input, timeoutMs = 120000, signal } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: helperEnvironment(),
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn(value)
    }
    const kill = () => {
      try {
        child.kill('SIGKILL')
      } catch {
        // already gone
      }
    }
    const timer = setTimeout(() => {
      kill()
      finish(
        reject,
        new AwaError('EXTRACTION_TIMEOUT', 'Subtitle extraction timed out.', {
          timeoutMs,
        }),
      )
    }, timeoutMs)
    const onAbort = () => {
      kill()
      finish(reject, new AwaError('JOB_CANCELLED', 'The request was cancelled.'))
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000)
    })
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-20000)
    })
    child.on('error', (error) => {
      if (error.code === 'ENOENT') {
        finish(
          reject,
          new AwaError(
            'PYTHON_NOT_FOUND',
            `Python interpreter "${command}" was not found.`,
            {
              hint: 'Install youtube-transcript-api and yt-dlp, or set pythonBin.',
            },
          ),
        )
      } else {
        finish(
          reject,
          new AwaError('YOUTUBE_EXTRACTION_FAILED', error.message),
        )
      }
    })
    child.on('close', (code) => {
      if (code === 0) {
        finish(resolve, { stdout, stderr })
      } else {
        finish(
          reject,
          new AwaError(
            'YOUTUBE_EXTRACTION_FAILED',
            `Subtitle command exited with code ${code}.`,
            { exitCode: code, stderr: stderr.slice(-1500) },
          ),
        )
      }
    })
    child.stdin.end(input ?? '')
  })

const TRANSCRIPT_SCRIPT = `import json, sys
from youtube_transcript_api import YouTubeTranscriptApi
video_id = sys.argv[1]
preferred = [x for x in sys.argv[2].split(',') if x] or ['en', 'ar']
api = YouTubeTranscriptApi()
listing = api.list(video_id)
available = [{'language': t.language, 'code': t.language_code, 'generated': t.is_generated} for t in listing]
try:
    track = listing.find_transcript(preferred)
except Exception:
    track = next(iter(listing))
segments = [{'start': s.start, 'duration': s.duration, 'text': s.text} for s in track.fetch()]
print(json.dumps({'videoId': video_id, 'language': track.language, 'languageCode': track.language_code, 'isGenerated': track.is_generated, 'available': available, 'segments': segments}, ensure_ascii=False))
`

const segmentsToCues = (segments) =>
  segments
    .map((segment) => ({
      index: 0,
      start: Number(segment.start),
      end: Number(segment.start) + Number(segment.duration),
      text: String(segment.text ?? ''),
    }))
    .filter((cue) => cue.text.trim() && Number.isFinite(cue.start))

const toResult = ({ method, videoId, language, languageCode, generated, cues, available, warning }) => {
  const normalized = normalizeCues(cues)
  if (normalized.length === 0) {
    throw new AwaError(
      'YOUTUBE_EXTRACTION_FAILED',
      'No subtitle text was recovered.',
      { method, videoId },
    )
  }
  return {
    method,
    videoId,
    language: language ?? null,
    languageCode: languageCode ?? null,
    generated: generated ?? null,
    available: available ?? [],
    warning: warning ?? null,
    cueCount: normalized.length,
    durationSeconds: round(Math.max(...normalized.map((cue) => cue.end))),
    srt: serializeSrt(normalized),
  }
}

const preferredLanguages = (settings) => {
  const value = String(settings.subtitleLanguage ?? 'auto').trim()
  if (!value || value === 'auto') return ['en', 'ar', 'fa']
  return value.split(',').map((part) => part.trim()).filter(Boolean)
}

const extractWithTranscriptApi = async ({ videoId, settings, signal }) => {
  const { stdout } = await run(
    pythonBinary(settings),
    ['-c', TRANSCRIPT_SCRIPT, videoId, preferredLanguages(settings).join(',')],
    {
      timeoutMs: (settings.extractionTimeoutSeconds ?? 120) * 1000,
      signal,
    },
  )
  let data
  try {
    data = JSON.parse(stdout.trim().split('\n').at(-1))
  } catch {
    throw new AwaError(
      'YOUTUBE_EXTRACTION_FAILED',
      'The transcript helper returned unexpected output.',
      { stdout: stdout.slice(-1000) },
    )
  }
  return toResult({
    method: 'youtube-transcript-api',
    videoId,
    language: data.language,
    languageCode: data.languageCode,
    generated: data.isGenerated,
    available: data.available,
    cues: segmentsToCues(data.segments),
  })
}

export const parseSubtitleList = (output) => {
  const languages = []
  for (const line of output.split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z-]{1,15})\s{2,}(\S.*?)\s{2,}(vtt|srt|ttml|srv\d?|json3)/.exec(line)
    if (match) {
      languages.push({ code: match[1], name: match[2].trim() })
    }
  }
  return languages
}

export const chooseLanguage = (languages, preferred) => {
  if (languages.length === 0) return null
  const codes = new Set(languages.map((item) => item.code))
  for (const wanted of preferred) {
    if (codes.has(`${wanted}-orig`)) return `${wanted}-orig`
    if (codes.has(wanted)) return wanted
  }
  const original = languages.find((item) => item.code.endsWith('-orig'))
  return original?.code ?? languages[0].code
}

const extractWithYtDlp = async ({ url, settings, signal }) => {
  // A yt-dlp executable can be selected directly (the packaged binary knows
  // current YouTube challenges); otherwise the Python module is used.
  const binary = String(settings.ytdlpBinary ?? '').trim()
  const command = binary || pythonBinary(settings)
  const prefix = binary ? [] : ['-m', 'yt_dlp']
  const extra = Array.isArray(settings.ytdlpExtraArgs)
    ? settings.ytdlpExtraArgs.map(String)
    : []
  const timeout = (settings.extractionTimeoutSeconds ?? 120) * 1000
  const listing = await run(
    command,
    [...prefix, '--list-subs', '--no-warnings', ...extra, url],
    { timeoutMs: timeout, signal },
  )
  const languages = parseSubtitleList(listing.stdout)
  const selected = chooseLanguage(languages, preferredLanguages(settings))
  if (!selected) {
    throw new AwaError(
      'YOUTUBE_EXTRACTION_FAILED',
      'yt-dlp reported no subtitles for this video.',
      { url },
    )
  }
  const directory = await mkdtemp(join(tmpdir(), 'awa-subs-'))
  try {
    const { stderr } = await run(
      command,
      [
        ...prefix,
        '--skip-download',
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs',
        selected,
        '--sub-format',
        'srt',
        '--convert-subs',
        'srt',
        '--no-warnings',
        ...extra,
        '-o',
        join(directory, '%(id)s.%(ext)s'),
        url,
      ],
      { timeoutMs: timeout, signal },
    )
    const files = (await readdir(directory)).filter((name) => name.endsWith('.srt'))
    if (files.length === 0) {
      throw new AwaError(
        'YOUTUBE_EXTRACTION_FAILED',
        'yt-dlp finished but wrote no SRT file.',
        { stderr: stderr.slice(-1000), selected },
      )
    }
    const srt = await readFile(join(directory, files[0]), 'utf8')
    const cues = parseSrt(srt)
    const meta = languages.find((item) => item.code === selected)
    return toResult({
      method: 'yt-dlp',
      videoId: youtubeVideoId(url),
      language: meta?.name ?? null,
      languageCode: selected,
      generated: null,
      available: languages,
      cues,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/**
 * Extract subtitles from a YouTube URL.
 *
 * `method: "auto"` tries youtube-transcript-api first and falls back to
 * yt-dlp; the result records which method served it and any fallback warning.
 */
/** Best-effort video title from YouTube's public oEmbed endpoint. */
export async function fetchVideoTitle(videoId, signal) {
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`
    const timeout = AbortSignal.timeout(8000)
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) return null
    const data = await response.json()
    return typeof data.title === 'string' && data.title.trim()
      ? data.title.trim()
      : null
  } catch {
    return null
  }
}

export async function extractSubtitles({ url, settings = {}, method = 'auto', signal }) {
  const videoId = youtubeVideoId(url)
  let result
  if (method === 'transcript') {
    result = await extractWithTranscriptApi({ videoId, settings, signal })
  } else if (method === 'yt-dlp') {
    result = await extractWithYtDlp({ url, settings, signal })
  } else if (method !== 'auto') {
    throw new AwaError('VALIDATION_ERROR', `Unknown extraction method "${method}".`, {
      field: 'method',
      allowed: ['auto', 'transcript', 'yt-dlp'],
    })
  } else {
    try {
      result = await extractWithTranscriptApi({ videoId, settings, signal })
    } catch (error) {
      if (error?.code === 'JOB_CANCELLED') throw error
      const reason = error instanceof AwaError ? error.message : String(error)
      result = await extractWithYtDlp({ url, settings, signal })
      result = {
        ...result,
        warning: `youtube-transcript-api failed (${reason}); served by yt-dlp.`,
        fallbackFrom: 'youtube-transcript-api',
      }
    }
  }
  return { ...result, title: await fetchVideoTitle(videoId, signal) }
}
