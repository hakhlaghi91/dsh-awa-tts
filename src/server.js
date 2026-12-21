import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AwaError, statusForError, toErrorJson } from './errors.js'
import { JobManager } from './jobs.js'
import { buildOpenApi } from './openapi.js'
import { SettingsStore, DEFAULT_SETTINGS, mergeSettings } from './settings.js'
import { parseSrt } from './srt.js'
import { chunkCues, summarizeChunks } from './chunker.js'
import { LANGUAGES, TTS_MODELS, VOICES } from './catalog.js'
import { DEFAULT_TEXT_MODELS } from './textModel.js'
import { EMOTIONS, TONE_PRESETS, tagCuesWithAi } from './style.js'
import { ModelDiscovery } from './modelDiscovery.js'
import { encodeWav } from './audio.js'
import { GeminiTtsProvider } from './gemini.js'
import { MockTtsProvider } from './mock.js'
import { extractSubtitles } from './youtube.js'
import { loadDshProviders } from './dshProviders.js'
import { TRANSLATE_STYLES, discoverDshModels, translateSrt } from './translate.js'
import { VideoStore, storedYoutubeArgs, videoRoutes } from './video.js'

const VERSION = '0.1.0'
const BODY_LIMIT = 20 * 1024 * 1024

const readJsonBody = async (request, limit = BODY_LIMIT) => {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) {
      throw new AwaError('VALIDATION_ERROR', 'Request body is too large.', {
        limitBytes: limit,
      })
    }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    const value = JSON.parse(text)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('not an object')
    }
    return value
  } catch {
    throw new AwaError('INVALID_JSON', 'Request body must be a JSON object.', {
      bytes: size,
    })
  }
}

const sendJson = (response, status, payload, requestId) => {
  const body = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'x-request-id': requestId,
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization, x-api-key',
    'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  })
  response.end(body)
}

/**
 * Content-Disposition for an arbitrary file name. Header values are Latin-1
 * only, so non-ASCII names (Persian job titles, for example) go in the
 * RFC 5987 `filename*` parameter with an ASCII fallback.
 */
const contentDisposition = (disposition, fileName) => {
  const name = String(fileName ?? 'download')
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

const sendBinary = (
  response,
  status,
  buffer,
  contentType,
  fileName,
  requestId,
  disposition = 'attachment',
  extraHeaders = {},
) => {
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': buffer.length,
    ...(disposition ? { 'content-disposition': contentDisposition(disposition, fileName) } : {}),
    'x-request-id': requestId,
    'access-control-allow-origin': '*',
    ...extraHeaders,
  })
  response.end(buffer)
}

const keySummary = (store) => {
  const keys = store.maskedKeys()
  if (keys.length === 0 && process.env.GEMINI_API_KEY) {
    return {
      total: 1,
      available: 1,
      cooling: 0,
      exhausted: 0,
      source: 'GEMINI_API_KEY',
    }
  }
  return {
    total: keys.length,
    available: keys.filter((key) => key.state.status === 'available').length,
    cooling: keys.filter((key) => key.state.status === 'cooling').length,
    exhausted: keys.filter((key) => key.state.status === 'exhausted').length,
    source: 'store',
  }
}

/** Build the request handler around initialized stores. */
export function createHandler({
  store,
  jobs,
  startedAt = Date.now(),
  publicDir = fileURLToPath(new URL('../public/', import.meta.url)),
  videoStore = new VideoStore({ dataDir: store.dataDir }),
}) {
  const discovery = new ModelDiscovery({ keyPool: jobs.keyPool() })
  const staticFile = async (relative, contentType) => {
    try {
      const buffer = await readFile(join(publicDir, relative))
      return {
        raw: {
          buffer,
          contentType,
          fileName: relative,
          disposition: 'inline',
          // the console is edited in place; a cached bundle hides new code
          headers: { 'cache-control': 'no-store' },
        },
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new AwaError('NOT_FOUND', `Static asset "${relative}" was not found.`)
      }
      throw error
    }
  }

  const routes = [
    {
      method: 'GET',
      path: /^\/$/,
      handler: () => staticFile('index.html', 'text/html; charset=utf-8'),
    },
    {
      method: 'GET',
      path: /^\/assets\/app\.js$/,
      handler: () => staticFile('app.js', 'text/javascript; charset=utf-8'),
    },
    {
      method: 'GET',
      path: /^\/assets\/style\.css$/,
      handler: () => staticFile('style.css', 'text/css; charset=utf-8'),
    },
    {
      method: 'GET',
      path: /^\/assets\/fonts\/Vazirmatn\.woff2$/,
      handler: () => staticFile('fonts/Vazirmatn.woff2', 'font/woff2'),
    },
    {
      method: 'GET',
      path: /^\/assets\/video\.js$/,
      handler: () => staticFile('video.js', 'text/javascript; charset=utf-8'),
    },
    {
      method: 'GET',
      // The built Android encoder APK, so it can be fetched with a browser
      // instead of copying it through a file manager.
      path: /^\/api\/builds\/([\w.-]+\.apk)$/,
      handler: async ({ params }) => {
        const name = params[0]
        const file = join(dirname(publicDir), 'android-encoder', 'dist', name)
        try {
          return {
            raw: {
              buffer: await readFile(file),
              contentType: 'application/vnd.android.package-archive',
              fileName: name,
              disposition: 'attachment',
              headers: { 'cache-control': 'no-store' },
            },
          }
        } catch {
          throw new AwaError('NOT_FOUND', `No build named "${name}".`)
        }
      },
    },
    {
      method: 'GET',
      path: /^\/api$/,
      handler: () => ({
        ok: true,
        version: VERSION,
        docs: '/openapi.json',
        conventions: {
          responses: 'JSON; success bodies include ok:true, failures include ok:false and error.code',
          errors: 'Stable error codes with details; failures never hide partial job state',
          jobs: 'Asynchronous: POST /api/jobs, then poll GET /api/jobs/{id}',
        },
        endpoints: [
          'GET /api/health',
          'GET /api/providers',
          'GET|PATCH|DELETE /api/settings',
          'GET|POST /api/keys',
          'DELETE /api/keys/{id}',
          'POST /api/keys/{id}/reset',
          'GET|POST /api/jobs',
          'GET|DELETE /api/jobs/{id}',
          'GET /api/jobs/{id}/errors',
          'GET /api/jobs/{id}/logs',
          'GET /api/jobs/{id}/audio',
          'POST /api/jobs/{id}/cancel',
          'POST /api/srt/parse',
          'POST /api/srt/chunk',
          'POST /api/style/analyze',
          'GET /api/models',
          'POST /api/voice/preview',
          'POST /api/subtitles/extract',
          'GET /api/subtitles/stt-engines',
          'POST /api/subtitles/transcribe',
          'POST /api/subtitles/ass',
          'POST /api/subtitles/resegment',
          'POST /api/translate',
          'GET /api/dsh/providers',
          'GET /api/video/system',
          'GET|POST /api/video/projects',
          'GET|DELETE /api/video/projects/{id}',
          'POST /api/video/projects/{id}/media/{video|audio|subtitles}',
          'GET /api/video/projects/{id}/media/{video|audio|subtitles}',
          'POST /api/video/projects/{id}/youtube',
          'POST /api/video/youtube/formats',
          'POST|GET /api/video/projects/{id}/draft',
          'POST /api/video/projects/{id}/draft/command',
          'POST /api/video/projects/{id}/render',
          'GET /api/video/projects/{id}/renders/{file}',
          'POST /api/video/projects/{id}/subtitles',
          'GET /api/video/tasks/{id}',
        ],
      }),
    },
    {
      method: 'GET',
      path: /^\/openapi\.json$/,
      handler: ({ origin }) => ({
        ok: true,
        document: buildOpenApi({ version: VERSION, url: origin }),
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/health$/,
      handler: () => ({
        ok: true,
        status: 'ok',
        version: VERSION,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        jobs: {
          total: jobs.jobs.size,
          running: jobs.running.size,
          queued: jobs.queue.length,
        },
        keys: keySummary(store),
        provider: store.get().mock ? 'mock' : 'gemini',
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/providers$/,
      handler: () => ({
        ok: true,
        providers: [
          {
            id: 'gemini',
            kind: 'remote',
            requiresApiKey: true,
            description: 'Gemini TTS via generateContent with AUDIO response modality.',
          },
          {
            id: 'mock',
            kind: 'local',
            requiresApiKey: false,
            description: 'Deterministic tone generator for dry runs and tests (settings.mock=true).',
          },
        ],
        active: store.get().mock ? 'mock' : 'gemini',
        models: TTS_MODELS,
        voices: VOICES,
        languages: LANGUAGES,
        tones: TONE_PRESETS,
        emotions: EMOTIONS,
        textModels: DEFAULT_TEXT_MODELS,
        translateStyles: TRANSLATE_STYLES,
        extractionMethods: ['auto', 'transcript', 'yt-dlp'],
        defaults: { model: DEFAULT_SETTINGS.model, voice: DEFAULT_SETTINGS.voice },
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/settings$/,
      handler: () => ({ ok: true, settings: store.get(), defaults: DEFAULT_SETTINGS }),
    },
    {
      method: 'PATCH',
      path: /^\/api\/settings$/,
      handler: async ({ body }) => ({ ok: true, settings: await store.update(body) }),
    },
    {
      method: 'DELETE',
      path: /^\/api\/settings$/,
      handler: async () => ({ ok: true, settings: await store.reset() }),
    },
    {
      method: 'GET',
      path: /^\/api\/keys$/,
      handler: () => ({ ok: true, keys: store.maskedKeys() }),
    },
    {
      method: 'POST',
      path: /^\/api\/keys$/,
      handler: async ({ body }) => {
        const entry = await store.addKey({ key: body.key, label: body.label })
        return {
          statusCode: 201,
          body: {
            ok: true,
            key: {
              id: entry.id,
              label: entry.label,
              masked: store.maskedKeys().find((item) => item.id === entry.id)?.masked,
              state: entry.state,
            },
          },
        }
      },
    },
    {
      method: 'DELETE',
      path: /^\/api\/keys\/([^/]+)$/,
      handler: async ({ params }) => {
        await store.removeKey(params[0])
        return { ok: true, removed: params[0] }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/keys\/([^/]+)\/reset$/,
      handler: async ({ params }) => {
        const entry = await store.resetKey(params[0])
        return {
          ok: true,
          key: {
            id: entry.id,
            label: entry.label,
            state: entry.state,
          },
        }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/jobs$/,
      handler: ({ query }) => ({
        ok: true,
        ...jobs.list({
          status: query.get('status') ?? undefined,
          limit: Math.min(200, Math.max(1, Number(query.get('limit')) || 50)),
          offset: Math.max(0, Number(query.get('offset')) || 0),
        }),
      }),
    },
    {
      method: 'POST',
      path: /^\/api\/jobs$/,
      handler: async ({ body }) => {
        const job = await jobs.create({
          srt: body.srt,
          name: body.name,
          settings: body.settings,
          emotionOverrides: body.emotionOverrides,
        })
        return {
          statusCode: 201,
          body: {
            ok: true,
            job,
            links: {
              self: `/api/jobs/${job.id}`,
              errors: `/api/jobs/${job.id}/errors`,
              logs: `/api/jobs/${job.id}/logs`,
              audio: `/api/jobs/${job.id}/audio`,
              cancel: `/api/jobs/${job.id}/cancel`,
            },
          },
        }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/jobs\/([^/]+)$/,
      handler: ({ params }) => ({
        ok: true,
        job: jobs.detail(params[0]),
        links: {
          errors: `/api/jobs/${params[0]}/errors`,
          logs: `/api/jobs/${params[0]}/logs`,
          audio: `/api/jobs/${params[0]}/audio`,
          cancel: `/api/jobs/${params[0]}/cancel`,
        },
      }),
    },
    {
      method: 'DELETE',
      path: /^\/api\/jobs\/([^/]+)$/,
      handler: async ({ params }) => ({
        ok: true,
        ...(await jobs.delete(params[0])),
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/jobs\/([^/]+)\/errors$/,
      handler: ({ params }) => ({ ok: true, ...jobs.errors(params[0]) }),
    },
    {
      method: 'GET',
      path: /^\/api\/jobs\/([^/]+)\/logs$/,
      handler: ({ params, query }) => ({
        ok: true,
        ...jobs.logs(params[0], {
          limit: Math.min(1000, Math.max(1, Number(query.get('limit')) || 200)),
          offset: Math.max(0, Number(query.get('offset')) || 0),
        }),
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/jobs\/([^/]+)\/audio$/,
      handler: async ({ params }) => {
        const path = jobs.audioPath(params[0])
        let buffer
        try {
          buffer = await readFile(path)
        } catch (error) {
          if (error.code === 'ENOENT') {
            throw new AwaError(
              'NOT_FOUND',
              `The audio file for job "${params[0]}" is missing on disk.`,
              { jobId: params[0] },
            )
          }
          throw error
        }
        const job = jobs.get(params[0])
        return {
          raw: {
            buffer,
            contentType: job.result.mimeType ?? 'audio/wav',
            fileName: job.result.fileName,
          },
        }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/jobs\/([^/]+)\/cancel$/,
      handler: async ({ params }) => ({
        ok: true,
        job: await jobs.cancel(params[0]),
      }),
    },
    {
      method: 'GET',
      path: /^\/api\/models$/,
      handler: async ({ query }) => {
        if (query.get('source') === 'dsh') {
          return {
            ok: true,
            source: 'dsh',
            ...(await discoverDshModels({ settings: store.get() })),
          }
        }
        return {
          ok: true,
          ...(await discovery.list({
            refresh: query.get('refresh') === '1',
            settings: store.get(),
          })),
        }
      },
    },
    {
      method: 'GET',
      path: /^\/api\/dsh\/providers$/,
      handler: async () => ({
        ok: true,
        ...(await loadDshProviders({ settings: store.get() })),
      }),
    },
    {
      method: 'POST',
      path: /^\/api\/voice\/preview$/,
      handler: async ({ body }) => {
        const settings = mergeSettings(store.get(), body.settings ?? {})
        const text =
          typeof body.text === 'string' && body.text.trim()
            ? body.text.trim().slice(0, 300)
            : 'سلام! این یک نمونهٔ صدا است. چطور به گوش می‌رسد؟'
        const provider = settings.mock
          ? new MockTtsProvider()
          : new GeminiTtsProvider({ keyPool: jobs.keyPool() })
        const generated = await provider.synthesize({ text, settings })
        return {
          raw: {
            buffer: encodeWav(generated.pcm, settings.sampleRate),
            contentType: 'audio/wav',
            fileName: 'voice-preview.wav',
            disposition: 'inline',
          },
        }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/subtitles\/extract$/,
      handler: async ({ body }) => {
        if (typeof body.url !== 'string' || !body.url.trim()) {
          throw new AwaError('VALIDATION_ERROR', 'The "url" field is required.', {
            field: 'url',
            example: 'https://youtu.be/VIDEO_ID',
          })
        }
        const overrides = { ...(body.settings ?? {}) }
        if (body.language) overrides.subtitleLanguage = body.language
        // Reuse the yt-dlp cookies saved by the video editor: anonymous
        // requests are often blocked by YouTube's bot check.
        if (!overrides.ytdlpBinary && (await stat(videoStore.cookiesPath).catch(() => null))) {
          Object.assign(overrides, await storedYoutubeArgs(videoStore))
        }
        const settings = mergeSettings(store.get(), overrides)
        const result = await extractSubtitles({
          url: body.url.trim(),
          settings,
          method: body.method ?? 'auto',
        })
        return { ok: true, ...result }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/translate$/,
      handler: async ({ body }) => {
        if (typeof body.srt !== 'string' || !body.srt.trim()) {
          throw new AwaError('VALIDATION_ERROR', 'The "srt" field is required.', {
            field: 'srt',
          })
        }
        const settings = mergeSettings(store.get(), body.settings ?? {})
        const result = await translateSrt({
          srt: body.srt,
          settings,
          keyPool: jobs.keyPool(),
          method: body.method ?? 'gemini',
          model: typeof body.model === 'string' ? body.model : undefined,
          style: body.style ?? settings.translateStyle,
        })
        return { ok: true, ...result }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/srt\/parse$/,
      handler: ({ body }) => {
        const cues = parseSrt(body.srt)
        return {
          ok: true,
          cueCount: cues.length,
          durationSeconds: Math.max(...cues.map((cue) => cue.end)),
          cues,
        }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/style\/analyze$/,
      handler: async ({ body }) => {
        let cues
        if (typeof body.srt === 'string') {
          cues = parseSrt(body.srt)
        } else if (typeof body.text === 'string' && body.text.trim()) {
          cues = body.text
            .split(/\n+/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((text, index) => ({ index: index + 1, start: 0, end: 0, text }))
        } else {
          throw new AwaError('VALIDATION_ERROR', 'Provide "srt" or "text".', {
            fields: ['srt', 'text'],
          })
        }
        const settings = mergeSettings(store.get(), body.settings ?? {})
        const tagged = await tagCuesWithAi({
          cues,
          settings,
          keyPool: jobs.keyPool(),
        })
        const byIndex = new Map(tagged.emotions.map((row) => [row.index, row]))
        return {
          ok: true,
          model: tagged.model,
          batchCount: tagged.batchCount,
          emotions: cues.map((cue) => ({
            index: cue.index,
            start: cue.start,
            end: cue.end,
            textPreview: cue.text.replace(/\s+/g, ' ').slice(0, 90),
            ...(byIndex.get(cue.index) ?? { emotion: 'neutral', note: null }),
          })),
        }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/srt\/chunk$/,
      handler: ({ body }) => {
        const cues = parseSrt(body.srt)
        const settings = { ...store.get(), ...(body.settings ?? {}) }
        const chunks = chunkCues(cues, settings)
        return {
          ok: true,
          cueCount: cues.length,
          chunkCount: chunks.length,
          chunks: summarizeChunks(chunks),
        }
      },
    },
    ...videoRoutes({ videoStore }),
  ]

  return async function handle(request, response) {
    const requestId = randomUUID()
    const origin = `http://${request.headers.host ?? '127.0.0.1'}`
    const url = new URL(request.url ?? '/', origin)

    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type, authorization, x-api-key',
        'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'x-request-id': requestId,
      })
      response.end()
      return
    }

    const path = url.pathname.replace(/\/+$/, '') || '/'
    const route = routes.find(
      (candidate) =>
        candidate.method === request.method && candidate.path.test(path),
    )
    if (!route) {
      sendJson(
        response,
        404,
        {
          ok: false,
          requestId,
          error: {
            code: 'NOT_FOUND',
            message: `No route for ${request.method} ${path}.`,
            details: { docs: '/openapi.json' },
          },
        },
        requestId,
      )
      return
    }
    try {
      const match = route.path.exec(path)
      const body =
        request.method === 'GET' || request.method === 'DELETE' || route.streamBody
          ? {}
          : await readJsonBody(request)
      const result = await route.handler({
        params: match.slice(1).map((value) => decodeURIComponent(value)),
        query: url.searchParams,
        body,
        origin,
        request,
        response,
      })
      if (result?.handled) return
      const status = result?.statusCode ?? 200
      if (result?.raw) {
        sendBinary(
          response,
          status,
          result.raw.buffer,
          result.raw.contentType,
          result.raw.fileName,
          requestId,
          result.raw.disposition,
          result.raw.headers,
        )
      } else {
        const payload = result?.body ?? result
        sendJson(
          response,
          status,
          { requestId, ...payload },
          requestId,
        )
      }
    } catch (error) {
      const status = statusForError(error)
      const json = toErrorJson(error)
      if (status >= 500) {
        process.stderr.write(
          `[awa] ${requestId} ${request.method} ${path}: ${json.message}\n`,
        )
      }
      sendJson(
        response,
        status,
        { ok: false, requestId, error: json },
        requestId,
      )
    }
  }
}

/** Initialize stores and listen. Port 0 picks a free port (used by tests). */
export async function startServer({
  port = 8899,
  host = '127.0.0.1',
  dataDir,
  startedAt = Date.now(),
} = {}) {
  if (!dataDir) throw new Error('dataDir is required')
  const store = new SettingsStore({ dataDir })
  await store.load()
  const jobs = new JobManager({ store, dataDir })
  await jobs.load()
  const videoStore = new VideoStore({ dataDir })
  await videoStore.load()
  const handler = createHandler({ store, jobs, startedAt, videoStore })
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const url = `http://${host}:${address.port}`
  return {
    server,
    store,
    jobs,
    url,
    port: address.port,
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
