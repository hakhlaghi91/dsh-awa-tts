/**
 * Every tool the Awa MCP server offers.
 *
 * Each entry is a thin, declarative wrapper over one Awa HTTP route: the
 * schema says what the route takes, `run` makes the call. Long operations
 * return a job or task id instead of blocking.
 *
 * @module mcp/tools
 */

const string = (description) => ({ type: 'string', description })
const number = (description) => ({ type: 'number', description })
const integer = (description) => ({ type: 'integer', description })
const boolean = (description) => ({ type: 'boolean', description })
const object = (description) => ({ type: 'object', description, additionalProperties: true })

const JOB_ID = string('Job id, for example job_1a2b3c4d5e6f.')

/** @type {Array<{name: string, title: string, description: string, inputSchema: object, run: Function}>} */
export const tools = [
  /* ---------- speech ---------- */
  {
    name: 'speech_create',
    title: 'Create speech from subtitles',
    description:
      'Queue a text-to-speech job for an SRT. Returns the job immediately; poll speech_status and then speech_download.',
    inputSchema: {
      type: 'object',
      properties: {
        srt: string('The SRT subtitles to speak.'),
        name: string('Optional job name.'),
        settings: object('Optional settings overrides (voice, tone, speed, ...).'),
        emotionOverrides: object('Optional per-cue emotion overrides keyed by cue index.'),
      },
      required: ['srt'],
    },
    run: (client, args) => client.request('POST', '/api/jobs', { body: args }),
  },
  {
    name: 'speech_status',
    title: 'Speech job status',
    description: 'Read one speech job: status, progress, errors and the output audio.',
    inputSchema: { type: 'object', properties: { jobId: JOB_ID }, required: ['jobId'] },
    run: (client, { jobId }) => client.request('GET', `/api/jobs/${encodeURIComponent(jobId)}`),
  },
  {
    name: 'speech_list',
    title: 'List speech jobs',
    description: 'Page through the speech jobs, newest first.',
    inputSchema: {
      type: 'object',
      properties: { offset: integer('Skip this many jobs.'), limit: integer('Page size.') },
    },
    run: (client, args) => client.request('GET', '/api/jobs', { query: args }),
  },
  {
    name: 'speech_cancel',
    title: 'Cancel a speech job',
    description: 'Cancel a queued or running speech job.',
    inputSchema: { type: 'object', properties: { jobId: JOB_ID }, required: ['jobId'] },
    run: (client, { jobId }) => client.request('POST', `/api/jobs/${encodeURIComponent(jobId)}/cancel`),
  },
  {
    name: 'speech_download',
    title: 'Download the speech audio',
    description: 'Save a finished job audio to a local path. Returns the path and byte size.',
    inputSchema: {
      type: 'object',
      properties: { jobId: JOB_ID, path: string('Where to write the audio file.') },
      required: ['jobId', 'path'],
    },
    run: (client, { jobId, path }) =>
      client.download(`/api/jobs/${encodeURIComponent(jobId)}/audio`, path),
  },
  {
    name: 'voice_preview',
    title: 'Preview a voice',
    description: 'Synthesise a short sample with the given settings. Returns base64 audio or saves it to a path.',
    inputSchema: {
      type: 'object',
      properties: {
        text: string('Up to 300 characters to speak.'),
        settings: object('Voice settings to preview.'),
        path: string('Optional file path to write the sample to.'),
      },
    },
    run: async (client, { text, settings, path }) => {
      const result = await client.request('POST', '/api/voice/preview', {
        body: { text, settings },
      })
      if (path && result.audio) {
        const { writeFile, mkdir } = await import('node:fs/promises')
        const { dirname } = await import('node:path')
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, Buffer.from(result.audio, 'base64'))
        return { ...result, audio: undefined, savedTo: path }
      }
      return result
    },
  },
  {
    name: 'models_list',
    title: 'List TTS models and voices',
    description: 'The models and voices the server knows, optionally from the DSH provider source.',
    inputSchema: { type: 'object', properties: { source: string('Set to "dsh" for DSH models.') } },
    run: (client, { source }) => client.request('GET', '/api/models', { query: { source } }),
  },
  {
    name: 'providers_list',
    title: 'List TTS providers',
    description: 'The configured speech providers and their availability.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/api/providers'),
  },

  /* ---------- subtitles ---------- */
  {
    name: 'subtitles_extract',
    title: 'Extract subtitles from a video URL',
    description:
      'Download the subtitles of a YouTube (or other yt-dlp) URL. Uses stored cookies when the server has them.',
    inputSchema: {
      type: 'object',
      properties: {
        url: string('The video URL.'),
        method: string('auto, yt-dlp, youtube-transcript-api or a provider name.'),
        language: string('Preferred language code.'),
        settings: object('Optional settings overrides.'),
      },
      required: ['url'],
    },
    run: (client, args) => client.request('POST', '/api/subtitles/extract', { body: args }),
  },
  {
    name: 'subtitles_translate',
    title: 'Translate subtitles',
    description: 'Translate an SRT (to Persian by default) with the configured model.',
    inputSchema: {
      type: 'object',
      properties: {
        srt: string('The source SRT.'),
        target: string('Target language, Persian by default.'),
        settings: object('Optional settings overrides.'),
      },
      required: ['srt'],
    },
    run: (client, args) => client.request('POST', '/api/translate', { body: args }),
  },
  {
    name: 'subtitles_transcribe',
    title: 'Transcribe speech to subtitles',
    description:
      'Run on-device speech to text over a project media file or a video URL. Engines: vosk-fa (fastest), vosk-en, faster-whisper (multilingual) or whisper-fa (most accurate Persian). Returns SRT, ASS and the cue count; with a projectId it can also save them.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project whose media is transcribed (optional when url is given).'),
        url: string('Video URL to download audio from (optional when projectId is given).'),
        engine: {
          type: 'string',
          enum: ['vosk-fa', 'vosk-en', 'faster-whisper', 'whisper-fa'],
          description: 'Speech to text engine.',
        },
        language: string('Language hint for multilingual engines.'),
        style: string('Caption style for the ASS output (see subtitles_stt_engines).'),
        save: boolean('Save the SRT and ASS into the project (default true).'),
        maxSeconds: number('Split cues longer than this many seconds (default 6, 0 disables).'),
        maxChars: integer('Split cues longer than this many characters (default 84, 0 disables).'),
        width: integer('Script width for the ASS (default 1080).'),
        height: integer('Script height for the ASS (default 1920).'),
        fontScale: number('Caption size as a fraction of the short side (default 0.055).'),
        fontSize: integer('Exact caption size in pixels (overrides fontScale).'),
        padding: integer('Horizontal side padding in pixels (default 40).'),
        lineHeight: number('Row pitch as a multiple of the font size (default 1.35).'),
        background: string('Caption box colour as #RRGGBB (empty for no box).'),
        backgroundOpacity: number('Caption box opacity from 0 to 1 (default 0.6).'),
      },
    },
    run: (client, args) => client.request('POST', '/api/subtitles/transcribe', { body: args }),
  },
  {
    name: 'subtitles_resegment',
    title: 'Re-cut subtitles',
    description:
      'Split long subtitle cues at word boundaries (default: 6 seconds or 84 characters). Works on any SRT, not only on transcribed ones.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project whose subtitles are re-cut (optional when srt is given).'),
        srt: string('SRT text to re-cut.'),
        maxSeconds: number('Longest cue in seconds (0 disables, default 6).'),
        maxChars: integer('Longest cue in characters (0 disables, default 84).'),
      },
    },
    run: (client, args) => client.request('POST', '/api/subtitles/resegment', { body: args }),
  },
  {
    name: 'subtitles_ass',
    title: 'Style subtitles as ASS',
    description:
      'Turn SRT (or a project subtitle file) into styled ASS with a caption animation: classic, highlight, words, karaoke, bounce, zoom, rainbow, typewriter, pop, fade, slide, shake, box, flash or subtle. Supports exact font size, padding, row height, box colour/opacity and cue length limits; the highlight style follows STT word timings.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project whose subtitles are styled (optional when srt is given).'),
        srt: string('SRT text to style.'),
        style: string('Caption style id.'),
        width: integer('Script width (default 1080).'),
        height: integer('Script height (default 1920).'),
        fontScale: number('Caption size as a fraction of the short side (default 0.055).'),
        fontSize: integer('Exact caption size in pixels (overrides fontScale).'),
        padding: integer('Horizontal side padding in pixels (default 40).'),
        lineHeight: number('Row pitch as a multiple of the font size (default 1.35).'),
        background: string('Caption box colour as #RRGGBB (empty for no box).'),
        backgroundOpacity: number('Caption box opacity from 0 to 1 (default 0.6).'),
        maxSeconds: number('Longest cue in seconds (0 disables; style limits apply only when omitted).'),
        maxChars: integer('Longest cue in characters (0 disables; style limits apply only when omitted).'),
        bidi: {
          type: 'string',
          enum: ['visual', 'logical'],
          description: 'visual for renderers without bidi, logical for players that apply it.',
        },
      },
    },
    run: (client, args) => client.request('POST', '/api/subtitles/ass', { body: args }),
  },
  {
    name: 'subtitles_stt_engines',
    title: 'List speech engines and caption styles',
    description: 'The STT engines installed on this device with their language, and every caption style.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/api/subtitles/stt-engines'),
  },
  {
    name: 'video_compress',
    title: 'Compress a render',
    description:
      'Re-encode a project render with AV1 (smallest) or VP9 (most compatible) as a background task. Returns a task id for video_task_status.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project id.'),
        file: string('Render file name (defaults to the latest render).'),
        codec: { type: 'string', enum: ['av1', 'vp9'], description: 'Target codec.' },
        crf: integer('Quality 18..60; lower is better and bigger.'),
      },
      required: ['projectId'],
    },
    run: (client, { projectId, ...body }) =>
      client.request('POST', `/api/video/projects/${encodeURIComponent(projectId)}/compress`, { body }),
  },
  {
    name: 'srt_parse',
    title: 'Parse an SRT',
    description: 'Validate and normalise an SRT into cues.',
    inputSchema: { type: 'object', properties: { srt: string('The SRT text.') }, required: ['srt'] },
    run: (client, args) => client.request('POST', '/api/srt/parse', { body: args }),
  },
  {
    name: 'srt_chunk',
    title: 'Chunk an SRT',
    description: 'Split an SRT into chunks for translation or speech.',
    inputSchema: {
      type: 'object',
      properties: { srt: string('The SRT text.'), maxChars: integer('Maximum characters per chunk.') },
      required: ['srt'],
    },
    run: (client, args) => client.request('POST', '/api/srt/chunk', { body: args }),
  },

  /* ---------- video projects ---------- */
  {
    name: 'video_projects_list',
    title: 'List video projects',
    description: 'Every video project with its media and draft state.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/api/video/projects'),
  },
  {
    name: 'video_project_create',
    title: 'Create a video project',
    description: 'Make a new empty video project.',
    inputSchema: { type: 'object', properties: { name: string('Project name.') } },
    run: (client, args) => client.request('POST', '/api/video/projects', { body: args }),
  },
  {
    name: 'video_project_get',
    title: 'Read a video project',
    description: 'One project with media, draft steps, renders and history.',
    inputSchema: { type: 'object', properties: { projectId: string('Project id.') }, required: ['projectId'] },
    run: (client, { projectId }) => client.request('GET', `/api/video/projects/${encodeURIComponent(projectId)}`),
  },
  {
    name: 'video_project_delete',
    title: 'Delete a video project',
    description: 'Delete a project and everything stored with it.',
    inputSchema: { type: 'object', properties: { projectId: string('Project id.') }, required: ['projectId'] },
    run: (client, { projectId }) =>
      client.request('DELETE', `/api/video/projects/${encodeURIComponent(projectId)}`),
  },
  {
    name: 'video_upload_media',
    title: 'Upload project media',
    description:
      'Upload a local file as the project video, audio or subtitles. Video and audio are probed; invalid files are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project id.'),
        kind: { type: 'string', enum: ['video', 'audio', 'subtitles'], description: 'Which slot to fill.' },
        path: string('Local file path to upload.'),
        filename: string('Name to store it under (defaults to the file name).'),
      },
      required: ['projectId', 'kind', 'path'],
    },
    run: (client, { projectId, kind, path, filename }) =>
      client.upload(`/api/video/projects/${encodeURIComponent(projectId)}/media/${kind}`, path, {
        query: { filename: filename ?? path.split('/').pop() },
      }),
  },
  {
    name: 'video_save_subtitles',
    title: 'Save subtitles into a project',
    description: 'Store SRT text as the project subtitles.',
    inputSchema: {
      type: 'object',
      properties: { projectId: string('Project id.'), srt: string('The SRT text.') },
      required: ['projectId', 'srt'],
    },
    run: (client, { projectId, srt }) =>
      client.request('POST', `/api/video/projects/${encodeURIComponent(projectId)}/subtitles`, {
        body: { srt },
      }),
  },
  {
    name: 'video_draft_build',
    title: 'Build the CapCut draft',
    description:
      'Build (or reuse) the capcut draft from the project video, audio and subtitles with capcut-cli.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project id.'),
        originalVolume: number('Original video volume, 0 to 1.'),
        audioStart: number('Where the dub audio starts, in seconds.'),
      },
      required: ['projectId'],
    },
    run: (client, { projectId, ...body }) =>
      client.request('POST', `/api/video/projects/${encodeURIComponent(projectId)}/draft`, { body }),
  },
  {
    name: 'video_draft_read',
    title: 'Read the draft timeline',
    description: 'The draft tracks and segments as capcut-cli reports them.',
    inputSchema: { type: 'object', properties: { projectId: string('Project id.') }, required: ['projectId'] },
    run: (client, { projectId }) =>
      client.request('GET', `/api/video/projects/${encodeURIComponent(projectId)}/draft`),
  },
  {
    name: 'video_draft_command',
    title: 'Run one capcut-cli command',
    description:
      'Run one whitelisted draft command, for example ["shift", "<segment id>", "+2s"]. video_actions_list shows the named actions; the allowed commands come from the server error when refused.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project id.'),
        args: { type: 'array', items: { type: 'string' }, description: 'Command and arguments, for example ["trim", "<id>", "0", "4.5"].' },
      },
      required: ['projectId', 'args'],
    },
    run: (client, { projectId, args }) =>
      client.request('POST', `/api/video/projects/${encodeURIComponent(projectId)}/draft/command`, {
        body: { args },
      }),
  },
  {
    name: 'video_actions_list',
    title: 'List named video actions',
    description: 'Every named action with its description and parameters (text, effects, keyframes, exports, ...).',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/api/video/actions'),
  },
  {
    name: 'video_action',
    title: 'Run a named video action',
    description:
      'Run one named action on a project, for example add-text or export-ass. Extra fields are passed to the action as its parameters.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project id.'),
        action: string('Action name from video_actions_list.'),
        params: object('Action parameters.'),
      },
      required: ['projectId', 'action'],
    },
    run: (client, { projectId, action, params }) =>
      client.request('POST', `/api/video/projects/${encodeURIComponent(projectId)}/action`, {
        body: { action, ...(params ?? {}) },
      }),
  },
  {
    name: 'video_render_hardware',
    title: 'Render with the Android hardware encoder',
    description:
      'Start a background render that encodes with MediaCodec in the Awa HW Encoder app and muxes the audio. Returns a task id; poll video_task_status.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: string('Project id.'),
        token: string('Token shown by the encoder app (omit when it announced itself).'),
        quality: { type: 'integer', enum: [480, 720, 1080, 1440, 2160], description: 'Target height.' },
        codec: { type: 'string', enum: ['h264', 'hevc'], description: 'Video codec.' },
        bitrate: integer('Bitrate in bits per second.'),
        fps: integer('Frame rate.'),
        burnSubtitles: boolean('Burn the project subtitles into the video (default true).'),
        input: {
          type: 'string',
          enum: ['file', 'frames'],
          description: 'file (default here) sends the rendered file once; frames streams every raw frame.',
        },
      },
      required: ['projectId'],
    },
    run: (client, { projectId, ...body }) =>
      client.request('POST', `/api/video/projects/${encodeURIComponent(projectId)}/render-hardware`, {
        body: { input: 'file', ...body },
      }),
  },
  {
    name: 'video_task_status',
    title: 'Read a video task',
    description: 'Status, log lines and result of a long video task (import, hardware render).',
    inputSchema: { type: 'object', properties: { taskId: string('Task id.') }, required: ['taskId'] },
    run: (client, { taskId }) => client.request('GET', `/api/video/tasks/${encodeURIComponent(taskId)}`),
  },
  {
    name: 'video_hw_encoder',
    title: 'Hardware encoder availability',
    description: 'Whether the Android encoder app announced itself and on which port.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/api/video/hw-encoder'),
  },

  /* ---------- system ---------- */
  {
    name: 'system_health',
    title: 'Server health',
    description: 'Version, uptime and queue summary of the Awa server.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/api/health'),
  },
  {
    name: 'settings_get',
    title: 'Read settings',
    description: 'The current settings together with their defaults.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/api/settings'),
  },
  {
    name: 'settings_update',
    title: 'Update settings',
    description: 'Patch the settings (only the fields you pass change).',
    inputSchema: {
      type: 'object',
      properties: { patch: object('Settings fields to change.') },
      required: ['patch'],
    },
    run: (client, { patch }) => client.request('PATCH', '/api/settings', { body: patch }),
  },
  {
    name: 'keys_status',
    title: 'API keys status',
    description: 'The rotating provider keys and their availability.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/api/keys'),
  },
  {
    name: 'openapi_spec',
    title: 'OpenAPI specification',
    description: 'The complete OpenAPI document of the Awa HTTP API.',
    inputSchema: { type: 'object', properties: {} },
    run: (client) => client.request('GET', '/openapi.json'),
  },
]

/** Tool lookup by name. */
export const toolByName = new Map(tools.map((tool) => [tool.name, tool]))

/** The tools as MCP listings (no handlers). */
export function toolListings() {
  return tools.map(({ name, title, description, inputSchema }) => ({
    name,
    title,
    description,
    inputSchema,
  }))
}
