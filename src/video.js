/**
 * Video editing backend for the Awa console.
 *
 * A "video project" is a folder under `<dataDir>/video/<id>` that holds the
 * uploaded media, the subtitles and one CapCut draft. Draft structure and every
 * timeline edit come from capcut-cli (JSON in, JSON out); ffmpeg is only used to
 * mux the browser-encoded H.264 with the audio, and yt-dlp fetches YouTube input.
 *
 * @module video
 */

import { execFile, spawn } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, extname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { connect as netConnect } from 'node:net'
import { promisify } from 'node:util'
import { AwaError } from './errors.js'
import { extractSubtitles } from './youtube.js'
import { HardwareEncoderClient } from './hwEncoder.js'
import { cuesToSrt, extractWav, resegment, STT_ENGINES, sttEngines, transcribeWav } from './asr.js'
import { buildAss, CAPTION_STYLES, LAYOUT_LIMITS } from './ass.js'
import { parseSrt } from './srt.js'

const exec = promisify(execFile)
/** capcut-cli entry point, resolved next to this package rather than the cwd. */
const CAPCUT_BIN = fileURLToPath(
  new URL('../node_modules/capcut-cli/dist/index.js', import.meta.url),
)

/** Upload cap for one media file (bytes). */
export const MEDIA_UPLOAD_LIMIT = 4 * 1024 * 1024 * 1024
/** Draft commands the API lets a caller run. */
const DRAFT_COMMANDS = new Set([
  'add-audio',
  'add-effect',
  'add-filter',
  'add-sfx',
  'add-text',
  'add-video',
  'audio-fade',
  'bg-blur',
  'chroma',
  'crop',
  'duplicate',
  'export-ass',
  'export-srt',
  'export-timeline',
  'image-anim',
  'import-srt',
  'info',
  'keyframe',
  'lint',
  'mask',
  'materials',
  'matting',
  'mix-mode',
  'opacity',
  'prune',
  'remove',
  'restyle',
  'segment',
  'segments',
  'set-text',
  'shift',
  'shift-all',
  'speed',
  'text-anim',
  'text-ranges',
  'text-style',
  'timeline',
  'tracks',
  'transition',
  'trim',
  'volume',
])

/** Enum categories capcut-cli can list, used by the editor dropdowns. */
const ENUM_CATEGORIES = new Set([
  'audio-effects',
  'bubbles',
  'character-effects',
  'filters',
  'fonts',
  'image-combos',
  'image-intros',
  'image-outros',
  'masks',
  'scene-effects',
  'text-intros',
  'text-loop-anims',
  'text-outros',
  'transitions',
])

const nowIso = () => new Date().toISOString()

const safeName = (value, fallback) => {
  const cleaned = String(value ?? '')
    .replace(/[^\w.\-\u0600-\u06FF ]+/g, '')
    .trim()
    .slice(0, 80)
  return cleaned || fallback
}

const extOf = (name, fallback) => {
  const ext = extname(String(name ?? '')).toLowerCase()
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : fallback
}

/** Kinds of media a project stores, with their accepted extensions. */
const MEDIA_KINDS = {
  video: { exts: ['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi'], fallback: '.mp4' },
  audio: { exts: ['.wav', '.mp3', '.m4a', '.aac', '.ogg', '.flac'], fallback: '.wav' },
  subtitles: { exts: ['.srt', '.vtt'], fallback: '.srt' },
}

/** Extra media that can be dropped on the timeline (music, images, extra clips). */
const ASSET_KINDS = {
  audio: { exts: ['.wav', '.mp3', '.m4a', '.aac', '.ogg', '.flac'], fallback: '.wav' },
  video: { exts: ['.mp4', '.mov', '.mkv', '.webm', '.m4v'], fallback: '.mp4' },
  image: { exts: ['.jpg', '.jpeg', '.png', '.webp', '.bmp'], fallback: '.png' },
}

/** Human-readable size. */
export const formatBytes = (bytes) => {
  const value = Number(bytes) || 0
  const units = ['B', 'KB', 'MB', 'GB']
  let index = 0
  let size = value
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size.toFixed(index === 0 ? 0 : 1)} ${units[index]}`
}

/** Persistent project store: one JSON document per project folder. */
export class VideoStore {
  constructor({ dataDir, root = join(dataDir, 'video') }) {
    this.root = resolve(root)
    this.cookiesPath = join(this.root, 'cookies.txt')
    this.projects = new Map()
    this.tasks = new Map()
  }

  async load() {
    await mkdir(this.root, { recursive: true })
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const raw = await readFile(join(this.root, entry.name, 'project.json'), 'utf8')
        const project = JSON.parse(raw)
        if (project?.id) this.projects.set(project.id, project)
      } catch {
        // an unreadable project folder is skipped, never fatal
      }
    }
  }

  list() {
    return [...this.projects.values()].sort((a, b) =>
      String(b.updatedAt).localeCompare(String(a.updatedAt)),
    )
  }

  get(id) {
    return this.projects.get(id) ?? null
  }

  require(id) {
    const project = this.get(id)
    if (!project) {
      throw new AwaError('NOT_FOUND', `Video project "${id}" was not found.`, { id })
    }
    return project
  }

  dir(id) {
    return join(this.root, id)
  }

  async create({ name }) {
    const id = `vid_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const dir = this.dir(id)
    await mkdir(join(dir, 'media'), { recursive: true })
    const project = {
      id,
      name: safeName(name, 'پروژهٔ ویدیو'),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      media: { video: null, audio: null, subtitles: null },
      draft: null,
      renders: [],
      assets: [],
      notes: '',
    }
    this.projects.set(id, project)
    await this.save(project)
    return project
  }

  async save(project) {
    project.updatedAt = nowIso()
    await mkdir(this.dir(project.id), { recursive: true })
    await writeFile(
      join(this.dir(project.id), 'project.json'),
      `${JSON.stringify(project, null, 2)}\n`,
      'utf8',
    )
    return project
  }

  async remove(id) {
    this.require(id)
    await rm(this.dir(id), { recursive: true, force: true })
    this.projects.delete(id)
  }

  /** Absolute path of a stored media slot. */
  mediaPath(project, kind) {
    const media = project.media?.[kind]
    return media?.file ? join(this.dir(project.id), 'media', media.file) : null
  }

  task(id) {
    return this.tasks.get(id) ?? null
  }

  startTask(kind, run) {
    const task = {
      id: `task_${randomUUID().replaceAll('-', '').slice(0, 10)}`,
      kind,
      status: 'running',
      log: [],
      error: null,
      result: null,
      startedAt: nowIso(),
      finishedAt: null,
    }
    this.tasks.set(task.id, task)
    const push = (line) => {
      task.log.push(String(line).slice(0, 2000))
      if (task.log.length > 400) task.log.splice(0, task.log.length - 400)
    }
    Promise.resolve()
      .then(() => run(push))
      .then((result) => {
        task.status = 'done'
        task.result = result ?? null
      })
      .catch((error) => {
        task.status = 'failed'
        task.error = String(error?.message ?? error)
      })
      .finally(() => {
        task.finishedAt = nowIso()
      })
    return task
  }
}

const runCapcut = async (args, { cwd } = {}) => {
  const { stdout } = await exec(process.execPath, [CAPCUT_BIN, ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  })
  const text = stdout.trim()
  if (!text) return { ok: true, stdout: '' }
  try {
    return JSON.parse(text)
  } catch {
    return { ok: true, stdout: text }
  }
}

const runProcess = (command, args, { env } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: env ?? process.env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve(stdout)
      else reject(new AwaError('CLI_ERROR', `${command} exited with code ${code}`, {
        stderr: stderr.trim().slice(-500),
      }))
    })
  })

const runFfmpeg = async (args, { cwd, onProgress } = {}) => {
  if (!onProgress) {
    const { stderr } = await exec('ffmpeg', args, { cwd, maxBuffer: 16 * 1024 * 1024 })
    return stderr
  }
  // Machine readable progress on stdout, the usual noise on stderr.
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [...args.slice(0, -1), '-progress', 'pipe:1', '-nostats', args.at(-1)], { cwd })
    let stderr = ''
    let buffer = ''
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        const match = /^out_time_us=(\d+)$/.exec(line)
        if (match) onProgress(Number(match[1]) / 1e6)
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve(stderr)
      else reject(new AwaError('FFMPEG_FAILED', `FFmpeg exited with code ${code}`, { stderr: stderr.slice(-500) }))
    })
  })
}

const ffprobeJson = async (file) => {
  const { stdout } = await exec(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,sample_rate', '-of', 'json', file],
    { maxBuffer: 8 * 1024 * 1024 },
  )
  return JSON.parse(stdout)
}

/** Stream a local file with Range support (video seeking needs it). */
const serveFile = async (request, response, filePath, contentType) => {
  const info = await stat(filePath).catch(() => null)
  if (!info?.isFile()) {
    throw new AwaError('NOT_FOUND', 'Media file was not found.')
  }
  const range = request.headers.range
  const headers = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  }
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
    if (!match) throw new AwaError('VALIDATION_ERROR', 'Invalid Range header.')
    const start = match[1] ? Number(match[1]) : 0
    const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1
    if (start > end || start >= info.size) {
      response.writeHead(416, { 'content-range': `bytes */${info.size}` })
      response.end()
      return
    }
    response.writeHead(206, {
      ...headers,
      'content-range': `bytes ${start}-${end}/${info.size}`,
      'content-length': end - start + 1,
    })
    createReadStream(filePath, { start, end }).pipe(response)
    return
  }
  response.writeHead(200, { ...headers, 'content-length': info.size })
  createReadStream(filePath).pipe(response)
}

const contentTypeFor = (file) => {
  const ext = extname(file).toLowerCase()
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4'
  if (ext === '.webm') return 'video/webm'
  if (ext === '.mkv') return 'video/x-matroska'
  if (ext === '.mov') return 'video/quicktime'
  if (ext === '.wav') return 'audio/wav'
  if (ext === '.mp3') return 'audio/mpeg'
  if (ext === '.m4a' || ext === '.aac') return 'audio/aac'
  if (ext === '.ogg') return 'audio/ogg'
  if (ext === '.flac') return 'audio/flac'
  if (ext === '.srt') return 'text/plain; charset=utf-8'
  if (ext === '.vtt') return 'text/vtt; charset=utf-8'
  return 'application/octet-stream'
}

const YOUTUBE_URL = /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//

const PROXY_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]

const canConnect = (host, port, timeout = 600) =>
  new Promise((resolve) => {
    const socket = netConnect({ host, port })
    const finish = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })

/**
 * Environment for yt-dlp: a loopback proxy inherited from the host is dropped
 * when nothing listens on it, otherwise every request fails with a proxy error.
 * A real (remote) proxy is always kept.
 */
const ytdlpEnv = async () => {
  const env = { ...process.env }
  if (env.AWA_YTDLP_PROXY) {
    env.HTTP_PROXY = env.HTTPS_PROXY = env.AWA_YTDLP_PROXY
    return env
  }
  const proxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy
  const match = proxy && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d+)\/?$/i.exec(proxy)
  if (match && !(await canConnect(match[1].replace(/[[\]]/g, ''), Number(match[2])))) {
    for (const key of PROXY_KEYS) delete env[key]
  }
  return env
}

let ytdlpFlagsPromise = null

/**
 * Extra yt-dlp flags for this installation. YouTube's player challenges need a
 * JavaScript runtime (Node is present) and the EJS solver script, but older
 * yt-dlp releases reject unknown options, so support is probed once.
 */
const ytdlpCompatFlags = () => {
  ytdlpFlagsPromise ??= exec('yt-dlp', ['--help'], { maxBuffer: 32 * 1024 * 1024 })
    .then(({ stdout }) => {
      const flags = []
      if (stdout.includes('--js-runtimes')) flags.push('--js-runtimes', 'node')
      if (stdout.includes('--remote-components')) flags.push('--remote-components', 'ejs:github')
      return flags
    })
    .catch(() => [])
  return ytdlpFlagsPromise
}

const COOKIE_HINT =
  'YouTube asked for a sign-in check. Paste a cookies.txt export in the «کوکی‌های یوتیوب» box and retry.'

/** yt-dlp cookie arguments for a stored Netscape cookie file, if any. */
const cookieArgs = async (videoStore) => {
  try {
    await stat(videoStore.cookiesPath)
    return ['--cookies', videoStore.cookiesPath]
  } catch {
    return []
  }
}

const isBotCheck = (text) => /sign in to confirm|not a bot|confirm you.{0,3}re not a bot/i.test(text)

/** yt-dlp settings that make YouTube work here: current binary, JS runtime and cookies. */
export const storedYoutubeArgs = async (videoStore) => ({
  ytdlpBinary: 'yt-dlp',
  ytdlpExtraArgs: [...(await ytdlpCompatFlags()), ...(await cookieArgs(videoStore))],
})

const requireYoutubeUrl = (value) => {
  const url = String(value ?? '').trim()
  if (!YOUTUBE_URL.test(url)) {
    throw new AwaError('VALIDATION_ERROR', 'A YouTube URL is required.', { field: 'url' })
  }
  return url
}

/** List the downloadable video qualities YouTube offers for one URL. */
const listYoutubeFormats = async (url, videoStore) => {
  let stdout
  try {
    ;({ stdout } = await exec(
      'yt-dlp',
      [
        '-J',
        '--no-playlist',
        '--no-warnings',
        ...(await ytdlpCompatFlags()),
        ...(await cookieArgs(videoStore)),
        url,
      ],
      {
        maxBuffer: 64 * 1024 * 1024,
        timeout: 90000,
        env: await ytdlpEnv(),
      },
    ))
  } catch (error) {
    const detail = String(error?.stderr ?? error?.message ?? error).trim().split(/\r?\n/).pop()
    if (isBotCheck(String(detail))) {
      throw new AwaError('YOUTUBE_AUTH_REQUIRED', COOKIE_HINT, { url, ytdlp: detail })
    }
    throw new AwaError('UPSTREAM_ERROR', `YouTube metadata failed: ${detail}`, { url })
  }
  const info = JSON.parse(stdout)
  const formats = (info.formats ?? [])
    .filter((format) => format.vcodec && format.vcodec !== 'none' && format.height)
    .map((format) => ({
      id: format.format_id,
      ext: format.ext,
      width: format.width ?? null,
      height: format.height,
      fps: format.fps ?? null,
      vcodec: format.vcodec,
      hasAudio: Boolean(format.acodec && format.acodec !== 'none'),
      filesize: format.filesize ?? format.filesize_approx ?? null,
      tbr: format.tbr ?? null,
      note: format.format_note ?? null,
    }))
    .sort((a, b) => b.height - a.height || (b.tbr ?? 0) - (a.tbr ?? 0))
  const seen = new Set()
  const unique = formats.filter((format) => {
    const key = `${format.height}-${format.ext}-${format.hasAudio}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return {
    title: info.title ?? null,
    duration: info.duration ?? null,
    thumbnail: info.thumbnail ?? null,
    uploader: info.uploader ?? null,
    formats: unique,
  }
}

/** Build the /api/video/* routes. */
export function videoRoutes({ videoStore }) {
  const projectSummary = (project) => ({
    ...project,
    media: {
      video: project.media?.video ? { ...project.media.video, url: `/api/video/projects/${project.id}/media/video` } : null,
      audio: project.media?.audio ? { ...project.media.audio, url: `/api/video/projects/${project.id}/media/audio` } : null,
      subtitles: project.media?.subtitles ? { ...project.media.subtitles, url: `/api/video/projects/${project.id}/media/subtitles` } : null,
    },
    draftUrl: project.draft ? `/api/video/projects/${project.id}/draft` : null,
  })

  /* ---------- Android hardware encoder ---------- */

  // The APK announces itself when it starts (token + port); the record is
  // persisted so a server restart does not lose it.
  const hardwareEncoderPath = join(videoStore.root, 'hw-encoder.json')
  let hardwareEncoder = null
  const readHardwareEncoder = async () => {
    if (hardwareEncoder) return hardwareEncoder
    try {
      hardwareEncoder = JSON.parse(await readFile(hardwareEncoderPath, 'utf8'))
    } catch {
      hardwareEncoder = null
    }
    return hardwareEncoder
  }

  /* ---------- draft history (undo / redo) ---------- */

  const historyDir = (project) => join(videoStore.dir(project.id), 'history')

  const readHistory = async (project) => {
    try {
      return JSON.parse(await readFile(join(historyDir(project), 'index.json'), 'utf8'))
    } catch {
      return { position: 0, entries: [] }
    }
  }

  const writeHistory = (project, index) =>
    writeFile(join(historyDir(project), 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8')

  /** Baseline entry so the first action already has something to undo to. */
  const historyEnsure = async (project) => {
    const base = historyDir(project)
    await mkdir(base, { recursive: true })
    let index = await readHistory(project)
    if (!index.entries.length) {
      const dir = `snap-${Date.now()}-base`
      await cp(project.draft.path, join(base, dir), { recursive: true })
      index = { position: 0, entries: [{ dir, label: 'baseline', at: nowIso() }] }
      await writeHistory(project, index)
    }
    return index
  }

  /** Make sure the pre-action state exists in history before a mutation. */
  const historyBegin = async (project) => {
    if (!project.draft?.path) return
    await historyEnsure(project)
  }

  /** Store the draft state produced by a mutation so it can be undone. */
  const snapshotDraft = async (project, label) => {
    if (!project.draft?.path) return null
    const index = await historyEnsure(project)
    const base = historyDir(project)
    index.entries = index.entries.slice(0, index.position + 1)
    while (index.entries.length >= 40) {
      const old = index.entries.shift()
      await rm(join(base, old.dir), { recursive: true, force: true })
    }
    const dir = `snap-${Date.now()}`
    await cp(project.draft.path, join(base, dir), { recursive: true })
    index.entries.push({ dir, label, at: nowIso() })
    index.position = index.entries.length - 1
    await writeHistory(project, index)
    return { position: index.position, total: index.entries.length }
  }

  const travelHistory = async (project, direction) => {
    if (!project.draft?.path) {
      throw new AwaError('NOT_FOUND', 'No draft has been built yet.')
    }
    const base = historyDir(project)
    const index = await readHistory(project)
    const target = index.position + (direction === 'undo' ? -1 : 1)
    if (target < 0 || target >= index.entries.length) {
      throw new AwaError('VALIDATION_ERROR', direction === 'undo' ? 'Nothing to undo.' : 'Nothing to redo.')
    }
    const entry = index.entries[target]
    await rm(project.draft.path, { recursive: true, force: true })
    await cp(join(base, entry.dir), project.draft.path, { recursive: true })
    index.position = target
    await writeHistory(project, index)
    return { position: index.position, total: index.entries.length, label: entry.label }
  }

  /* ---------- zip (stored entries, no dependency) ---------- */

  const crcTable = (() => {
    const table = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c >>> 0
    }
    return table
  })()

  const crc32 = (buffer) => {
    let crc = 0xffffffff
    for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }

  const makeZip = (files) => {
    const locals = []
    const centrals = []
    let offset = 0
    for (const file of files) {
      const name = Buffer.from(file.name, 'utf8')
      const data = file.data
      const crc = crc32(data)
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(20, 4)
      local.writeUInt16LE(0x0800, 6)
      local.writeUInt16LE(0, 8)
      local.writeUInt32LE(0, 10)
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(data.length, 18)
      local.writeUInt32LE(data.length, 22)
      local.writeUInt16LE(name.length, 26)
      local.writeUInt16LE(0, 28)
      locals.push(local, name, data)
      const central = Buffer.alloc(46)
      central.writeUInt32LE(0x02014b50, 0)
      central.writeUInt16LE(20, 4)
      central.writeUInt16LE(20, 6)
      central.writeUInt16LE(0x0800, 8)
      central.writeUInt32LE(crc, 16)
      central.writeUInt32LE(data.length, 20)
      central.writeUInt32LE(data.length, 24)
      central.writeUInt16LE(name.length, 28)
      central.writeUInt32LE(offset, 42)
      centrals.push(central, name)
      offset += local.length + name.length + data.length
    }
    const centralBuffer = Buffer.concat(centrals)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(files.length, 8)
    end.writeUInt16LE(files.length, 10)
    end.writeUInt32LE(centralBuffer.length, 12)
    end.writeUInt32LE(offset, 16)
    return Buffer.concat([...locals, centralBuffer, end])
  }

  const zipDirectory = async (root, prefix = '') => {
    const entries = []
    const walk = async (dir, base) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const absolute = join(dir, entry.name)
        const relative = base ? `${base}/${entry.name}` : entry.name
        if (entry.isDirectory()) await walk(absolute, relative)
        else if (entry.isFile()) entries.push({ name: prefix + relative, data: await readFile(absolute) })
      }
    }
    await walk(root, '')
    return entries
  }

  const saveUpload = async (request, target) => {
    await mkdir(join(target, '..'), { recursive: true })
    let size = 0
    const counter = async function* (source) {
      for await (const chunk of source) {
        size += chunk.length
        if (size > MEDIA_UPLOAD_LIMIT) {
          throw new AwaError('VALIDATION_ERROR', 'Upload is too large.', {
            limitBytes: MEDIA_UPLOAD_LIMIT,
          })
        }
        yield chunk
      }
    }
    await pipeline(counter(request), createWriteStream(target))
    return size
  }

  const importYoutube = async (project, url, formatId, push) => {
    const env = await ytdlpEnv()
    const cookieArgsSync = await cookieArgs(videoStore)
    const compatFlags = await ytdlpCompatFlags()
    return new Promise((resolve, reject) => {
      const mediaDir = join(videoStore.dir(project.id), 'media')
      const selector = formatId ? `${formatId}+bestaudio/${formatId}` : 'bv*+ba/b'
      const args = [
        '--no-playlist',
        ...compatFlags,
        ...(cookieArgsSync ?? []),
        '-f', selector,
        '--merge-output-format', 'mp4',
        '-o', join(mediaDir, 'youtube.%(ext)s'),
        url,
      ]
      push(`yt-dlp ${args.join(' ')}`)
      const child = spawn('yt-dlp', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: env ?? process.env,
      })
      const onData = (chunk) => {
        for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) push(line)
      }
      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`yt-dlp exited with code ${code}`))))
    }).then(async () => {
      // Subtitles are optional: a rate-limited or missing track must not fail
      // the video import, so this runs on its own and only logs the outcome.
      const mediaDir = join(videoStore.dir(project.id), 'media')
      const args = [
        '--skip-download',
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs', 'fa,en,fa-orig,en-orig',
        '--convert-subs', 'srt',
        '-o', join(mediaDir, 'youtube.%(ext)s'),
        ...(await ytdlpCompatFlags()),
        ...(await cookieArgs(videoStore)),
        url,
      ]
      try {
        await exec('yt-dlp', args, { env, timeout: 120000, maxBuffer: 16 * 1024 * 1024 })
        push('subtitles downloaded')
      } catch (error) {
        const detail = String(error?.stderr ?? error?.message ?? error).trim().split(/\r?\n/).pop()
        push(`subtitles skipped: ${detail}`)
      }
    })
  }

  /* ---------- named actions (shared by the UI and agents) ---------- */

  const requireDraft = (project) => {
    if (!project.draft?.path) throw new AwaError('NOT_FOUND', 'No draft has been built yet.')
    return project.draft.path
  }

  const exportsDir = async (project) => {
    const dir = join(videoStore.dir(project.id), 'exports')
    await mkdir(dir, { recursive: true })
    return dir
  }

  const latestRender = (project) => {
    const render = project.renders?.[0]
    if (!render) throw new AwaError('NOT_FOUND', 'No rendered MP4 exists yet.')
    return join(videoStore.dir(project.id), render.file)
  }

  const actions = {
    'add-asset': {
      description: 'Place an uploaded asset (music, image or extra clip) on the timeline.',
      params: { assetId: 'string', start: 'seconds', duration: 'seconds (images)' },
      mutates: true,
      run: async (project, body) => {
        const asset = (project.assets ?? []).find((item) => item.id === body.assetId)
        if (!asset) throw new AwaError('NOT_FOUND', `Asset "${body.assetId}" was not found.`)
        const file = join(videoStore.dir(project.id), 'media', 'assets', asset.file)
        const start = String(body.start ?? 0)
        if (asset.kind === 'audio') {
          return runCapcut(['add-audio', requireDraft(project), file, start], { cwd: videoStore.dir(project.id) })
        }
        const duration = String(body.duration ?? asset.duration ?? 5)
        return runCapcut(['add-video', requireDraft(project), file, start, duration], { cwd: videoStore.dir(project.id) })
      },
    },
    'add-text': {
      description: 'Add one text segment to the draft.',
      params: { start: 'seconds', duration: 'seconds', text: 'string' },
      mutates: true,
      run: async (project, body) =>
        runCapcut(
          ['add-text', requireDraft(project), String(body.start ?? 0), String(body.duration ?? 3), String(body.text ?? 'متن')],
          { cwd: videoStore.dir(project.id) },
        ),
    },
    'add-effect': {
      description: 'Add a scene effect on its own track.',
      params: { slug: 'string', start: 'seconds', duration: 'seconds' },
      mutates: true,
      run: async (project, body) =>
        runCapcut(
          ['add-effect', requireDraft(project), String(body.slug), String(body.start ?? 0), String(body.duration ?? 3)],
          { cwd: videoStore.dir(project.id) },
        ),
    },
    'add-filter': {
      description: 'Add a colour filter on its own track.',
      params: { slug: 'string', start: 'seconds', duration: 'seconds' },
      mutates: true,
      run: async (project, body) =>
        runCapcut(
          ['add-filter', requireDraft(project), String(body.slug), String(body.start ?? 0), String(body.duration ?? 3)],
          { cwd: videoStore.dir(project.id) },
        ),
    },
    'add-sticker': {
      description: 'Add a sticker by resource id.',
      params: { resourceId: 'string', start: 'seconds', duration: 'seconds' },
      mutates: true,
      run: async (project, body) =>
        runCapcut(
          ['add-sticker', requireDraft(project), String(body.resourceId), String(body.start ?? 0), String(body.duration ?? 3)],
          { cwd: videoStore.dir(project.id) },
        ),
    },
    'add-sfx': {
      description: 'Add a sound effect on its own track.',
      params: { slug: 'string', start: 'seconds', duration: 'seconds' },
      mutates: true,
      run: async (project, body) =>
        runCapcut(
          ['add-sfx', requireDraft(project), String(body.slug), String(body.start ?? 0), String(body.duration ?? 2)],
          { cwd: videoStore.dir(project.id) },
        ),
    },
    'audio-fade': {
      description: 'Fade an audio segment in and/or out.',
      params: { segmentId: 'string', fadeIn: 'seconds', fadeOut: 'seconds' },
      mutates: true,
      run: async (project, body) => {
        const args = ['audio-fade', requireDraft(project), String(body.segmentId)]
        if (Number(body.fadeIn) > 0) args.push('--in', String(body.fadeIn))
        if (Number(body.fadeOut) > 0) args.push('--fade-out', String(body.fadeOut))
        return runCapcut(args, { cwd: videoStore.dir(project.id) })
      },
    },
    keyframe: {
      description: 'Add a keyframe (position/scale/rotation/alpha/volume).',
      params: { segmentId: 'string', property: 'string', time: 'seconds', value: 'number' },
      mutates: true,
      run: async (project, body) =>
        runCapcut(
          ['keyframe', requireDraft(project), String(body.segmentId), String(body.property), String(body.time ?? 0), String(body.value ?? 0)],
          { cwd: videoStore.dir(project.id) },
        ),
    },
    restyle: {
      description: 'Copy one text segment style onto every caption.',
      params: { fromSegmentId: 'string' },
      mutates: true,
      run: async (project, body) => {
        const dir = videoStore.dir(project.id)
        const draft = requireDraft(project)
        const preset = join(dir, 'exports', `preset-${Date.now()}.json`)
        await mkdir(join(dir, 'exports'), { recursive: true })
        await runCapcut(['make-preset', draft, String(body.fromSegmentId), '--out', preset], { cwd: dir })
        return runCapcut(['restyle', draft, '--preset', preset], { cwd: dir })
      },
    },
    loudness: {
      description: 'Measure and apply loudness normalisation to the draft audio.',
      params: { target: 'LUFS (default -14)' },
      mutates: true,
      run: async (project, body) =>
        runCapcut(
          ['loudness', requireDraft(project), '--target', String(body.target ?? -14), '--apply'],
          { cwd: videoStore.dir(project.id) },
        ),
    },
    'export-ass': {
      description: 'Write styled ASS subtitles and return the download path.',
      params: {},
      mutates: false,
      run: async (project) => {
        const dir = await exportsDir(project)
        const out = join(dir, 'captions.ass')
        await runCapcut(['export-ass', requireDraft(project), '--out', out], { cwd: videoStore.dir(project.id) })
        return { file: 'exports/captions.ass', url: `/api/video/projects/${project.id}/files/exports/captions.ass` }
      },
    },
    'export-timeline': {
      description: 'Write an OpenTimelineIO JSON handoff file.',
      params: {},
      mutates: false,
      run: async (project) => {
        const dir = await exportsDir(project)
        const out = join(dir, 'timeline.otio')
        await runCapcut(['export-timeline', requireDraft(project), '--out', out], { cwd: videoStore.dir(project.id) })
        return { file: 'exports/timeline.otio', url: `/api/video/projects/${project.id}/files/exports/timeline.otio` }
      },
    },
    'zip-draft': {
      description: 'Zip the whole draft folder for transfer.',
      params: {},
      mutates: false,
      run: async (project) => {
        const dir = await exportsDir(project)
        const files = await zipDirectory(project.draft.path)
        const zip = makeZip(files)
        const name = 'draft.zip'
        await writeFile(join(dir, name), zip)
        return {
          file: `exports/${name}`,
          bytes: zip.length,
          entries: files.length,
          url: `/api/video/projects/${project.id}/files/exports/${name}`,
        }
      },
    },
    'soft-subtitles': {
      description: 'Mux the subtitle file into the newest render as a soft track.',
      params: {},
      mutates: false,
      run: async (project) => {
        const dir = videoStore.dir(project.id)
        const subtitles = videoStore.mediaPath(project, 'subtitles')
        if (!subtitles) throw new AwaError('NOT_FOUND', 'No subtitle file has been stored.')
        const input = latestRender(project)
        const outName = `soft-${Date.now()}.mp4`
        const out = join(dir, outName)
        await runFfmpeg(
          ['-y', '-loglevel', 'error', '-i', input, '-i', subtitles, '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'mov_text', '-metadata:s:s:0', 'language=fas', out],
          { cwd: dir },
        )
        project.renders.unshift({ file: outName, bytes: (await stat(out)).size, createdAt: nowIso(), kind: 'soft-subtitles' })
        return { file: outName, url: `/api/video/projects/${project.id}/renders/${outName}` }
      },
    },
    preview: {
      description: 'Render a low-resolution ffmpeg proxy of the draft.',
      params: {},
      mutates: false,
      run: async (project) => {
        const dir = await exportsDir(project)
        const out = join(dir, 'preview.mp4')
        await runCapcut(['render', requireDraft(project), '--out', out], { cwd: videoStore.dir(project.id) })
        return { file: 'exports/preview.mp4', url: `/api/video/projects/${project.id}/files/exports/preview.mp4` }
      },
    },
    'extract-subtitles': {
      description: 'Fetch subtitles from a YouTube URL into the project.',
      params: { url: 'string', language: 'string (optional)' },
      mutates: false,
      needsDraft: false,
      run: async (project, body) => {
        const result = await extractSubtitles({
          url: String(body.url ?? ''),
          method: body.method ?? 'auto',
          settings: {
            // the same yt-dlp options the download path uses
            ...(await storedYoutubeArgs(videoStore)),
            ...(body.language ? { subtitleLanguage: body.language } : {}),
          },
        })
        const file = 'subtitles.srt'
        await writeFile(join(videoStore.dir(project.id), 'media', file), result.srt, 'utf8')
        project.media.subtitles = {
          file,
          originalName: `${result.title ?? 'youtube'}.srt`,
          bytes: Buffer.byteLength(result.srt),
          uploadedAt: nowIso(),
        }
        return { cueCount: result.cueCount, title: result.title ?? null, method: result.method }
      },
    },
    undo: {
      description: 'Undo the last draft change.',
      params: {},
      mutates: false,
      run: async (project) => travelHistory(project, 'undo'),
    },
    redo: {
      description: 'Redo the last undone draft change.',
      params: {},
      mutates: false,
      run: async (project) => travelHistory(project, 'redo'),
    },
    history: {
      description: 'List draft history entries.',
      params: {},
      mutates: false,
      run: async (project) => readHistory(project),
    },
  }

  return [
    {
      method: 'GET',
      path: /^\/api\/subtitles\/stt-engines$/,
      handler: () => ({ ok: true, engines: sttEngines(), styles: CAPTION_STYLES }),
    },
    {
      method: 'POST',
      // Speech to text for a project's media or a video URL, with an optional
      // caption style that is written as ASS next to the SRT.
      path: /^\/api\/subtitles\/transcribe$/,
      handler: async ({ body }) => {
        const engineId = String(body.engine ?? 'vosk-fa')
        const project = body.projectId ? videoStore.require(String(body.projectId)) : null
        let mediaPath = project
          ? videoStore.mediaPath(project, 'video') ?? videoStore.mediaPath(project, 'audio')
          : null
        const workDir = await mkdtemp(join(tmpdir(), 'asr-'))
        try {
          if (!mediaPath && body.url) {
            const downloaded = join(workDir, 'source.%(ext)s')
            const youtube = await storedYoutubeArgs(videoStore)
            await runProcess(
              youtube.ytdlpBinary,
              [
                ...youtube.ytdlpExtraArgs,
                '-f', 'bestaudio/best',
                '--no-playlist',
                '-o', downloaded,
                String(body.url),
              ],
              // Same guard as the import route: a dead loopback proxy in the
              // host environment must not break the download.
              { env: await ytdlpEnv() },
            )
            const files = await readdir(workDir)
            const media = files.find((name) => name.startsWith('source.'))
            if (media) mediaPath = join(workDir, media)
          }
          if (!mediaPath) {
            throw new AwaError('VALIDATION_ERROR', 'A project with media or a URL is required.', {
              field: 'projectId',
            })
          }
          const wavPath = join(workDir, 'audio.wav')
          await extractWav(mediaPath, wavPath)
          const started = Date.now()
          const result = await transcribeWav({ wavPath, engineId, language: body.language })
          const rawCues = Array.isArray(result) ? result : result.cues
          // Long cues are split so a subtitle never covers a whole paragraph.
          const cues = resegment(rawCues, {
            maxSeconds: body.maxSeconds === undefined ? 6 : Number(body.maxSeconds),
            maxChars: body.maxChars === undefined ? 84 : Number(body.maxChars),
          })
          if (!cues.length) {
            throw new AwaError('STT_FAILED', 'The engine returned no speech.')
          }
          const srt = cuesToSrt(cues)
          const style = String(body.style ?? 'classic')
          const ass = buildAss(cues, {
            style,
            width: Number(body.width) || 1080,
            height: Number(body.height) || 1920,
            fontScale: Number(body.fontScale) || undefined,
            fontSize: Number(body.fontSize) || 0,
            bidi: 'logical',
            padding: body.padding === undefined ? undefined : Number(body.padding),
            background: typeof body.background === 'string' ? body.background : undefined,
            backgroundOpacity:
              body.backgroundOpacity === undefined ? undefined : Number(body.backgroundOpacity),
            lineHeight: body.lineHeight === undefined ? undefined : Number(body.lineHeight),
          })
          let saved = null
          if (project && body.save !== false) {
            const mediaDir = join(videoStore.dir(project.id), 'media')
            await writeFile(join(mediaDir, 'subtitles.srt'), srt, 'utf8')
            await writeFile(join(mediaDir, 'subtitles.ass'), ass, 'utf8')
            project.media.subtitles = {
              file: 'subtitles.srt',
              originalName: 'auto-captions.srt',
              bytes: Buffer.byteLength(srt),
              uploadedAt: nowIso(),
              engine: engineId,
              style,
            }
            project.media.captionStyle = style
            await videoStore.save(project)
            saved = 'subtitles.srt'
          }
          return {
            ok: true,
            engine: engineId,
            language: Array.isArray(result)
              ? (STT_ENGINES[engineId]?.language ?? null)
              : (result.language ?? null),
            cues: cues.length,
            seconds: Math.round((Date.now() - started) / 100) / 10,
            srt,
            ass,
            style,
            saved,
          }
        } finally {
          await rm(workDir, { recursive: true, force: true })
        }
      },
    },
    {
      method: 'POST',
      // Re-cut existing subtitles: the same splitting the STT route does,
      // available for any SRT.
      path: /^\/api\/subtitles\/resegment$/,
      handler: async ({ body }) => {
        const project = body.projectId ? videoStore.require(String(body.projectId)) : null
        let srt = typeof body.srt === 'string' ? body.srt : ''
        if (!srt.trim() && project && videoStore.mediaPath(project, 'subtitles')) {
          srt = await readFile(videoStore.mediaPath(project, 'subtitles'), 'utf8')
        }
        if (!srt.trim()) {
          throw new AwaError('VALIDATION_ERROR', 'The "srt" field or a project subtitle is required.', {
            field: 'srt',
          })
        }
        const cues = resegment(parseSrt(srt), {
          maxSeconds: body.maxSeconds === undefined ? 6 : Number(body.maxSeconds),
          maxChars: body.maxChars === undefined ? 84 : Number(body.maxChars),
        })
        const output = cuesToSrt(cues)
        if (project) {
          await writeFile(join(videoStore.dir(project.id), 'media', 'subtitles.srt'), output, 'utf8')
        }
        return { ok: true, cues: cues.length, srt: output }
      },
    },
    {
      method: 'GET',
      // The captions in logical order, for players that apply bidi themselves.
      path: /^\/api\/video\/projects\/([^/]+)\/subtitles-logical$/,
      handler: async ({ params }) => {
        const project = videoStore.require(params[0])
        const file = join(videoStore.dir(project.id), 'media', 'subtitles.logical.ass')
        if (!existsSync(file)) {
          throw new AwaError('NOT_FOUND', 'No logical ASS yet: apply a caption style first.')
        }
        return { ok: true, ass: await readFile(file, 'utf8') }
      },
    },
    {
      method: 'POST',
      // Re-style existing subtitles: SRT in, ASS out, optionally saved.
      path: /^\/api\/subtitles\/ass$/,
      handler: async ({ body }) => {
        const project = body.projectId ? videoStore.require(String(body.projectId)) : null
        let srt = typeof body.srt === 'string' ? body.srt : ''
        if (!srt && project && videoStore.mediaPath(project, 'subtitles')) {
          srt = await readFile(videoStore.mediaPath(project, 'subtitles'), 'utf8')
        }
        let cues = srt.trim() ? parseSrt(srt) : null
        if (!cues?.length && project?.draft?.path) {
          // No SRT yet: the text segments on the timeline are the subtitles.
          const result = await runCapcut(['segments', project.draft.path], {
            cwd: videoStore.dir(project.id),
          })
          const rows = (result.segments ?? result ?? []).filter(
            (row) => row.type === 'text' && String(row.label ?? '').trim(),
          )
          cues = rows.map((row) => ({
            start: Number(row.start_us ?? 0) / 1e6,
            end: (Number(row.start_us ?? 0) + Number(row.duration_us ?? 0)) / 1e6,
            text: String(row.label),
          }))
        }
        if (cues?.length) {
          // The caller's own limits win (0 disables one of them); only a
          // caller that asked for neither gets the style's cutting limits.
          const limits =
            body.maxSeconds === undefined && body.maxChars === undefined
              ? LAYOUT_LIMITS[body.style] ?? LAYOUT_LIMITS.highlight
              : {
                  maxSeconds: body.maxSeconds === undefined ? 0 : Number(body.maxSeconds) || 0,
                  maxChars: body.maxChars === undefined ? 0 : Number(body.maxChars) || 0,
                }
          if (limits && (limits.maxSeconds || limits.maxChars)) cues = resegment(cues, limits)
        }
        if (!cues?.length) {
          throw new AwaError(
            'VALIDATION_ERROR',
            'Nothing to style: pass "srt", save project subtitles or put text on the timeline.',
            { field: 'srt' },
          )
        }
        const style = String(body.style ?? project?.media?.captionStyle ?? 'classic')
        const ass = buildAss(cues, {
          style,
          width: Number(body.width) || 1080,
          height: Number(body.height) || 1920,
          fontScale: Number(body.fontScale) || undefined,
          fontSize: Number(body.fontSize) || 0,
          bidi: body.bidi === 'visual' ? 'visual' : 'logical',
          padding: body.padding === undefined ? undefined : Number(body.padding),
          lineHeight: body.lineHeight === undefined ? undefined : Number(body.lineHeight),
          background: typeof body.background === 'string' ? body.background : undefined,
          backgroundOpacity:
            body.backgroundOpacity === undefined ? undefined : Number(body.backgroundOpacity),
        })
        if (project) {
          const media = join(videoStore.dir(project.id), 'media')
          await writeFile(join(media, 'subtitles.ass'), ass, 'utf8')
          // The same captions in logical order: what a player with bidi wants.
          const other = buildAss(cues, {
            style,
            width: Number(body.width) || 1080,
            height: Number(body.height) || 1920,
            fontScale: Number(body.fontScale) || undefined,
            fontSize: Number(body.fontSize) || 0,
            padding: body.padding === undefined ? undefined : Number(body.padding),
            lineHeight: body.lineHeight === undefined ? undefined : Number(body.lineHeight),
            background: typeof body.background === 'string' ? body.background : undefined,
            backgroundOpacity:
              body.backgroundOpacity === undefined ? undefined : Number(body.backgroundOpacity),
            bidi: 'logical',
          })
          await writeFile(join(media, 'subtitles.logical.ass'), other, 'utf8')
          project.media.captionStyle = style
          await videoStore.save(project)
        }
        return { ok: true, style, cues: cues.length, ass, words: 'line timing only' }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/hw-encoder\/announce$/,
      handler: async ({ body }) => {
        const token = String(body.token ?? '').trim()
        if (!/^[0-9a-f]{6,64}$/i.test(token)) {
          throw new AwaError('VALIDATION_ERROR', 'A token is required.', { field: 'token' })
        }
        const port = Number(body.port) || 8930
        hardwareEncoder = { token, port, announcedAt: nowIso() }
        await mkdir(videoStore.root, { recursive: true })
        await writeFile(hardwareEncoderPath, `${JSON.stringify(hardwareEncoder, null, 2)}\n`, 'utf8')
        return { ok: true, encoder: { port, announcedAt: hardwareEncoder.announcedAt } }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/hw-encoder$/,
      handler: async () => {
        const encoder = await readHardwareEncoder()
        return {
          ok: true,
          available: Boolean(encoder),
          encoder: encoder
            ? { port: encoder.port, announcedAt: encoder.announcedAt }
            : null,
        }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/projects$/,
      handler: () => ({
        ok: true,
        projects: videoStore.list().map((project) => ({
          id: project.id,
          name: project.name,
          updatedAt: project.updatedAt,
          media: {
            video: project.media?.video?.file ?? null,
            audio: project.media?.audio?.file ?? null,
            subtitles: project.media?.subtitles?.file ?? null,
          },
          draft: Boolean(project.draft),
        })),
      }),
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects$/,
      handler: async ({ body }) => ({
        ok: true,
        project: projectSummary(await videoStore.create({ name: body.name })),
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/video\/projects\/([^/]+)$/,
      handler: ({ params }) => ({
        ok: true,
        project: projectSummary(videoStore.require(params[0])),
      }),
    },
    {
      method: 'DELETE',
      path: /^\/api\/video\/projects\/([^/]+)$/,
      handler: async ({ params }) => {
        await videoStore.remove(params[0])
        return { ok: true, removed: params[0] }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects\/([^/]+)\/assets\/(audio|video|image)$/,
      streamBody: true,
      handler: async ({ params, query, request }) => {
        const project = videoStore.require(params[0])
        const kind = params[1]
        const spec = ASSET_KINDS[kind]
        const original = safeName(query.get('filename'), kind)
        const ext = extOf(original, spec.fallback)
        if (!spec.exts.includes(ext)) {
          throw new AwaError('VALIDATION_ERROR', `Unsupported ${kind} extension "${ext}".`, {
            allowed: spec.exts,
          })
        }
        const id = `asset_${randomUUID().replaceAll('-', '').slice(0, 10)}`
        const file = `${id}${ext}`
        const assetsDir = join(videoStore.dir(project.id), 'media', 'assets')
        const incoming = join(assetsDir, `.incoming-${file}`)
        const target = join(assetsDir, file)
        const bytes = await saveUpload(request, incoming)
        const probe = await ffprobeJson(incoming).catch(() => null)
        const stream = (probe?.streams ?? []).find((item) => item.codec_type === (kind === 'audio' ? 'audio' : 'video'))
        if (!stream) {
          await rm(incoming, { force: true })
          throw new AwaError('VALIDATION_ERROR', `The ${kind} file is not readable.`, { field: 'file', bytes })
        }
        await rename(incoming, target)
        const asset = {
          id,
          kind,
          file,
          originalName: original,
          bytes,
          uploadedAt: nowIso(),
          duration: Number(probe?.format?.duration ?? 0) || null,
          width: stream.width ?? null,
          height: stream.height ?? null,
        }
        project.assets = [...(project.assets ?? []), asset]
        await videoStore.save(project)
        return { ok: true, asset, assets: project.assets }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/projects\/([^/]+)\/assets\/([^/]+)$/,
      handler: async ({ params, request, response }) => {
        const project = videoStore.require(params[0])
        const asset = (project.assets ?? []).find((item) => item.id === params[1])
        if (!asset) throw new AwaError('NOT_FOUND', `Asset "${params[1]}" was not found.`)
        const file = join(videoStore.dir(project.id), 'media', 'assets', asset.file)
        await serveFile(request, response, file, contentTypeFor(file))
        return { handled: true }
      },
    },
    {
      method: 'DELETE',
      path: /^\/api\/video\/projects\/([^/]+)\/assets\/([^/]+)$/,
      handler: async ({ params }) => {
        const project = videoStore.require(params[0])
        const asset = (project.assets ?? []).find((item) => item.id === params[1])
        if (!asset) throw new AwaError('NOT_FOUND', `Asset "${params[1]}" was not found.`)
        await rm(join(videoStore.dir(project.id), 'media', 'assets', asset.file), { force: true })
        project.assets = project.assets.filter((item) => item.id !== params[1])
        await videoStore.save(project)
        return { ok: true, removed: params[1] }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects\/([^/]+)\/media\/(video|audio|subtitles)$/,
      streamBody: true,
      handler: async ({ params, query, request }) => {
        const project = videoStore.require(params[0])
        const kind = params[1]
        const spec = MEDIA_KINDS[kind]
        const original = safeName(query.get('filename'), kind)
        const ext = extOf(original, spec.fallback)
        if (!spec.exts.includes(ext)) {
          throw new AwaError('VALIDATION_ERROR', `Unsupported ${kind} extension "${ext}".`, {
            allowed: spec.exts,
          })
        }
        const file = `${kind}${ext}`
        const target = join(videoStore.dir(project.id), 'media', file)
        // The upload lands in a temp file first: a rejected file must never
        // replace the working media already stored for this project.
        const incoming = join(
          videoStore.dir(project.id),
          'media',
          `.incoming-${kind}-${randomUUID().slice(0, 8)}${ext}`,
        )
        const bytes = await saveUpload(request, incoming)

        // Media is probed before it is accepted: a truncated or empty file would
        // otherwise only fail much later inside capcut-cli or ffmpeg.
        const probe = await ffprobeJson(incoming).catch(() => null)
        const wanted = kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : null
        const stream = wanted
          ? (probe?.streams ?? []).find((item) => item.codec_type === wanted)
          : null
        const duration = Number(probe?.format?.duration ?? 0) || 0
        if (wanted && (!stream || duration <= 0)) {
          await rm(incoming, { force: true })
          throw new AwaError(
            'VALIDATION_ERROR',
            `The ${kind} file is not readable${bytes < 1024 ? ' (it looks empty or truncated)' : ''}.`,
            { field: 'file', bytes },
          )
        }
        await rm(target, { force: true })
        await rename(incoming, target)

        for (const [otherKind, media] of Object.entries(project.media ?? {})) {
          if (otherKind !== kind && media?.file && media.file.startsWith(`${kind}.`)) {
            await rm(join(videoStore.dir(project.id), 'media', media.file), { force: true })
          }
        }
        project.media[kind] = {
          file,
          originalName: original,
          bytes,
          uploadedAt: nowIso(),
          duration: duration || null,
          ...(kind === 'video'
            ? {
                width: stream?.width ?? null,
                height: stream?.height ?? null,
                hasAudio: Boolean((probe?.streams ?? []).find((item) => item.codec_type === 'audio')),
              }
            : {}),
        }
        await videoStore.save(project)
        return { ok: true, project: projectSummary(project) }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/projects\/([^/]+)\/media\/(video|audio|subtitles)$/,
      handler: async ({ params, request, response }) => {
        const project = videoStore.require(params[0])
        const file = videoStore.mediaPath(project, params[1])
        if (!file) throw new AwaError('NOT_FOUND', `No ${params[1]} has been uploaded.`)
        await serveFile(request, response, file, contentTypeFor(file))
        return { handled: true }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/youtube\/formats$/,
      handler: async ({ body }) => {
        const url = requireYoutubeUrl(body.url)
        const result = await listYoutubeFormats(url, videoStore)
        return { ok: true, url, ...result }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/youtube\/cookies$/,
      handler: async () => {
        const info = await stat(videoStore.cookiesPath).catch(() => null)
        return {
          ok: true,
          present: Boolean(info),
          bytes: info?.size ?? 0,
          updatedAt: info ? new Date(info.mtimeMs).toISOString() : null,
          hint: COOKIE_HINT,
        }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/youtube\/cookies$/,
      handler: async ({ body }) => {
        const text = String(body.text ?? '').trim()
        if (!text) throw new AwaError('VALIDATION_ERROR', 'Cookie text is required.', { field: 'text' })
        const looksNetscape =
          text.includes('# Netscape HTTP Cookie File') ||
          text.split(/\r?\n/).some((line) => line.split('\t').length >= 7)
        if (!looksNetscape) {
          throw new AwaError(
            'VALIDATION_ERROR',
            'This does not look like a Netscape cookies.txt export.',
            { field: 'text' },
          )
        }
        await mkdir(videoStore.root, { recursive: true })
        await writeFile(videoStore.cookiesPath, `${text}\n`, { encoding: 'utf8', mode: 0o600 })
        const info = await stat(videoStore.cookiesPath)
        return { ok: true, present: true, bytes: info.size }
      },
    },
    {
      method: 'DELETE',
      path: /^\/api\/video\/youtube\/cookies$/,
      handler: async () => {
        await rm(videoStore.cookiesPath, { force: true })
        return { ok: true, present: false }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects\/([^/]+)\/youtube$/,
      handler: ({ params, body }) => {
        const project = videoStore.require(params[0])
        const url = requireYoutubeUrl(body.url)
        const formatId =
          typeof body.formatId === 'string' && body.formatId.trim()
            ? body.formatId.trim()
            : null
        const task = videoStore.startTask('youtube', async (push) => {
          await importYoutube(project, url, formatId, push)
          const files = await readdir(join(videoStore.dir(project.id), 'media'))
          const video = files.find((file) => /^youtube\.(mp4|mkv|webm|mov)$/.test(file))
          const subtitles = files.find((file) => /^youtube\..*\.srt$/.test(file)) ?? null
          if (!video) throw new Error('yt-dlp finished without a video file.')
          const target = join(videoStore.dir(project.id), 'media', video)
          const probe = await ffprobeJson(target)
          const stream = (probe.streams ?? []).find((item) => item.codec_type === 'video')
          const audio = (probe.streams ?? []).find((item) => item.codec_type === 'audio')
          project.media.video = {
            file: video,
            originalName: video,
            bytes: (await stat(target)).size,
            uploadedAt: nowIso(),
            duration: Number(probe.format?.duration ?? 0) || null,
            width: stream?.width ?? null,
            height: stream?.height ?? null,
            hasAudio: Boolean(audio),
          }
          if (subtitles) {
            const srtPath = join(videoStore.dir(project.id), 'media', subtitles)
            project.media.subtitles = {
              file: 'subtitles.srt',
              originalName: subtitles,
              bytes: (await stat(srtPath)).size,
              uploadedAt: nowIso(),
            }
            await writeFile(
              join(videoStore.dir(project.id), 'media', 'subtitles.srt'),
              await readFile(srtPath),
            )
          }
          await videoStore.save(project)
          return { video, subtitles }
        })
        return { ok: true, task: { id: task.id, kind: task.kind, status: task.status } }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/tasks\/([^/]+)$/,
      handler: ({ params }) => {
        const task = videoStore.task(params[0])
        if (!task) throw new AwaError('NOT_FOUND', `Task "${params[0]}" was not found.`)
        return { ok: true, task }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects\/([^/]+)\/draft$/,
      handler: async ({ params, body }) => {
        const project = videoStore.require(params[0])
        const dir = videoStore.dir(project.id)
        const draftsDir = join(dir, 'drafts')
        await mkdir(draftsDir, { recursive: true })
        const draftName = safeName(body.name ?? project.name, 'draft')
        const videoFile = videoStore.mediaPath(project, 'video')
        const audioFile = videoStore.mediaPath(project, 'audio')
        const subtitleFile = videoStore.mediaPath(project, 'subtitles')
        const steps = []
        const capcut = (args) => runCapcut(args, { cwd: dir })

        // Rebuilding is only needed when the inputs changed; otherwise the
        // existing draft (with any timeline edits) is kept as it is.
        // 0 mutes the original audio completely, 1 leaves it untouched; the Awa
        // dub is a separate track, so both can be mixed at any level.
        const originalVolume =
          body.originalVolume === undefined || body.originalVolume === null
            ? body.muteOriginal
              ? 0
              : null
            : Math.min(1, Math.max(0, Number(body.originalVolume) || 0))
        const signature = JSON.stringify({
          video: videoFile ? `${project.media.video.file}:${project.media.video.bytes}` : null,
          audio: audioFile ? `${project.media.audio.file}:${project.media.audio.bytes}` : null,
          subtitles:
            subtitleFile && body.subtitles !== false
              ? `${project.media.subtitles.file}:${project.media.subtitles.bytes}`
              : null,
          originalVolume,
          audioStart: Number(body.audioStart ?? 0) || 0,
        })
        const expectedPath = join(draftsDir, draftName)
        if (project.draft?.signature === signature) {
          const exists = await stat(project.draft.path).catch(() => null)
          if (exists) {
            return { ok: true, reused: true, draft: project.draft }
          }
        }
        for (const stale of new Set([project.draft?.path, expectedPath].filter(Boolean))) {
          await rm(stale, { recursive: true, force: true })
        }
        const created = await capcut(['init', draftName, '--drafts', draftsDir])
        const draftPath = created.draft_path ?? expectedPath
        steps.push({ command: 'init', path: draftPath })

        if (videoFile) {
          const videoDuration = Number(project.media.video?.duration ?? 0)
          const added = await capcut(
            ['add-video', draftPath, videoFile, '0', ...(videoDuration > 0 ? [String(videoDuration)] : [])],
          )
          steps.push({ command: 'add-video', id: added.segment_id ?? added.id ?? null })
        }
        if (audioFile) {
          const start = Number(body.audioStart ?? 0) || 0
          // Older projects may hold an audio file saved before uploads were
          // validated, so its duration is checked again here.
          let audioDuration = Number(project.media.audio?.duration ?? 0)
          if (!(audioDuration > 0)) {
            const probe = await ffprobeJson(audioFile).catch(() => null)
            audioDuration = Number(probe?.format?.duration ?? 0) || 0
            if (audioDuration > 0) project.media.audio.duration = audioDuration
          }
          if (!(audioDuration > 0)) {
            throw new AwaError(
              'VALIDATION_ERROR',
              'The stored audio file is not readable; generate or upload it again.',
              { field: 'audio' },
            )
          }
          const added = await capcut(
            ['add-audio', draftPath, audioFile, String(start), ...(audioDuration > 0 ? [String(audioDuration)] : [])],
          )
          steps.push({ command: 'add-audio', id: added.segment_id ?? added.id ?? null })
        }
        if (subtitleFile && body.subtitles !== false) {
          const added = await capcut(['import-srt', draftPath, subtitleFile])
          steps.push({ command: 'import-srt', id: added.segment_id ?? added.id ?? null })
        }
        if (originalVolume !== null && videoFile) {
          const segments = await capcut(['segments', draftPath, '--track', 'video'])
          const rows = Array.isArray(segments) ? segments : (segments.segments ?? [])
          for (const row of rows) {
            const id = row.id ?? row.segment_id
            if (!id || row.type !== 'video') continue
            await capcut(['volume', draftPath, id, String(originalVolume)])
            steps.push({ command: 'volume', id, level: originalVolume })
          }
        }
        project.draft = { path: draftPath, name: draftName, signature, builtAt: nowIso(), steps }
        await videoStore.save(project)
        return { ok: true, draft: project.draft }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/projects\/([^/]+)\/draft$/,
      handler: async ({ params }) => {
        const project = videoStore.require(params[0])
        if (!project.draft?.path) throw new AwaError('NOT_FOUND', 'No draft has been built yet.')
        const cwd = videoStore.dir(project.id)
        const [info, tracks, segments] = await Promise.all([
          runCapcut(['info', project.draft.path], { cwd }),
          runCapcut(['tracks', project.draft.path], { cwd }),
          runCapcut(['segments', project.draft.path], { cwd }),
        ])
        return { ok: true, draft: project.draft, info, tracks, segments }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/actions$/,
      handler: () => ({
        ok: true,
        actions: Object.entries(actions).map(([name, entry]) => ({
          name,
          description: entry.description,
          params: entry.params,
          mutates: Boolean(entry.mutates),
        })),
      }),
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects\/([^/]+)\/action$/,
      handler: async ({ params, body }) => {
        const project = videoStore.require(params[0])
        const name = String(body.action ?? '')
        const entry = actions[name]
        if (!entry) {
          throw new AwaError('VALIDATION_ERROR', `Unknown action "${name}".`, {
            allowed: Object.keys(actions),
          })
        }
        if (entry.mutates) await historyBegin(project)
        const result = await entry.run(project, body)
        if (entry.mutates) await snapshotDraft(project, name)
        await videoStore.save(project)
        const history = await readHistory(project)
        return {
          ok: true,
          action: name,
          result,
          history: { position: history.position, total: history.entries.length },
        }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/projects\/([^/]+)\/files\/([\w./-]+)$/,
      handler: async ({ params, request, response }) => {
        const project = videoStore.require(params[0])
        const root = videoStore.dir(project.id)
        const file = resolve(root, params[1])
        if (!file.startsWith(`${root}/`) || params[1].includes('..')) {
          throw new AwaError('VALIDATION_ERROR', 'Invalid file path.')
        }
        await serveFile(request, response, file, contentTypeFor(file))
        return { handled: true }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/enums\/([a-z-]+)$/,
      handler: async ({ params }) => {
        const category = params[0]
        if (!ENUM_CATEGORIES.has(category)) {
          throw new AwaError('VALIDATION_ERROR', `Unknown enum category "${category}".`, {
            allowed: [...ENUM_CATEGORIES].sort(),
          })
        }
        const result = await runCapcut(['enums', `--${category}`], { cwd: videoStore.root })
        const rows = Array.isArray(result) ? result : (result.enums ?? [])
        return {
          ok: true,
          category,
          count: rows.length,
          items: rows.map((row) => ({
            slug: row.slug,
            name: row.name ?? row.member ?? row.slug,
            ...(row.default_duration ? { defaultDuration: row.default_duration } : {}),
          })),
        }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects\/([^/]+)\/draft\/command$/,
      handler: async ({ params, body }) => {
        const project = videoStore.require(params[0])
        if (!project.draft?.path) throw new AwaError('NOT_FOUND', 'No draft has been built yet.')
        const args = Array.isArray(body.args) ? body.args.map(String) : []
        if (!args.length || !DRAFT_COMMANDS.has(args[0])) {
          throw new AwaError('VALIDATION_ERROR', 'A supported draft command is required.', {
            allowed: [...DRAFT_COMMANDS].sort(),
          })
        }
        await historyBegin(project)
        const result = await runCapcut([...args, '--project', project.draft.path].filter(Boolean), {
          cwd: videoStore.dir(project.id),
        }).catch(async () => {
          // most commands take the project as the second positional argument
          const [command, ...rest] = args
          return runCapcut([command, project.draft.path, ...rest], {
            cwd: videoStore.dir(project.id),
          })
        })
        if (DRAFT_COMMANDS.has(args[0])) await snapshotDraft(project, args[0])
        await videoStore.save(project)
        return { ok: true, command: args, result }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects\/([^/]+)\/render$/,
      streamBody: true,
      handler: async ({ params, query, request }) => {
        const project = videoStore.require(params[0])
        const dir = videoStore.dir(project.id)
        const fps = Math.min(120, Math.max(1, Number(query.get('fps')) || 30))
        // WebCodecs hands us raw Annex-B: H.264 by default, HEVC when asked.
        const codec = String(query.get('codec') ?? 'h264').toLowerCase() === 'hevc' ? 'hevc' : 'h264'
        const inputPath = join(dir, codec === 'hevc' ? 'render.h265' : 'render.h264')
        const bytes = await saveUpload(request, inputPath)
        const audioFile = videoStore.mediaPath(project, 'audio')
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const outFile = `render-${stamp}.mp4`
        const outPath = join(dir, outFile)
        // Raw Annex-B has no container duration, so -shortest cannot bound the
        // audio there: the video is muxed first, probed, then cut with -t.
        const videoOnly = join(dir, `video-only-${Date.now()}.mp4`)
        await runFfmpeg(
          ['-y', '-loglevel', 'error', '-r', String(fps), '-f', codec, '-i', inputPath, '-c:v', 'copy', videoOnly],
          { cwd: dir },
        )
        const videoProbe = await ffprobeJson(videoOnly).catch(() => null)
        const videoDuration = Number(videoProbe?.format?.duration ?? 0) || 0
        if (audioFile) {
          const args = ['-y', '-loglevel', 'error', '-i', videoOnly, '-i', audioFile, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k']
          if (videoDuration > 0) args.push('-t', String(videoDuration))
          args.push(outPath)
          await runFfmpeg(args, { cwd: dir })
          await rm(videoOnly, { force: true })
        } else {
          await rename(videoOnly, outPath)
        }
        const probe = await ffprobeJson(outPath).catch(() => null)
        const render = {
          file: outFile,
          bytes: (await stat(outPath)).size,
          fps,
          codec,
          duration: Number(probe?.format?.duration ?? 0) || null,
          createdAt: nowIso(),
          url: `/api/video/projects/${project.id}/renders/${outFile}`,
        }
        project.renders = [render, ...(project.renders ?? [])].slice(0, 20)
        await videoStore.save(project)
        return { ok: true, render, inputBytes: bytes }
      },
    },
    {
      method: 'POST',
      // Hardware encode: FFmpeg prepares frames, MediaCodec encodes them, the
      // editor muxes the audio back in. Runs as a task because it takes time.
      path: /^\/api\/video\/projects\/([^/]+)\/render-hardware$/,
      handler: async ({ params, body }) => {
        const project = videoStore.require(params[0])
        const videoFile = videoStore.mediaPath(project, 'video')
        if (!videoFile) throw new AwaError('VALIDATION_ERROR', 'Upload a video first.', { field: 'video' })
        const announced = await readHardwareEncoder()
        const token = String(body.token ?? '').trim() || announced?.token || ''
        if (!token) {
          throw new AwaError('VALIDATION_ERROR', 'Open the encoder app (or pass its token).', {
            field: 'token',
          })
        }
        const port = Number(body.port) || announced?.port || 8930
        const targetHeight = [480, 720, 1080, 1440, 2160].includes(Number(body.quality))
          ? Number(body.quality)
          : 720
        const sourceWidth = Number(project.media.video.width) || 1280
        const sourceHeight = Number(project.media.video.height) || 720
        const scale = Math.min(1, targetHeight / sourceHeight)
        const width = Math.max(16, Math.round((sourceWidth * scale) / 2) * 2)
        const height = Math.max(16, Math.round((sourceHeight * scale) / 2) * 2)
        const fps = Math.min(60, Math.max(1, Number(body.fps) || 30))
        const codec = body.codec === 'hevc' ? 'hevc' : 'h264'
        const bitrate =
          Number(body.bitrate) ||
          Math.round(Math.min(20_000_000, Math.max(800_000, width * height * fps * 0.12)))
        // Prefer the styled ASS (karaoke, animations) over the plain SRT.
        const assPath = join(videoStore.dir(project.id), 'media', 'subtitles.ass')
        const burnFile =
          body.burnSubtitles !== false && project.media?.subtitles
            ? existsSync(assPath)
              ? assPath
              : videoStore.mediaPath(project, 'subtitles')
            : null
        const encoderName = String(body.encoder ?? '').trim()

        const task = videoStore.startTask('render-hardware', async (push) => {
          const client = await new HardwareEncoderClient({ port, token }).connect()
          try {
            const hello = await client.hello()
            push(`connected: ${hello.app} · ${hello.encoders.length} encoders`)
            const dir = videoStore.dir(project.id)
            const hwFile = join(dir, `hw-${Date.now()}.mp4`)
            push(`encoding ${width}x${height} ${codec} at ${bitrate} bps`)
            const onProgress = (value) =>
              push(
                typeof value === 'number'
                  ? `encoded ${value} frames`
                  : `sent ${Math.round((value.sent / 1024 / 1024) * 10) / 10} MB of ${Math.round((value.total / 1024 / 1024) * 10) / 10} MB`,
              )
            const result =
              String(body.input ?? 'frames') === 'file'
                ? await client.transcodeFile({
                    source: videoFile,
                    outputPath: hwFile,
                    width,
                    height,
                    fps,
                    bitrate,
                    codec,
                    keyframe: 2,
                    subtitleFile: burnFile,
                    onProgress,
                  })
                : await client.encodeFile({
                    source: videoFile,
                    outputPath: hwFile,
                    width,
                    height,
                    fps,
                    bitrate,
                    codec,
                    encoder: encoderName,
                    subtitleFile: burnFile,
                    onProgress: (frames) => onProgress(frames),
                  })
            push(
              `hardware encoder ${result.encoder ?? 'local transcode'} produced ${result.bytes} bytes${result.frames ? ` for ${result.frames} frames` : ''}`,
            )
            const stamp = new Date().toISOString().replace(/[:.]/g, '-')
            const finalName = `render-hw-${stamp}.mp4`
            const finalPath = join(dir, finalName)
            const audioFile = videoStore.mediaPath(project, 'audio')
            const muxArgs = ['-y', '-loglevel', 'error', '-i', hwFile]
            if (audioFile) muxArgs.push('-i', audioFile)
            muxArgs.push('-map', '0:v:0')
            if (audioFile) muxArgs.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k')
            const hwDuration = Number((await ffprobeJson(hwFile).catch(() => null))?.format?.duration ?? 0)
            if (audioFile && hwDuration > 0) muxArgs.push('-t', String(hwDuration))
            muxArgs.push('-c:v', 'copy', finalPath)
            await runFfmpeg(muxArgs, { cwd: dir })
            await rm(hwFile, { force: true })
            const probe = await ffprobeJson(finalPath).catch(() => null)
            const render = {
              file: finalName,
              bytes: (await stat(finalPath)).size,
              fps,
              codec,
              encoder: result.encoder,
              hardware: true,
              duration: Number(probe?.format?.duration ?? 0) || null,
              createdAt: nowIso(),
              url: `/api/video/projects/${project.id}/renders/${finalName}`,
            }
            project.renders = [render, ...(project.renders ?? [])].slice(0, 20)
            await videoStore.save(project)
            push(`muxed with audio: ${render.file}`)
            return render
          } finally {
            client.close()
          }
        })
        return { ok: true, task: { id: task.id, kind: task.kind, status: task.status } }
      },
    },
    {
      method: 'POST',
      // Re-encode an existing render with a modern codec to shrink it. Runs as
      // a task; AV1 (SVT-AV1) is the smallest, VP9 the most compatible.
      path: /^\/api\/video\/projects\/([^/]+)\/compress$/,
      handler: async ({ params, body }) => {
        const project = videoStore.require(params[0])
        const dir = videoStore.dir(project.id)
        const file = String(body.file ?? project.renders?.[0]?.file ?? '')
        if (!file || !project.renders?.some((render) => render.file === file)) {
          throw new AwaError('VALIDATION_ERROR', 'A render of this project is required.', {
            field: 'file',
          })
        }
        const codec = body.codec === 'vp9' ? 'vp9' : 'av1'
        const crf = Math.min(60, Math.max(18, Number(body.crf) || (codec === 'vp9' ? 34 : 40)))
        const task = videoStore.startTask('compress', async (push) => {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          const outFile = `compressed-${codec}-${stamp}.${codec === 'vp9' ? 'webm' : 'mp4'}`
          const outPath = join(dir, outFile)
          push(`compressing ${file} to ${codec} (crf ${crf})`)
          const sourceRecord = project.renders.find((render) => render.file === file)
          const totalSeconds = Number(sourceRecord?.duration ?? 0)
          let lastPercent = -1
          const args =
            codec === 'vp9'
              ? ['-y', '-loglevel', 'error', '-i', join(dir, file), '-c:v', 'libvpx-vp9', '-crf', String(crf), '-b:v', '0', '-row-mt', '1', '-cpu-used', '4', '-c:a', 'libopus', '-b:a', '128k', outPath]
              : ['-y', '-loglevel', 'error', '-i', join(dir, file), '-c:v', 'libsvtav1', '-crf', String(crf), '-preset', '8', '-c:a', 'aac', '-b:a', '128k', outPath]
          await runFfmpeg(args, {
            cwd: dir,
            onProgress: (seconds) => {
              if (totalSeconds <= 0) return
              const percent = Math.min(99, Math.floor((seconds / totalSeconds) * 100))
              if (percent >= lastPercent + 10) {
                lastPercent = percent
                push(`compressing ${percent}%`)
              }
            },
          })
          const sourceBytes = project.renders.find((render) => render.file === file)?.bytes ?? 0
          const bytes = (await stat(outPath)).size
          const probe = await ffprobeJson(outPath).catch(() => null)
          const render = {
            file: outFile,
            bytes,
            codec,
            compressedFrom: file,
            duration: Number(probe?.format?.duration ?? 0) || null,
            createdAt: nowIso(),
            url: `/api/video/projects/${project.id}/renders/${outFile}`,
          }
          project.renders = [render, ...(project.renders ?? [])].slice(0, 20)
          await videoStore.save(project)
          push(`done: ${Math.round(sourceBytes / 1024)} KB -> ${Math.round(bytes / 1024)} KB`)
          return render
        })
        return { ok: true, task: { id: task.id, kind: task.kind, status: task.status } }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/projects\/([^/]+)\/renders\/([\w.\-]+)$/,
      handler: async ({ params, request, response }) => {
        videoStore.require(params[0])
        const file = join(videoStore.dir(params[0]), params[1])
        await serveFile(request, response, file, 'video/mp4')
        return { handled: true }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/video\/projects\/([^/]+)\/subtitles$/,
      handler: async ({ params, body }) => {
        const project = videoStore.require(params[0])
        const srt = String(body.srt ?? '')
        if (!srt.trim()) throw new AwaError('VALIDATION_ERROR', 'The "srt" field is required.')
        const file = 'subtitles.srt'
        await writeFile(join(videoStore.dir(project.id), 'media', file), srt, 'utf8')
        project.media.subtitles = {
          file,
          originalName: file,
          bytes: Buffer.byteLength(srt),
          uploadedAt: nowIso(),
        }
        await videoStore.save(project)
        return { ok: true, project: projectSummary(project) }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/video\/system$/,
      handler: async () => {
        const check = async (command, args) => {
          try {
            const { stdout } = await exec(command, args, { timeout: 8000 })
            return { available: true, version: stdout.trim().split(/\r?\n/)[0].slice(0, 120) }
          } catch {
            return { available: false, version: null }
          }
        }
        return {
          ok: true,
          tools: {
            ffmpeg: await check('ffmpeg', ['-version']),
            ffprobe: await check('ffprobe', ['-version']),
            ytdlp: await check('yt-dlp', ['--version']),
            capcut: await check(process.execPath, [CAPCUT_BIN, '--version']),
          },
          limits: { mediaUploadBytes: MEDIA_UPLOAD_LIMIT, mediaUpload: formatBytes(MEDIA_UPLOAD_LIMIT) },
        }
      },
    },
  ]
}
