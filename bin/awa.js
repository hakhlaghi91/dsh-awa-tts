#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { startServer } from '../src/server.js'

const parseArgs = (argv) => {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const name = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        if (flags[name] !== undefined) {
          flags[name] = [].concat(flags[name], next)
        } else {
          flags[name] = next
        }
        i += 1
      } else {
        flags[name] = true
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

const baseUrl = () =>
  (process.env.AWA_URL || 'http://127.0.0.1:8899').replace(/\/+$/, '')

const print = (value) => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

const request = async (method, path, body) => {
  const response = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = { ok: false, error: { code: 'INVALID_RESPONSE', message: text.slice(0, 500) } }
  }
  if (!response.ok) {
    print(json)
    process.exitCode = 1
  }
  return json
}

const parseSetting = (text) => {
  const index = text.indexOf('=')
  if (index < 1) {
    throw new Error(`Expected name=value, received "${text}"`)
  }
  const name = text.slice(0, index)
  const raw = text.slice(index + 1)
  if (raw === 'true') return [name, true]
  if (raw === 'false') return [name, false]
  if (raw === 'null') return [name, null]
  const number = Number(raw)
  if (raw.trim() !== '' && Number.isFinite(number)) return [name, number]
  return [name, raw]
}

const settingsFromFlags = (flags) => {
  const values = flags.setting === undefined ? [] : [].concat(flags.setting)
  return Object.fromEntries(values.map(parseSetting))
}

const readSrt = async (flags) => {
  if (typeof flags.file === 'string') return readFile(flags.file, 'utf8')
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

const waitForJob = async (id) => {
  for (;;) {
    const response = await request('GET', `/api/jobs/${id}`)
    const job = response.job
    if (['succeeded', 'failed', 'cancelled'].includes(job?.status)) return response
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

const commandServe = async (flags) => {
  const started = await startServer({
    port: Number(flags.port ?? process.env.AWA_PORT ?? 8899),
    host: flags.host ?? process.env.AWA_HOST ?? '127.0.0.1',
    dataDir: flags['data-dir'] ?? process.env.AWA_DATA_DIR ?? 'data',
  })
  print({
    ok: true,
    listening: started.url,
    dataDir: flags['data-dir'] ?? process.env.AWA_DATA_DIR ?? 'data',
    docs: `${started.url}/openapi.json`,
  })
  const shutdown = async () => {
    await started.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const commandSettings = async (action, flags, pairs = []) => {
  if (action === 'get') return print(await request('GET', '/api/settings'))
  if (action === 'reset') return print(await request('DELETE', '/api/settings'))
  if (action === 'set') {
    const fromPairs = Object.fromEntries(pairs.map(parseSetting))
    return print(
      await request('PATCH', '/api/settings', {
        ...fromPairs,
        ...settingsFromFlags(flags),
      }),
    )
  }
  throw new Error(`Unknown settings action "${action}" (get|set|reset)`)
}

const commandKeys = async (action, positional, flags) => {
  if (action === 'list') return print(await request('GET', '/api/keys'))
  if (action === 'add') {
    return print(
      await request('POST', '/api/keys', {
        key: positional[0] ?? flags.key,
        label: flags.label,
      }),
    )
  }
  if (action === 'remove') {
    return print(await request('DELETE', `/api/keys/${encodeURIComponent(positional[0])}`))
  }
  if (action === 'reset') {
    return print(
      await request('POST', `/api/keys/${encodeURIComponent(positional[0])}/reset`),
    )
  }
  throw new Error(`Unknown keys action "${action}" (list|add|remove|reset)`)
}

const commandJobs = async (action, positional, flags) => {
  if (action === 'list') {
    const query = flags.status ? `?status=${encodeURIComponent(flags.status)}` : ''
    return print(await request('GET', `/api/jobs${query}`))
  }
  if (action === 'create') {
    const srt = await readSrt(flags)
    const created = await request('POST', '/api/jobs', {
      srt,
      name: flags.name,
      settings: settingsFromFlags(flags),
    })
    if (!created.ok) return
    if (!flags.wait) return print(created)
    const finished = await waitForJob(created.job.id)
    print(finished)
    if (finished.job?.status !== 'succeeded') process.exitCode = 1
    return
  }
  const id = positional[0]
  if (!id) throw new Error('A job id is required')
  if (action === 'get') return print(await request('GET', `/api/jobs/${id}`))
  if (action === 'errors') return print(await request('GET', `/api/jobs/${id}/errors`))
  if (action === 'logs') return print(await request('GET', `/api/jobs/${id}/logs`))
  if (action === 'cancel') return print(await request('POST', `/api/jobs/${id}/cancel`))
  if (action === 'delete') return print(await request('DELETE', `/api/jobs/${id}`))
  if (action === 'audio') {
    const detail = await request('GET', `/api/jobs/${id}`)
    if (!detail.ok) return
    const response = await fetch(`${baseUrl()}/api/jobs/${id}/audio`)
    if (!response.ok) {
      print(await response.json())
      process.exitCode = 1
      return
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    const out = flags.out ?? detail.job?.result?.fileName ?? `awa-${id}.wav`
    await writeFile(out, buffer)
    return print({ ok: true, savedTo: out, bytes: buffer.length })
  }
  throw new Error(`Unknown jobs action "${action}" (list|create|get|errors|logs|cancel|delete|audio)`)
}

const commandSrt = async (action, flags) => {
  const srt = await readSrt(flags)
  if (action === 'parse') {
    return print(await request('POST', '/api/srt/parse', { srt }))
  }
  if (action === 'chunk') {
    return print(
      await request('POST', '/api/srt/chunk', {
        srt,
        settings: settingsFromFlags(flags),
      }),
    )
  }
  throw new Error(`Unknown srt action "${action}" (parse|chunk)`)
}

const main = async () => {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  if (typeof flags.url === 'string') process.env.AWA_URL = flags.url
  const [command, action, ...rest] = positional
  if (!command || command === 'help' || flags.help) {
    print({
      ok: true,
      usage: [
        'awa serve [--port 8899] [--host 127.0.0.1] [--data-dir data]',
        'awa health',
        'awa settings get|set|reset [--setting name=value ...]',
        'awa keys list|add|remove|reset [key] [--label name]',
        'awa jobs list|create|get|errors|logs|cancel|delete|audio [id]',
        '    create: --file subtitles.srt [--wait] [--name name] [--setting k=v]',
        '    audio:  awa jobs audio <id> --out output.wav',
        'awa srt parse|chunk [--file subtitles.srt] [--setting k=v]',
      ],
      globalFlags: { '--url': 'override AWA_URL', '--data-dir': 'serve only' },
    })
    return
  }
  if (command === 'serve') return commandServe(flags)
  if (command === 'health') return print(await request('GET', '/api/health'))
  if (command === 'settings') return commandSettings(action, flags, rest)
  if (command === 'keys') return commandKeys(action, rest, flags)
  if (command === 'jobs') return commandJobs(action, rest, flags)
  if (command === 'srt') return commandSrt(action, flags)
  throw new Error(`Unknown command "${command}"`)
}

main().catch((error) => {
  print({
    ok: false,
    error: { code: 'CLI_ERROR', message: error instanceof Error ? error.message : String(error) },
  })
  process.exit(1)
})
