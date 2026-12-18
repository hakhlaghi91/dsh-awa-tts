import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { startServer } from '../src/server.js'

const exec = promisify(execFile)
const SRT = `1
00:00:00,500 --> 00:00:02,000
سلام، این یک تست است.

2
00:00:02,500 --> 00:00:04,000
جملهٔ دوم برای آزمایش.
`

const hasFfmpeg = async () => {
  try {
    await exec('ffmpeg', ['-version'])
    return true
  } catch {
    return false
  }
}

describe('video project API', () => {
  let server
  let dataDir
  let workDir
  let base
  let projectId
  let ffmpeg = false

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

  const upload = async (path, file, contentType) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: await readFile(file),
    })
    return { status: response.status, json: await response.json() }
  }

  before(async () => {
    ffmpeg = await hasFfmpeg()
    dataDir = await mkdtemp(join(tmpdir(), 'awa-video-'))
    workDir = await mkdtemp(join(tmpdir(), 'awa-video-work-'))
    server = await startServer({ port: 0, host: '127.0.0.1', dataDir })
    base = server.url
    const created = await call('POST', '/api/video/projects', { name: 'test project' })
    projectId = created.json.project.id
  })

  after(async () => {
    await server?.close()
    await rm(dataDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  })

  it('reports the toolchain', async () => {
    const response = await call('GET', '/api/video/system')
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(typeof response.json.tools.capcut.available, 'boolean')
    assert.equal(typeof response.json.tools.ffmpeg.available, 'boolean')
  })

  it('creates, lists and reads a project', async () => {
    const list = await call('GET', '/api/video/projects')
    assert.ok(list.json.projects.some((project) => project.id === projectId))
    const one = await call('GET', `/api/video/projects/${projectId}`)
    assert.equal(one.json.project.name, 'test project')
    const missing = await call('GET', '/api/video/projects/nope')
    assert.equal(missing.status, 404)
  })

  it('stores subtitles as JSON and from an upload', async () => {
    const saved = await call('POST', `/api/video/projects/${projectId}/subtitles`, { srt: SRT })
    assert.equal(saved.status, 200)
    assert.ok(saved.json.project.media.subtitles)

    const fetched = await fetch(`${base}/api/video/projects/${projectId}/media/subtitles`)
    assert.equal(fetched.status, 200)
    assert.equal(await fetched.text(), SRT)

    const empty = await call('POST', `/api/video/projects/${projectId}/subtitles`, { srt: '' })
    assert.equal(empty.status, 400)
  })

  it('streams media with Range support', async () => {
    const response = await fetch(`${base}/api/video/projects/${projectId}/media/subtitles`, {
      headers: { range: 'bytes=0-9' },
    })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range')?.startsWith('bytes 0-9/'), true)
    assert.equal((await response.text()).length, 10)
  })

  it('builds a CapCut draft from uploaded media', async (t) => {
    if (!ffmpeg) return t.skip('ffmpeg is not installed')
      const videoPath = join(workDir, 'sample.mp4')
      await exec('ffmpeg', [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest', videoPath,
      ])
      const uploaded = await upload(
        `/api/video/projects/${projectId}/media/video?filename=sample.mp4`,
        videoPath,
        'video/mp4',
      )
      assert.equal(uploaded.status, 200)
      assert.ok(uploaded.json.project.media.video.url)

      const audioPath = join(workDir, 'tone.wav')
      await exec('ffmpeg', [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1',
        audioPath,
      ])
      await upload(
        `/api/video/projects/${projectId}/media/audio?filename=tone.wav`,
        audioPath,
        'audio/wav',
      )

      const built = await call('POST', `/api/video/projects/${projectId}/draft`, {
        muteOriginal: true,
      })
      assert.equal(built.status, 200, built.text)
      assert.ok(built.json.draft.path)

      const draft = await call('GET', `/api/video/projects/${projectId}/draft`)
      const segments = draft.json.segments?.segments ?? draft.json.segments ?? []
      assert.ok(segments.some((segment) => segment.type === 'video'))
      assert.ok(segments.some((segment) => segment.type === 'audio'))
      assert.ok(segments.some((segment) => segment.type === 'text'))
      const videoSegment = segments.find((segment) => segment.type === 'video')
      assert.equal(videoSegment.volume, 0, 'the original audio is muted')
    },
  )

  it('muxes browser-encoded H.264 with the project audio', async (t) => {
    if (!ffmpeg) return t.skip('ffmpeg is not installed')
      const h264Path = join(workDir, 'encoded.h264')
      await exec('ffmpeg', [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=1',
        '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-f', 'h264', h264Path,
      ])
      const response = await fetch(`${base}/api/video/projects/${projectId}/render?fps=10`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: await readFile(h264Path),
      })
      const json = await response.json()
      assert.equal(response.status, 200, JSON.stringify(json))
      assert.ok(json.render.bytes > 0)
      assert.ok(json.render.url)

      const media = await fetch(`${base}${json.render.url}`)
      assert.equal(media.status, 200)
      const bytes = new Uint8Array(await media.arrayBuffer())
      assert.equal(String.fromCharCode(...bytes.slice(4, 8)), 'ftyp')
    },
  )

  it('stores extra assets and places them on the timeline', async (t) => {
    if (!ffmpeg) return t.skip('ffmpeg is not installed')
    const musicPath = join(workDir, 'music.wav')
    await exec('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=2', musicPath])
    const uploaded = await upload(
      `/api/video/projects/${projectId}/assets/audio?filename=music.wav`,
      musicPath,
      'audio/wav',
    )
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json))
    const assetId = uploaded.json.asset.id
    assert.ok(assetId)

    const served = await fetch(`${base}/api/video/projects/${projectId}/assets/${assetId}`)
    assert.equal(served.status, 200)

    const built = await call('POST', `/api/video/projects/${projectId}/draft`, {})
    assert.equal(built.status, 200, built.text)
    const placed = await call('POST', `/api/video/projects/${projectId}/action`, {
      action: 'add-asset',
      assetId,
      start: 0,
    })
    assert.equal(placed.status, 200, placed.text)

    const draft = await call('GET', `/api/video/projects/${projectId}/draft`)
    const tracks = draft.json.tracks?.tracks ?? draft.json.tracks ?? []
    assert.ok(tracks.some((track) => track.type === 'audio'))

    const removed = await call('DELETE', `/api/video/projects/${projectId}/assets/${assetId}`)
    assert.equal(removed.status, 200)
    const after = await call('GET', `/api/video/projects/${projectId}`)
    assert.equal((after.json.project.assets ?? []).length, 0)
  })

  it('lists the shared actions and rejects unknown ones', async () => {
    const list = await call('GET', '/api/video/actions')
    assert.equal(list.status, 200)
    const names = list.json.actions.map((action) => action.name)
    for (const expected of ['add-text', 'undo', 'redo', 'zip-draft', 'export-ass', 'soft-subtitles']) {
      assert.ok(names.includes(expected), `${expected} is listed`)
    }
    const bad = await call('POST', `/api/video/projects/${projectId}/action`, { action: 'nope' })
    assert.equal(bad.status, 400)
  })

  it('runs actions with undo and redo history', async (t) => {
    if (!ffmpeg) return t.skip('ffmpeg is not installed')
    const built = await call('POST', `/api/video/projects/${projectId}/draft`, {})
    assert.equal(built.status, 200, built.text)

    const added = await call('POST', `/api/video/projects/${projectId}/action`, {
      action: 'add-text',
      start: 0.5,
      duration: 1,
      text: 'متن آزمایشی',
    })
    assert.equal(added.status, 200, added.text)
    assert.equal(added.json.result.segment_id.length > 0, true)

    const countSegments = async () => {
      const response = await call('GET', `/api/video/projects/${projectId}/draft`)
      const rows = response.json.segments?.segments ?? response.json.segments ?? []
      return rows.length
    }
    const countBefore = await countSegments()

    const undone = await call('POST', `/api/video/projects/${projectId}/action`, { action: 'undo' })
    assert.equal(undone.status, 200, undone.text)
    assert.equal(await countSegments(), countBefore - 1)

    const redone = await call('POST', `/api/video/projects/${projectId}/action`, { action: 'redo' })
    assert.equal(redone.status, 200, redone.text)
    assert.equal(await countSegments(), countBefore)
  })

  it('exports the draft as ass and zip for download', async (t) => {
    if (!ffmpeg) return t.skip('ffmpeg is not installed')
    const ass = await call('POST', `/api/video/projects/${projectId}/action`, { action: 'export-ass' })
    assert.equal(ass.status, 200, ass.text)
    const assFile = await fetch(`${base}${ass.json.result.url}`)
    assert.equal(assFile.status, 200)
    assert.ok((await assFile.text()).includes('[Script Info]'))

    const zip = await call('POST', `/api/video/projects/${projectId}/action`, { action: 'zip-draft' })
    assert.equal(zip.status, 200, zip.text)
    const zipFile = await fetch(`${base}${zip.json.result.url}`)
    assert.equal(zipFile.status, 200)
    const bytes = new Uint8Array(await zipFile.arrayBuffer())
    assert.equal(String.fromCharCode(bytes[0], bytes[1]), 'PK')
  })

  it('validates YouTube input before calling yt-dlp', async () => {
    const bad = await call('POST', '/api/video/youtube/formats', { url: 'https://example.com/x' })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'VALIDATION_ERROR')
  })

  it('stores and clears YouTube cookies', async () => {
    const empty = await call('GET', '/api/video/youtube/cookies')
    assert.equal(empty.json.present, false)

    const bad = await call('POST', '/api/video/youtube/cookies', { text: 'hello' })
    assert.equal(bad.status, 400)

    const cookies = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tTEST\t1\n'
    const saved = await call('POST', '/api/video/youtube/cookies', { text: cookies })
    assert.equal(saved.json.present, true)

    const status = await call('GET', '/api/video/youtube/cookies')
    assert.equal(status.json.present, true)
    assert.ok(status.json.bytes > 0)

    const cleared = await call('DELETE', '/api/video/youtube/cookies')
    assert.equal(cleared.json.present, false)
    const after = await call('GET', '/api/video/youtube/cookies')
    assert.equal(after.json.present, false)
  })

  it('rejects unsupported draft commands', async () => {
    const response = await call('POST', `/api/video/projects/${projectId}/draft/command`, {
      args: ['rm', '-rf', '/'],
    })
    assert.equal(response.status, 400)
  })

  it('removes the project and its files', async () => {
    const removed = await call('DELETE', `/api/video/projects/${projectId}`)
    assert.equal(removed.status, 200)
    const gone = await call('GET', `/api/video/projects/${projectId}`)
    assert.equal(gone.status, 404)
  })
})
