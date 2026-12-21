const json = (schema) => ({ 'application/json': { schema } })

const errorResponse = {
  description: 'Structured error',
  content: json({ $ref: '#/components/schemas/Error' }),
}

const ok = (description, schema) => ({
  description,
  content: json(schema ?? { type: 'object' }),
})

const projectId = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', example: 'vid_1a2b3c4d5e6f' },
}

const jobId = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', example: 'job_1a2b3c4d5e6f' },
}

/** OpenAPI description of the agent-facing HTTP API. */
export function buildOpenApi({ version, url }) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Awa TTS Agent API',
      version,
      description:
        'Agent-first SRT-to-speech pipeline. Submit an SRT, let Gemini TTS render it with rotating API keys, and receive a time-aligned WAV. Every response is JSON (except the audio download) and every failure carries a stable code.',
    },
    servers: [{ url }],
    paths: {
      '/api': {
        get: { summary: 'API index with capabilities', responses: { 200: ok('Endpoint index') } },
      },
      '/openapi.json': {
        get: { summary: 'This document', responses: { 200: ok('OpenAPI document') } },
      },
      '/api/health': {
        get: { summary: 'Server, job and key health', responses: { 200: ok('Health') } },
      },
      '/api/providers': {
        get: { summary: 'Available TTS providers and model/voice/language/tone catalogs', responses: { 200: ok('Providers') } },
      },
      '/api/models': {
        get: {
          summary: 'Discover Gemini TTS and text models (cached)',
          parameters: [
            { name: 'refresh', in: 'query', schema: { type: 'string', enum: ['1'] } },
            { name: 'source', in: 'query', schema: { type: 'string', enum: ['gemini', 'dsh'] } },
          ],
          responses: { 200: ok('Model catalog') },
        },
      },
      '/api/voice/preview': {
        post: {
          summary: 'Synthesize a short voice sample',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              properties: {
                text: { type: 'string' },
                settings: { type: 'object', additionalProperties: true },
              },
            }),
          },
          responses: {
            200: { description: 'WAV sample', content: { 'audio/wav': {} } },
            400: errorResponse,
            429: errorResponse,
            502: errorResponse,
            503: errorResponse,
          },
        },
      },
      '/api/settings': {
        get: { summary: 'Read every setting', responses: { 200: ok('Settings') } },
        patch: {
          summary: 'Update any subset of settings',
          requestBody: {
            required: true,
            content: json({ type: 'object', additionalProperties: true }),
          },
          responses: { 200: ok('Updated settings'), 400: errorResponse },
        },
        delete: { summary: 'Reset settings to defaults', responses: { 200: ok('Defaults') } },
      },
      '/api/subtitles/extract': {
        post: {
          summary: 'Extract SRT subtitles from a YouTube URL',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['url'],
              properties: {
                url: { type: 'string' },
                method: { type: 'string', enum: ['auto', 'transcript', 'yt-dlp'] },
                language: { type: 'string', description: 'Preferred subtitle language; auto keeps the original' },
                settings: { type: 'object', additionalProperties: true },
              },
            }),
          },
          responses: { 200: ok('Extracted SRT and metadata'), 400: errorResponse, 502: errorResponse, 503: errorResponse, 504: errorResponse },
        },
      },
      '/api/subtitles/stt-engines': {
        get: {
          summary: 'Installed STT engines and every caption style',
          responses: { 200: ok('Engines and caption styles') },
        },
      },
      '/api/subtitles/transcribe': {
        post: {
          summary: 'Transcribe speech to SRT and styled ASS',
          description:
            'Runs a local STT engine over project media or a URL. Word timings drive the highlight style. Cue cutting defaults to maxSeconds 6 and maxChars 84; 0 disables a limit.',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              properties: {
                projectId: { type: 'string', description: 'Project whose media is transcribed' },
                url: { type: 'string', description: 'Video URL to transcribe when no projectId is given' },
                engine: { type: 'string', enum: ['vosk-fa', 'vosk-en', 'faster-whisper', 'whisper-fa'] },
                language: { type: 'string' },
                style: { type: 'string', default: 'classic' },
                width: { type: 'integer', default: 1080 },
                height: { type: 'integer', default: 1920 },
                fontScale: { type: 'number', default: 0.055 },
                fontSize: { type: 'integer', description: 'Exact caption size in px; 0 or omitted = auto' },
                padding: { type: 'integer', default: 40, description: 'Side margin in px (wrap width)' },
                lineHeight: { type: 'number', default: 1.35, description: 'Row pitch as a multiple of the font size' },
                background: { type: 'string', description: 'Box colour #RRGGBB; empty = no box' },
                backgroundOpacity: { type: 'number', default: 0.6, minimum: 0, maximum: 1 },
                maxSeconds: { type: 'number', default: 6, description: 'Longest cue in seconds; 0 disables' },
                maxChars: { type: 'integer', default: 84, description: 'Longest cue in characters; 0 disables' },
                save: { type: 'boolean', default: true },
              },
            }),
          },
          responses: { 200: ok('SRT, ASS and metadata'), 400: errorResponse, 404: errorResponse, 502: errorResponse },
        },
      },
      '/api/subtitles/ass': {
        post: {
          summary: 'Restyle SRT or project subtitles into ASS',
          description:
            'When both maxSeconds and maxChars are omitted the style cut limits apply; send either to use your own limits (a missing one counts as 0, 0 disables). lineHeight applies to every style in logical mode.',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              properties: {
                projectId: { type: 'string' },
                srt: { type: 'string' },
                style: { type: 'string', default: 'classic' },
                width: { type: 'integer', default: 1080 },
                height: { type: 'integer', default: 1920 },
                fontScale: { type: 'number', default: 0.055 },
                fontSize: { type: 'integer', description: 'Exact caption size in px; 0 or omitted = auto' },
                padding: { type: 'integer', default: 40, description: 'Side margin in px (wrap width)' },
                lineHeight: { type: 'number', default: 1.35, description: 'Row pitch as a multiple of the font size' },
                background: { type: 'string', description: 'Box colour #RRGGBB; empty = no box' },
                backgroundOpacity: { type: 'number', default: 0.6, minimum: 0, maximum: 1 },
                maxSeconds: { type: 'number', description: 'Longest cue in seconds; 0 disables' },
                maxChars: { type: 'integer', description: 'Longest cue in characters; 0 disables' },
                bidi: { type: 'string', enum: ['logical', 'visual'], default: 'logical' },
              },
            }),
          },
          responses: { 200: ok('ASS and cues'), 400: errorResponse, 404: errorResponse },
        },
      },
      '/api/subtitles/resegment': {
        post: {
          summary: 'Re-cut SRT or project subtitles at word boundaries',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              properties: {
                projectId: { type: 'string' },
                srt: { type: 'string' },
                maxSeconds: { type: 'number', default: 6, description: 'Longest cue in seconds; 0 disables' },
                maxChars: { type: 'integer', default: 84, description: 'Longest cue in characters; 0 disables' },
              },
            }),
          },
          responses: { 200: ok('Re-cut SRT'), 400: errorResponse, 404: errorResponse },
        },
      },
      '/api/translate': {
        post: {
          summary: 'Translate an SRT to Persian, preserving cue timings',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['srt'],
              properties: {
                srt: { type: 'string' },
                method: { type: 'string', enum: ['gemini', 'dsh'] },
                model: { type: 'string' },
                style: { type: 'string', enum: ['colloquial', 'formal'] },
                settings: { type: 'object', additionalProperties: true },
              },
            }),
          },
          responses: { 200: ok('Translated SRT'), 400: errorResponse, 429: errorResponse, 502: errorResponse },
        },
      },
      '/api/dsh/providers': {
        get: {
          summary: 'Providers and models configured in the DSH profile',
          responses: { 200: ok('Provider catalog (no secrets)') },
        },
      },
      '/api/keys': {
        get: { summary: 'List configured API keys (masked)', responses: { 200: ok('Keys') } },
        post: {
          summary: 'Add a Gemini API key',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['key'],
              properties: {
                key: { type: 'string' },
                label: { type: 'string' },
              },
            }),
          },
          responses: { 201: ok('Added key (masked)'), 400: errorResponse },
        },
      },
      '/api/keys/{id}': {
        delete: {
          summary: 'Remove a key',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: ok('Removed'), 404: errorResponse },
        },
      },
      '/api/keys/{id}/reset': {
        post: {
          summary: 'Reset a cooled-down or exhausted key',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: ok('Reset key'), 404: errorResponse },
        },
      },
      '/api/jobs': {
        get: {
          summary: 'List jobs (newest first)',
          parameters: [
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 } },
          ],
          responses: { 200: ok('Job list') },
        },
        post: {
          summary: 'Create a job from SRT text',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['srt'],
              properties: {
                srt: { type: 'string', description: 'SubRip text' },
                name: { type: 'string' },
                settings: {
                  type: 'object',
                  additionalProperties: true,
                  description: 'Per-job settings overrides',
                },
              },
            }),
          },
          responses: { 201: ok('Created job'), 400: errorResponse },
        },
      },
      '/api/jobs/{id}': {
        get: {
          summary: 'Job detail with progress, errors and recent logs',
          parameters: [jobId],
          responses: { 200: ok('Job detail'), 404: errorResponse },
        },
        delete: {
          summary: 'Delete a finished job and its files',
          parameters: [jobId],
          responses: { 200: ok('Deleted'), 404: errorResponse, 400: errorResponse },
        },
      },
      '/api/jobs/{id}/errors': {
        get: {
          summary: 'Every structured error recorded for a job',
          parameters: [jobId],
          responses: { 200: ok('Errors'), 404: errorResponse },
        },
      },
      '/api/jobs/{id}/logs': {
        get: {
          summary: 'Paged job logs, newest page first',
          parameters: [
            jobId,
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 1000 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 } },
          ],
          responses: { 200: ok('Logs'), 404: errorResponse },
        },
      },
      '/api/jobs/{id}/audio': {
        get: {
          summary: 'Download the assembled WAV',
          parameters: [jobId],
          responses: {
            200: { description: 'WAV audio', content: { 'audio/wav': {} } },
            404: errorResponse,
            409: errorResponse,
          },
        },
      },
      '/api/jobs/{id}/cancel': {
        post: {
          summary: 'Cancel a queued or running job',
          parameters: [jobId],
          responses: { 200: ok('Cancellation accepted'), 404: errorResponse, 409: errorResponse },
        },
      },
      '/api/srt/parse': {
        post: {
          summary: 'Parse SRT into cues without creating a job',
          requestBody: { required: true, content: json({ type: 'object', required: ['srt'], properties: { srt: { type: 'string' } } }) },
          responses: { 200: ok('Parsed cues'), 400: errorResponse },
        },
      },
      '/api/srt/chunk': {
        post: {
          summary: 'Preview the TTS chunks for an SRT',
          requestBody: { required: true, content: json({ type: 'object', required: ['srt'], properties: { srt: { type: 'string' }, settings: { type: 'object', additionalProperties: true } } }) },
          responses: { 200: ok('Chunk preview'), 400: errorResponse },
        },
      },
      '/api/style/analyze': {
        post: {
          summary: 'Preview per-cue emotion tags from a text model',
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              properties: {
                srt: { type: 'string' },
                text: { type: 'string', description: 'One cue per line when srt is absent' },
                settings: { type: 'object', additionalProperties: true },
              },
            }),
          },
          responses: {
            200: ok('Emotion tags in cue order'),
            400: errorResponse,
            502: errorResponse,
          },
        },
      },
      '/api/video/system': {
        get: {
          summary: 'Toolchain and limits for the video editor (ffmpeg, ffprobe, yt-dlp, capcut-cli)',
          responses: { 200: ok('Tool availability and upload limits') },
        },
      },
      '/api/video/projects': {
        get: { summary: 'List video projects', responses: { 200: ok('Project summaries') } },
        post: {
          summary: 'Create a video project',
          requestBody: {
            required: true,
            content: json({ type: 'object', properties: { name: { type: 'string' } } }),
          },
          responses: { 200: ok('Created project'), 400: errorResponse },
        },
      },
      '/api/video/projects/{id}': {
        get: {
          summary: 'Read one video project',
          parameters: [projectId],
          responses: { 200: ok('Project'), 404: errorResponse },
        },
        delete: {
          summary: 'Delete a project and its files',
          parameters: [projectId],
          responses: { 200: ok('Removed'), 404: errorResponse },
        },
      },
      '/api/video/projects/{id}/media/{kind}': {
        post: {
          summary: 'Upload media (kind: video | audio | subtitles) as a raw body',
          description:
            'The request body is the file itself. `?filename=` selects the extension. The file is probed before it replaces stored media.',
          parameters: [
            projectId,
            { name: 'kind', in: 'path', required: true, schema: { type: 'string', enum: ['video', 'audio', 'subtitles'] } },
            { name: 'filename', in: 'query', schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
          responses: { 200: ok('Stored project'), 400: errorResponse, 404: errorResponse },
        },
        get: {
          summary: 'Stream stored media with HTTP Range support',
          parameters: [
            projectId,
            { name: 'kind', in: 'path', required: true, schema: { type: 'string', enum: ['video', 'audio', 'subtitles'] } },
          ],
          responses: { 200: { description: 'Media bytes' }, 206: { description: 'Partial content' }, 404: errorResponse },
        },
      },
      '/api/video/projects/{id}/subtitles': {
        post: {
          summary: 'Store subtitle text (SRT or VTT) for the project',
          parameters: [projectId],
          requestBody: {
            required: true,
            content: json({ type: 'object', required: ['srt'], properties: { srt: { type: 'string' } } }),
          },
          responses: { 200: ok('Stored project'), 400: errorResponse },
        },
      },
      '/api/video/youtube/formats': {
        post: {
          summary: 'List downloadable qualities for a YouTube URL',
          requestBody: {
            required: true,
            content: json({ type: 'object', required: ['url'], properties: { url: { type: 'string' } } }),
          },
          responses: { 200: ok('Title, duration and formats'), 400: errorResponse, 502: errorResponse },
        },
      },
      '/api/video/youtube/cookies': {
        get: { summary: 'Cookie file status', responses: { 200: ok('Present, bytes and update time') } },
        post: {
          summary: 'Store a Netscape cookies.txt export for yt-dlp',
          requestBody: {
            required: true,
            content: json({ type: 'object', required: ['text'], properties: { text: { type: 'string' } } }),
          },
          responses: { 200: ok('Stored'), 400: errorResponse },
        },
        delete: { summary: 'Remove the stored cookies', responses: { 200: ok('Removed') } },
      },
      '/api/video/projects/{id}/youtube': {
        post: {
          summary: 'Download a YouTube video into the project as a background task',
          parameters: [projectId],
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['url'],
              properties: {
                url: { type: 'string' },
                formatId: { type: 'string', description: 'A format id from /api/video/youtube/formats' },
              },
            }),
          },
          responses: { 200: ok('Task id'), 400: errorResponse, 404: errorResponse },
        },
      },
      '/api/video/tasks/{id}': {
        get: {
          summary: 'Task status and log',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: ok('Task'), 404: errorResponse },
        },
      },
      '/api/video/projects/{id}/draft': {
        post: {
          summary: 'Build or reuse the CapCut draft from the project media',
          description:
            'The draft is rebuilt only when the inputs change; otherwise the existing one is returned with reused=true.',
          parameters: [projectId],
          requestBody: {
            required: false,
            content: json({
              type: 'object',
              properties: {
                originalVolume: { type: 'number', minimum: 0, maximum: 1, description: 'Level of the original video audio; 0 mutes it' },
                audioStart: { type: 'number' },
                subtitles: { type: 'boolean' },
              },
            }),
          },
          responses: { 200: ok('Draft path and steps'), 400: errorResponse, 404: errorResponse },
        },
        get: {
          summary: 'Draft info, tracks and segments',
          parameters: [projectId],
          responses: { 200: ok('Draft timeline'), 404: errorResponse },
        },
      },
      '/api/video/projects/{id}/draft/command': {
        post: {
          summary: 'Run one whitelisted capcut-cli command on the draft',
          parameters: [projectId],
          requestBody: {
            required: true,
            content: json({
              type: 'object',
              required: ['args'],
              properties: { args: { type: 'array', items: { type: 'string' }, example: ['speed', '<segment-id>', '1.25'] } },
            }),
          },
          responses: { 200: ok('Command result'), 400: errorResponse, 404: errorResponse },
        },
      },
      '/api/video/enums/{category}': {
        get: {
          summary: 'List capcut-cli enum slugs (transitions, masks, filters, fonts, ...)',
          parameters: [
            { name: 'category', in: 'path', required: true, schema: { type: 'string', example: 'transitions' } },
          ],
          responses: { 200: ok('Enum items'), 400: errorResponse },
        },
      },
      '/api/video/projects/{id}/render': {
        post: {
          summary: 'Mux browser-encoded H.264 with the project audio into an MP4',
          description:
            'The body is raw Annex-B H.264 (what WebCodecs VideoEncoder produces). Video is stream-copied; only the audio is encoded.',
          parameters: [
            projectId,
            { name: 'fps', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 120, default: 30 } },
          ],
          requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
          responses: { 200: ok('Render metadata'), 404: errorResponse },
        },
      },
      '/api/video/projects/{id}/renders/{file}': {
        get: {
          summary: 'Download a rendered MP4',
          parameters: [
            projectId,
            { name: 'file', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { 200: { description: 'MP4 bytes' }, 404: errorResponse },
        },
      },
    },
    components: {
      schemas: {
        Error: {
          type: 'object',
          required: ['ok', 'requestId', 'error'],
          properties: {
            ok: { const: false },
            requestId: { type: 'string' },
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', example: 'SRT_PARSE_ERROR' },
                message: { type: 'string' },
                details: { type: 'object', additionalProperties: true },
              },
            },
          },
        },
      },
    },
  }
}
