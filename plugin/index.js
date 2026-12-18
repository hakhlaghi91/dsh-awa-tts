/**
 * Host half of dsh-awa-tts.
 *
 * Supervises the local Awa TTS server (a Node HTTP service in
 * /root/projects/awa-tts) so every DSH session can turn SRT subtitles into
 * speech while the plugin is enabled:
 *
 * - the enabled bundle starts the server and disabling it stops the child;
 * - a settings card in the Plugins page drives it through `/awa/api`;
 * - the `awa_server` tool lets any agent read status, start, stop or restart it.
 *
 * Nothing is installed here: the project is expected at AWA_PROJECT_DIR
 * (default /root/projects/awa-tts). A server started outside this plugin is
 * detected and reported as external, and is never stopped by it.
 *
 * @module dsh-awa-tts
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Same-origin route the settings card uses. */
const API_PATH = '/awa/api'
/** Log lines kept in memory. */
const LOG_LIMIT = 300

const pluginDir = dirname(fileURLToPath(import.meta.url))
const projectDir = () =>
  String(process.env.AWA_PROJECT_DIR ?? '').trim() || resolve(pluginDir, '..')
const port = () => {
  const value = Number(process.env.AWA_PORT)
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : 8899
}
const host = () => String(process.env.AWA_HOST ?? '').trim() || '127.0.0.1'
const dataDir = () =>
  String(process.env.AWA_DATA_DIR ?? '').trim() || join(projectDir(), 'data')
const baseUrl = () => `http://${host()}:${port()}`

const readJson = async (request) => {
  const parts = []
  for await (const part of request) parts.push(part)
  const text = Buffer.concat(parts).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

const send = (response, status, payload) => {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  response.end(body)
}

export function apply(ctx) {
  const state = {
    child: null,
    startedAt: 0,
    logs: [],
    lastExit: null,
  }
  /** Credentials service, when the profile provides one. */
  let credentials = null
  ctx.inject(['credentials'], (child) => {
    credentials = child.credentials
  })

  const PROVIDER_KEY_NAMES = () =>
    String(
      process.env.AWA_DSH_KEY_NAMES ??
        'SUBQ_API_KEY,GOOGLE_API_KEY,ZENPROXY_API_KEY,ROUTER_API_KEY,COARENA_API_KEY,TARKH_API_KEY,GEMINI_API_KEY',
    )
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)

  /**
   * Copy provider keys from DSH's credential store into the child environment.
   * Only names are logged; values are never returned by the plugin API.
   */
  const shareProviderCredentials = async (env) => {
    if (!credentials) return []
    const shared = []
    for (const name of PROVIDER_KEY_NAMES()) {
      if (env[name]) continue
      try {
        const resolved = await credentials.resolve(name)
        if (resolved?.value) {
          env[name] = resolved.value
          shared.push(name)
        }
      } catch {
        // Not configured or not a valid reference: leave it unset.
      }
    }
    return shared
  }

  const pushLog = (line) => {
    state.logs.push({
      at: new Date().toISOString(),
      line: String(line).slice(0, 2000),
    })
    if (state.logs.length > LOG_LIMIT) {
      state.logs.splice(0, state.logs.length - LOG_LIMIT)
    }
  }

  const readHealth = async () => {
    try {
      const response = await fetch(`${baseUrl()}/api/health`, {
        signal: AbortSignal.timeout(1500),
      })
      if (!response.ok) return null
      return await response.json()
    } catch {
      return null
    }
  }

  const status = async () => {
    const health = await readHealth()
    const running = Boolean(state.child) || Boolean(health)
    return {
      ok: true,
      running,
      owned: Boolean(state.child),
      external: !state.child && Boolean(health),
      pid: state.child?.pid ?? null,
      host: host(),
      port: port(),
      baseUrl: baseUrl(),
      projectDir: projectDir(),
      dataDir: dataDir(),
      startedAt: state.startedAt ? new Date(state.startedAt).toISOString() : null,
      uptimeSeconds: state.startedAt
        ? Math.round((Date.now() - state.startedAt) / 1000)
        : 0,
      health: health
        ? {
            status: health.status,
            provider: health.provider,
            jobs: health.jobs,
            keys: health.keys,
          }
        : null,
      lastExit: state.lastExit,
      logs: state.logs.slice(-80),
    }
  }

  const start = async () => {
    if (state.child) return status()
    if (await readHealth()) {
      pushLog(`Awa server already running at ${baseUrl()} (external)`)
      return status()
    }
    const project = projectDir()
    const entry = join(project, 'bin', 'awa.js')
    if (!existsSync(entry)) {
      throw new Error(`awa-tts was not found at ${project} (missing bin/awa.js)`)
    }
    const env = { ...process.env }
    const shared = await shareProviderCredentials(env)
    if (shared.length > 0) {
      pushLog(`provider credentials shared with the server: ${shared.join(', ')}`)
    }
    const child = spawn(
      process.execPath,
      [
        entry,
        'serve',
        '--port',
        String(port()),
        '--host',
        host(),
        '--data-dir',
        dataDir(),
      ],
      {
        cwd: project,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    state.child = child
    state.startedAt = Date.now()
    state.lastExit = null
    const onData = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) pushLog(line)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', (code, signal) => {
      state.lastExit = {
        code,
        signal,
        at: new Date().toISOString(),
      }
      pushLog(`server exited code=${code} signal=${signal ?? 'none'}`)
      if (state.child === child) {
        state.child = null
        state.startedAt = 0
      }
    })
    pushLog(`starting Awa server at ${baseUrl()}`)
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      if (await readHealth()) break
    }
    return status()
  }

  const stop = async () => {
    const child = state.child
    if (!child) {
      const health = await readHealth()
      if (health) pushLog('external Awa server is not owned by this plugin; not stopping it')
      return status()
    }
    await new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
        finish()
      }, 5000)
      child.once('exit', finish)
      try {
        child.kill('SIGTERM')
      } catch {
        finish()
      }
    })
    if (state.child === child) {
      state.child = null
      state.startedAt = 0
    }
    return status()
  }

  const restart = async () => {
    await stop()
    return start()
  }

  const act = async (action) => {
    if (action === 'start') return start()
    if (action === 'stop') return stop()
    if (action === 'restart') return restart()
    if (action === 'status' || action === 'logs' || action === undefined) {
      return status()
    }
    throw new Error(`unknown action "${action}"`)
  }

  const handleApi = async (request, response) => {
    try {
      if (request.method === 'GET') {
        return send(response, 200, await status())
      }
      if (request.method !== 'POST') {
        return send(response, 405, { ok: false, error: 'method not allowed' })
      }
      const body = await readJson(request)
      const result = await act(body.action)
      return send(response, 200, result)
    } catch (error) {
      return send(response, 500, {
        ok: false,
        error: String(error?.message ?? error),
      })
    }
  }

  const summary = (result) => {
    if (!result?.running) {
      return `Awa server is stopped (${result?.baseUrl ?? baseUrl()}).`
    }
    const health = result.health
    const keys = health?.keys
      ? ` · keys ${health.keys.available}/${health.keys.total} available`
      : ''
    const jobs = health?.jobs
      ? ` · jobs ${health.jobs.running} running, ${health.jobs.queued} queued`
      : ''
    const ownership = result.external ? ' (external)' : ''
    return `Awa server is running${ownership} on ${result.baseUrl} (pid ${result.pid ?? 'n/a'})${keys}${jobs}.`
  }

  ctx.effect(
    () => {
      void start().catch((error) =>
        pushLog(`start failed: ${error?.message ?? error}`),
      )
      return () => {
        void stop()
      }
    },
    'awa: server lifecycle',
  )

  ctx.inject(['webServer'], (child) => {
    child.effect(
      () =>
        child.webServer.register({
          kind: 'exact',
          path: API_PATH,
          handler: (request, response) => {
            void handleApi(request, response)
          },
        }),
      'awa: settings API route',
    )
  })

  ctx.inject(['tools'], (child) => {
    child.effect(
      () =>
        child.tools.register({
          name: 'awa_server',
          description:
            'Control the local Awa TTS server that turns SRT subtitles into speech for every session. Actions: status (running state, pid, port, key and job counts, recent logs), start, stop, restart, logs (recent server output).',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              action: {
                type: 'string',
                enum: ['status', 'start', 'stop', 'restart', 'logs'],
                description: 'status | start | stop | restart | logs',
              },
            },
            required: ['action'],
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean' },
                summary: { type: 'string' },
              },
              required: ['ok', 'summary'],
            },
            render: (_args, value) => [{ type: 'text', text: value.summary }],
          },
          async execute(args) {
            try {
              const result = await act(args.action)
              if (args.action === 'logs') {
                const lines = (result.logs ?? []).map((entry) => entry.line)
                return {
                  ok: true,
                  summary: lines.length
                    ? lines.slice(-40).join('\n')
                    : 'No log lines yet.',
                }
              }
              return { ok: true, summary: summary(result) }
            } catch (error) {
              return {
                ok: false,
                summary: `Awa server action failed: ${error?.message ?? error}`,
              }
            }
          },
        }),
      'awa: server tool',
    )
  })
}
