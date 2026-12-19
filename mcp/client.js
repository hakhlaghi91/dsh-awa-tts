/**
 * Minimal HTTP client for the local Awa server.
 *
 * The MCP server never reimplements Awa: every tool is one call here.
 *
 * @module mcp/client
 */

import { createWriteStream } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export class AwaClient {
  constructor(baseUrl = process.env.AWA_URL || 'http://127.0.0.1:8899') {
    this.baseUrl = baseUrl.replace(/\/$/, '')
  }

  buildUrl(path, query) {
    const url = new URL(this.baseUrl + path)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
    }
    return url
  }

  async request(method, path, { body, query, rawBody, contentType } = {}) {
    const url = this.buildUrl(path, query)
    const init = { method, headers: {} }
    if (rawBody !== undefined) {
      init.body = rawBody
      init.headers['content-type'] = contentType ?? 'application/octet-stream'
      if (typeof rawBody?.pipe === 'function') init.duplex = 'half'
    } else if (body !== undefined) {
      init.body = JSON.stringify(body)
      init.headers['content-type'] = 'application/json'
    }
    let response
    try {
      response = await fetch(url, init)
    } catch (error) {
      throw new Error(`Cannot reach the Awa server at ${this.baseUrl}: ${error.message}`)
    }
    const type = response.headers.get('content-type') ?? ''
    if (!response.ok) {
      let detail = ''
      if (type.includes('application/json')) {
        const json = await response.json().catch(() => null)
        detail = json?.error?.message ?? JSON.stringify(json)
        const error = new Error(`Awa ${response.status}: ${detail}`)
        error.code = json?.error?.code
        error.details = json?.error?.details
        throw error
      }
      detail = (await response.text()).slice(0, 500)
      throw new Error(`Awa ${response.status}: ${detail}`)
    }
    if (type.includes('application/json')) return response.json()
    return response
  }

  /** Save a binary or text response to a local file and return its path and size. */
  async download(path, destination, { query } = {}) {
    const response = await this.request('GET', path, { query })
    if (typeof response === 'string') {
      await mkdir(dirname(destination), { recursive: true })
      const stream = createWriteStream(destination)
      stream.end(response)
      return { path: destination, bytes: Buffer.byteLength(response) }
    }
    await mkdir(dirname(destination), { recursive: true })
    await pipeline(Readable.fromWeb(response.body), createWriteStream(destination))
    const { stat } = await import('node:fs/promises')
    return { path: destination, bytes: (await stat(destination)).size }
  }

  /** Upload one local file as the raw request body. */
  async upload(path, filePath, { query, contentType } = {}) {
    const url = this.buildUrl(path, query)
    const data = await readFile(filePath)
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': contentType ?? 'application/octet-stream' },
      body: data,
    })
    if (!response.ok) {
      const text = await response.text()
      throw new Error(`Awa ${response.status}: ${text.slice(0, 500)}`)
    }
    return response.json()
  }
}
