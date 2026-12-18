const json = (schema) => ({ 'application/json': { schema } })

const errorResponse = {
  description: 'Structured error',
  content: json({ $ref: '#/components/schemas/Error' }),
}

const ok = (description, schema) => ({
  description,
  content: json(schema ?? { type: 'object' }),
})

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
