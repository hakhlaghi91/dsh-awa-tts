import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { startServer } from '../src/server.js'

const SRT = `1
00:00:00,500 --> 00:00:02,000
سلام، این یک تست است.

2
00:00:02,500 --> 00:00:04,000
جملهٔ دوم برای آزمایش.
`

describe('agent HTTP API', () => {
  let server
  let dataDir
  let base

  const call = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      // binary responses are read separately
    }
    return { status: response.status, headers: response.headers, json, text }
  }

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'awa-api-'))
    server = await startServer({ port: 0, host: '127.0.0.1', dataDir })
    base = server.url
  })

  after(async () => {
    await server?.close()
    await rm(dataDir, { recursive: true, force: true })
  })

  it('describes itself for agents', async () => {
    const index = await call('GET', '/api')
    assert.equal(index.status, 200)
    assert.equal(index.json.ok, true)
    assert.ok(index.json.endpoints.includes('GET|POST /api/jobs'))

    const health = await call('GET', '/api/health')
    assert.equal(health.json.status, 'ok')
    assert.equal(health.json.provider, 'gemini')

    const ui = await call('GET', '/')
    assert.equal(ui.status, 200)
    assert.ok(ui.headers.get('content-type').startsWith('text/html'))
    assert.ok(ui.text.includes('آوا'))

    const script = await call('GET', '/assets/app.js')
    assert.equal(script.status, 200)
    assert.ok(script.headers.get('content-type').startsWith('text/javascript'))

    const style = await call('GET', '/assets/style.css')
    assert.equal(style.status, 200)
    assert.ok(style.headers.get('content-type').startsWith('text/css'))

    const providers = await call('GET', '/api/providers')
    assert.equal(providers.json.models.length, 4)
    assert.equal(providers.json.voices.length, 30)
    assert.equal(providers.json.tones.length, 7)
    assert.equal(providers.json.emotions.length, 26)
    assert.ok(providers.json.models.some((model) => model.id === 'gemini-3.8-flash-tts'))
    assert.ok(providers.json.voices.some((voice) => voice.id === 'Kore' && voice.gender === 'f'))

    const font = await call('GET', '/assets/fonts/Vazirmatn.woff2')
    assert.equal(font.status, 200)
    assert.ok(font.headers.get('content-type').startsWith('font/woff2'))

    const openapi = await call('GET', '/openapi.json')
    assert.equal(openapi.json.document.openapi, '3.1.0')
    assert.ok(openapi.json.document.paths['/api/jobs'])
  })

  it('validates settings and supports mock mode', async () => {
    const invalidName = await call('PATCH', '/api/settings', { nope: 1 })
    assert.equal(invalidName.status, 400)
    assert.equal(invalidName.json.error.code, 'VALIDATION_ERROR')
    assert.ok(invalidName.json.error.details.allowed.includes('model'))

    const invalidValue = await call('PATCH', '/api/settings', {
      targetChunkSeconds: 1,
    })
    assert.equal(invalidValue.status, 400)
    assert.equal(invalidValue.json.error.details.setting, 'targetChunkSeconds')

    const updated = await call('PATCH', '/api/settings', {
      mock: true,
      targetChunkSeconds: 10,
      maxChunkChars: 300,
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.json.settings.mock, true)

    const read = await call('GET', '/api/settings')
    assert.equal(read.json.settings.targetChunkSeconds, 10)
    assert.equal(read.json.defaults.targetChunkSeconds, 240)
  })

  it('analyzes cue emotions in mock mode', async () => {
    const analyzed = await call('POST', '/api/style/analyze', {
      srt: SRT,
      settings: { mock: true },
    })
    assert.equal(analyzed.status, 200)
    assert.equal(analyzed.json.model, 'heuristic')
    assert.equal(analyzed.json.emotions.length, 2)
    assert.ok(analyzed.json.emotions.every((row) => row.emotion))
  })

  it('adds, masks, lists and removes API keys', async () => {
    const secret = 'AIzaTESTKEY1234567890'
    const added = await call('POST', '/api/keys', { key: secret, label: 'test' })
    assert.equal(added.status, 201)
    assert.ok(!JSON.stringify(added.json).includes(secret))
    assert.ok(added.json.key.masked.includes('…'))

    const duplicate = await call('POST', '/api/keys', { key: secret })
    assert.equal(duplicate.status, 400)

    const list = await call('GET', '/api/keys')
    assert.equal(list.json.keys.length, 1)

    const id = list.json.keys[0].id
    const reset = await call('POST', `/api/keys/${id}/reset`)
    assert.equal(reset.json.key.state.status, 'available')

    const removed = await call('DELETE', `/api/keys/${id}`)
    assert.equal(removed.json.removed, id)
    assert.equal((await call('GET', '/api/keys')).json.keys.length, 0)
  })

  it('parses and chunks SRT without creating a job', async () => {
    const parsed = await call('POST', '/api/srt/parse', { srt: SRT })
    assert.equal(parsed.status, 200)
    assert.equal(parsed.json.cueCount, 2)
    assert.equal(parsed.json.durationSeconds, 4)

    const chunked = await call('POST', '/api/srt/chunk', { srt: SRT })
    assert.equal(chunked.status, 200)
    assert.equal(chunked.json.chunkCount, 1)
    assert.equal(chunked.json.chunks[0].cueCount, 2)
  })

  it('rejects malformed SRT with a structured error', async () => {
    const bad = await call('POST', '/api/jobs', { srt: 'not srt at all' })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.ok, false)
    assert.equal(bad.json.error.code, 'SRT_PARSE_ERROR')
    assert.ok(bad.json.requestId)

    const missing = await call('POST', '/api/jobs', {})
    assert.equal(missing.status, 400)
    assert.equal(missing.json.error.code, 'VALIDATION_ERROR')

    const notFound = await call('GET', '/api/jobs/job_doesnotexist')
    assert.equal(notFound.status, 404)
    assert.equal(notFound.json.error.code, 'NOT_FOUND')
  })

  it('runs a job end to end and serves the WAV', async () => {
    const created = await call('POST', '/api/jobs', {
      srt: SRT,
      name: 'api test',
    })
    assert.equal(created.status, 201)
    assert.ok(['queued', 'running'].includes(created.json.job.status))
    assert.equal(created.json.job.input.chunkCount, 1)
    assert.ok(created.json.links.errors.endsWith('/errors'))
    const id = created.json.job.id

    let job
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const polled = await call('GET', `/api/jobs/${id}`)
      job = polled.json.job
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(job.status, 'succeeded', JSON.stringify(job.errors))
    assert.equal(job.progress.percent, 100)
    assert.equal(job.result.durationSeconds, 4)
    assert.equal(job.result.sampleRate, 24000)
    assert.equal(job.result.fileName, 'api-test.wav')

    const errors = await call('GET', `/api/jobs/${id}/errors`)
    assert.equal(errors.json.total, 0)

    const logs = await call('GET', `/api/jobs/${id}/logs`)
    assert.ok(logs.json.total > 0)
    assert.ok(logs.json.logs.some((entry) => entry.message === 'job_succeeded'))

    const audio = await fetch(`${base}/api/jobs/${id}/audio`)
    assert.equal(audio.status, 200)
    assert.equal(audio.headers.get('content-type'), 'audio/wav')
    const bytes = Buffer.from(await audio.arrayBuffer())
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
    assert.equal(bytes.readUInt32LE(40), 4 * 24000 * 2)

    const removed = await call('DELETE', `/api/jobs/${id}`)
    assert.equal(removed.status, 200)
    assert.equal((await call('GET', `/api/jobs/${id}`)).status, 404)
  })

  it('refuses audio download when keepJobAudio is disabled', async () => {
    const created = await call('POST', '/api/jobs', {
      srt: SRT,
      settings: { keepJobAudio: false },
    })
    const id = created.json.job.id
    let job
    for (let attempt = 0; attempt < 100; attempt += 1) {
      job = (await call('GET', `/api/jobs/${id}`)).json.job
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(job.status, 'succeeded')
    assert.equal(job.result.keptOnDisk, false)
    const audio = await call('GET', `/api/jobs/${id}/audio`)
    assert.equal(audio.status, 409)
    assert.equal(audio.json.error.code, 'JOB_NOT_READY')
    await call('DELETE', `/api/jobs/${id}`)
  })

  it('tags emotions per cue and splits chunks by style', async () => {
    const styledSrt = `1
00:00:00,000 --> 00:00:03,000
چرا این اتفاق افتاد؟

2
00:00:03,000 --> 00:00:06,000
این فوق‌العاده است!

3
00:00:06,000 --> 00:00:09,000
دوباره چرا؟`
    const created = await call('POST', '/api/jobs', {
      srt: styledSrt,
      settings: { autoEmotion: true, minStyleChunkSeconds: 0 },
    })
    assert.equal(created.status, 201)
    const id = created.json.job.id
    let job
    for (let attempt = 0; attempt < 100; attempt += 1) {
      job = (await call('GET', `/api/jobs/${id}`)).json.job
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(job.status, 'succeeded', JSON.stringify(job.errors))
    assert.equal(job.emotions.length, 3)
    assert.deepEqual(
      job.emotions.map((row) => row.emotion),
      ['curious', 'excited', 'curious'],
    )
    assert.equal(job.progress.chunksTotal, 3)
    await call('DELETE', `/api/jobs/${id}`)
  })

  it('serves a voice preview in mock mode', async () => {
    const response = await fetch(`${base}/api/voice/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'سلام، این یک نمونه است.' }),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'audio/wav')
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
  })

  it('produces MP3 output when requested', async () => {
    const created = await call('POST', '/api/jobs', {
      srt: SRT,
      settings: { outputFormat: 'mp3' },
    })
    const id = created.json.job.id
    let job
    for (let attempt = 0; attempt < 100; attempt += 1) {
      job = (await call('GET', `/api/jobs/${id}`)).json.job
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(job.status, 'succeeded', JSON.stringify(job.errors))
    assert.equal(job.result.format, 'mp3')
    const audio = await fetch(`${base}/api/jobs/${id}/audio`)
    assert.equal(audio.headers.get('content-type'), 'audio/mpeg')
    const bytes = Buffer.from(await audio.arrayBuffer())
    assert.equal(bytes[0], 0xff)
    await call('DELETE', `/api/jobs/${id}`)
  })

  it('applies manual emotion overrides and splits chunks by them', async () => {
    const styledSrt = `1
00:00:00,000 --> 00:00:03,000
جملهٔ اول.

2
00:00:03,000 --> 00:00:06,000
جملهٔ دوم.

3
00:00:06,000 --> 00:00:09,000
جملهٔ سوم!`
    const created = await call('POST', '/api/jobs', {
      srt: styledSrt,
      settings: { autoEmotion: false, minStyleChunkSeconds: 0 },
      emotionOverrides: { 1: 'calm', 3: 'excited' },
    })
    assert.equal(created.status, 201)
    const id = created.json.job.id
    let job
    for (let attempt = 0; attempt < 100; attempt += 1) {
      job = (await call('GET', `/api/jobs/${id}`)).json.job
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(job.status, 'succeeded', JSON.stringify(job.errors))
    assert.deepEqual(job.emotionOverrides, { 1: 'calm', 3: 'excited' })
    assert.equal(job.progress.chunksTotal, 3)
    assert.deepEqual(
      job.chunks.map((chunk) => chunk.style),
      ['calm', 'neutral', 'excited'],
    )
    await call('DELETE', `/api/jobs/${id}`)
  })

  it('validates language and lists it in the provider catalog', async () => {
    const providers = await call('GET', '/api/providers')
    assert.ok(providers.json.languages.some((language) => language.id === 'fa'))
    const bad = await call('PATCH', '/api/settings', { language: 'xx' })
    assert.equal(bad.status, 400)
    assert.ok(bad.json.error.details.allowed.includes('fa'))
    const good = await call('PATCH', '/api/settings', { language: 'fa' })
    assert.equal(good.json.settings.language, 'fa')
    await call('PATCH', '/api/settings', { language: 'auto' })
  })

  it('returns unknown routes as JSON 404', async () => {
    const response = await call('GET', '/api/nope')
    assert.equal(response.status, 404)
    assert.equal(response.json.error.code, 'NOT_FOUND')
    assert.ok(response.json.requestId)
  })

  it('reports a cancel for a finished job as a conflict', async () => {
    const created = await call('POST', '/api/jobs', { srt: SRT })
    const id = created.json.job.id
    let job
    for (let attempt = 0; attempt < 100; attempt += 1) {
      job = (await call('GET', `/api/jobs/${id}`)).json.job
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const response = await call('POST', `/api/jobs/${id}/cancel`)
    assert.equal(response.status, 409)
    assert.equal(response.json.error.code, 'JOB_NOT_RUNNING')
    await call('DELETE', `/api/jobs/${id}`)
  })
})
