import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { startServer } from '../src/server.js'

const MCP = join(import.meta.dirname, '..', 'mcp', 'server.js')

/** One MCP process, spoken to line by line. */
class McpProcess {
  constructor(child) {
    this.child = child
    this.pending = ''
    this.waiters = []
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      this.pending += chunk
      let index
      while ((index = this.pending.indexOf('\n')) >= 0) {
        const line = this.pending.slice(0, index)
        this.pending = this.pending.slice(index + 1)
        if (!line.trim()) continue
        const message = JSON.parse(line)
        const waiter = this.waiters.find((entry) => entry.id === message.id)
        if (waiter) {
          this.waiters = this.waiters.filter((entry) => entry !== waiter)
          waiter.resolve(message)
        }
      }
    })
  }

  static start(env) {
    const child = spawn(process.execPath, [MCP], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
    return new McpProcess(child)
  }

  request(id, method, params) {
    return new Promise((resolve) => {
      this.waiters.push({ id, resolve })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  stop() {
    this.child.stdin.end()
    this.child.kill()
  }
}

describe('Awa MCP server', () => {
  let server
  let dataDir
  let mcp

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'awa-mcp-'))
    server = await startServer({ port: 0, host: '127.0.0.1', dataDir, quiet: true })
    mcp = McpProcess.start({ AWA_URL: `http://127.0.0.1:${server.port}` })
  })

  after(async () => {
    mcp?.stop()
    await server?.close()
    await rm(dataDir, { recursive: true, force: true })
  })

  it('initialises and lists tools and resources', async () => {
    const init = await mcp.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.equal(init.result.serverInfo.name, 'awa')
    mcp.notify('notifications/initialized')

    const list = await mcp.request(2, 'tools/list')
    const names = list.result.tools.map((tool) => tool.name)
    assert.ok(names.includes('speech_create'))
    assert.ok(names.includes('video_render_hardware'))
    assert.ok(names.includes('subtitles_transcribe'))
    assert.ok(names.includes('subtitles_ass'))
    assert.ok(names.includes('video_compress'))
    assert.ok(names.length >= 30)

    const resources = await mcp.request(3, 'resources/list')
    assert.ok(resources.result.resources.some((resource) => resource.uri === 'awa://openapi'))
  })

  it('calls a tool against the live server', async () => {
    const health = await mcp.request(4, 'tools/call', { name: 'system_health', arguments: {} })
    assert.equal(health.result.isError, undefined)
    const payload = JSON.parse(health.result.content[0].text)
    assert.equal(payload.ok, true)
  })

  it('lists the speech engines through the new tool', async () => {
    const result = await mcp.request(7, 'tools/call', { name: 'subtitles_stt_engines', arguments: {} })
    const payload = JSON.parse(result.result.content[0].text)
    const ids = payload.engines.map((engine) => engine.id)
    for (const id of ['vosk-fa', 'vosk-en', 'faster-whisper', 'whisper-fa']) assert.ok(ids.includes(id))
    assert.ok(Object.keys(payload.styles).length >= 10)
  })

  it('reports tool errors instead of crashing', async () => {
    const missing = await mcp.request(5, 'tools/call', {
      name: 'video_project_get',
      arguments: { projectId: 'vid_missing' },
    })
    assert.equal(missing.result.isError, true)
    assert.match(missing.result.content[0].text, /error/i)

    const unknown = await mcp.request(6, 'tools/call', { name: 'nope', arguments: {} })
    assert.equal(unknown.result.isError, true)
  })
})
