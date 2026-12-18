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
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { connect as netConnect } from 'node:net'
import { promisify } from 'node:util'
import { AwaError } from './errors.js'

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

const runFfmpeg = async (args, { cwd } = {}) => {
  const { stderr } = await exec('ffmpeg', args, { cwd, maxBuffer: 16 * 1024 * 1024 })
  return stderr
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

  return [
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
        const result = await runCapcut([...args, '--project', project.draft.path].filter(Boolean), {
          cwd: videoStore.dir(project.id),
        }).catch(async () => {
          // most commands take the project as the second positional argument
          const [command, ...rest] = args
          return runCapcut([command, project.draft.path, ...rest], {
            cwd: videoStore.dir(project.id),
          })
        })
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
        const h264Path = join(dir, 'render.h264')
        const bytes = await saveUpload(request, h264Path)
        const audioFile = videoStore.mediaPath(project, 'audio')
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const outFile = `render-${stamp}.mp4`
        const outPath = join(dir, outFile)
        const args = ['-y', '-loglevel', 'error', '-r', String(fps), '-f', 'h264', '-i', h264Path]
        if (audioFile) args.push('-i', audioFile)
        args.push('-map', '0:v:0')
        if (audioFile) args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k')
        args.push('-c:v', 'copy', outPath)
        await runFfmpeg(args, { cwd: dir })
        const probe = await ffprobeJson(outPath).catch(() => null)
        const render = {
          file: outFile,
          bytes: (await stat(outPath)).size,
          fps,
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
