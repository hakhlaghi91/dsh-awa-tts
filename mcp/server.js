#!/usr/bin/env node
/**
 * Awa MCP server.
 *
 * Speaks the Model Context Protocol over stdio (newline-delimited JSON-RPC
 * 2.0) and exposes the local Awa HTTP API as tools: speech, subtitles and the
 * video editor. Nothing is reimplemented here; every tool calls the server.
 *
 *   node mcp/server.js
 *
 * AWA_URL selects the server (default http://127.0.0.1:8899).
 *
 * @module mcp/server
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

import { AwaClient } from './client.js'
import { toolByName, toolListings } from './tools.js'

const SERVER_INFO = { name: 'awa', title: 'Awa TTS and video editor', version: '1.0.0' }
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const DEFAULT_PROTOCOL = '2025-06-18'
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const client = new AwaClient()

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const reply = (id, result) => send({ jsonrpc: '2.0', id, result })

const replyError = (id, code, message, data) =>
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })

const log = (message) => process.stderr.write(`[awa-mcp] ${message}\n`)

async function readResource(uri) {
  if (uri === 'awa://openapi') {
    const spec = await client.request('GET', '/openapi.json')
    return { uri, mimeType: 'application/json', text: JSON.stringify(spec, null, 2) }
  }
  if (uri === 'awa://agent-guide') {
    const text = await readFile(join(REPO_ROOT, 'docs', 'AGENT_GUIDE.md'), 'utf8')
    return { uri, mimeType: 'text/markdown', text }
  }
  throw new Error(`Unknown resource ${uri}`)
}

async function handleRequest(message) {
  const { id, method, params } = message
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL
      reply(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Tools for the local Awa server: speech jobs, subtitle extraction and translation, and the video editor. Long operations return a job or task id; poll with the matching status tool.',
      })
      return
    }
    case 'ping':
      reply(id, {})
      return
    case 'tools/list':
      reply(id, { tools: toolListings() })
      return
    case 'tools/call': {
      const name = params?.name
      const args = params?.arguments ?? {}
      const tool = toolByName.get(name)
      if (!tool) {
        reply(id, {
          content: [{ type: 'text', text: `Unknown tool "${name}".` }],
          isError: true,
        })
        return
      }
      try {
        const result = await tool.run(client, args)
        const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
        reply(id, { content: [{ type: 'text', text: text.slice(0, 200_000) }] })
      } catch (error) {
        reply(id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                { error: error.message, code: error.code ?? null, details: error.details ?? null },
                null,
                2,
              ),
            },
          ],
          isError: true,
        })
      }
      return
    }
    case 'resources/list':
      reply(id, {
        resources: [
          { uri: 'awa://openapi', name: 'OpenAPI specification', mimeType: 'application/json' },
          { uri: 'awa://agent-guide', name: 'Agent guide', mimeType: 'text/markdown' },
        ],
      })
      return
    case 'resources/read': {
      try {
        const resource = await readResource(params?.uri)
        reply(id, { contents: [resource] })
      } catch (error) {
        replyError(id, -32602, error.message)
      }
      return
    }
    default:
      if (id !== undefined) replyError(id, -32601, `Method not found: ${method}`)
  }
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let message
  try {
    message = JSON.parse(trimmed)
  } catch {
    replyError(null, -32700, 'Invalid JSON')
    return
  }
  const isNotification = message.id === undefined || message.id === null
  if (isNotification) return
  handleRequest(message).catch((error) => {
    log(`request failed: ${error.message}`)
    replyError(message.id, -32603, error.message)
  })
})
lines.on('close', () => process.exit(0))
log(`ready · server ${client.baseUrl}`)
