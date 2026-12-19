#!/usr/bin/env node
/**
 * Bridge client + smoke test for the Awa hardware encoder.
 *
 * Connects to the Android app on 127.0.0.1:8930, feeds it raw YUV420 frames
 * produced by FFmpeg from a source clip, receives the encoded video-only MP4
 * and writes it to disk.
 *
 *   node encode-clip.mjs --token <token> --source clip.mp4 --out out.mp4 \
 *     [--width 1280] [--height 720] [--fps 30] [--bitrate 4000000] \
 *     [--codec h264|hevc] [--seconds 4] [--encoder c2.mtk.avc.encoder]
 */

import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import net from 'node:net'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const token = option('token', '')
const source = option('source', '')
const out = option('out', '/tmp/encoded.mp4')
const width = Number(option('width', 1280))
const height = Number(option('height', 720))
const fps = Number(option('fps', 30))
const bitrate = Number(option('bitrate', 4_000_000))
const keyframe = Number(option('keyframe', 2))
const codec = option('codec', 'h264')
const seconds = Number(option('seconds', 4))
const encoderName = option('encoder', '')
const surface = option('surface', 'true') !== 'false'
const port = Number(option('port', 8930))

if (!token || !source) {
  console.error('usage: node encode-clip.mjs --token <token> --source <video> [options]')
  process.exit(2)
}

const frameSize = (width * height * 3) / 2
const startedAt = Date.now()

const socket = net.connect(port, '127.0.0.1')
socket.setNoDelay(true)
await new Promise((resolve, reject) => {
  socket.once('connect', resolve)
  socket.once('error', reject)
})
console.log(`connected to 127.0.0.1:${port}`)

/* ---------- framed protocol ---------- */

const send = async (payload) => {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.length, 0)
  if (!socket.write(Buffer.concat([header, payload]))) {
    await new Promise((resolve) => socket.once('drain', resolve))
  }
}

const sendJson = (value) => send(Buffer.from(JSON.stringify(value), 'utf8'))

let pending = Buffer.alloc(0)
let mode = 'json'
let fileRemaining = 0
const fileChunks = []
const waiters = new Map()
let lastProgress = ''

const waitFor = (event, timeoutMs = 120000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(event)
      reject(new Error(`timeout waiting for "${event}"`))
    }, timeoutMs)
    waiters.set(event, (value) => {
      clearTimeout(timer)
      waiters.delete(event)
      resolve(value)
    })
  })

const emit = (event, value) => {
  if (waiters.has(event)) waiters.get(event)(value)
}

const handleLine = (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    console.warn('non-JSON line:', line.slice(0, 200))
    return
  }
  switch (message.event) {
    case 'progress':
      lastProgress = `${message.frames} frames · ${message.fps} fps · ${message.bytes} bytes`
      console.log(`progress ${lastProgress}`)
      break
    case 'file':
      mode = 'binary'
      fileRemaining = message.bytes
      fileChunks.length = 0
      console.log(`receiving ${message.bytes} bytes of MP4 (${message.frames} frames)`)
      break
    case 'hello':
      console.log(`hello from ${message.app} · ${message.encoders.length} encoders`)
      emit('hello', message)
      break
    default:
      console.log(`event ${message.event}${message.message ? `: ${message.message}` : ''}`)
      emit(message.event, message)
  }
}

socket.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk])
  for (;;) {
    if (mode === 'json') {
      const index = pending.indexOf(0x0a)
      if (index < 0) return
      const line = pending.subarray(0, index).toString('utf8')
      pending = pending.subarray(index + 1)
      handleLine(line)
    } else {
      const take = Math.min(fileRemaining, pending.length)
      if (take > 0) {
        fileChunks.push(pending.subarray(0, take))
        pending = pending.subarray(take)
        fileRemaining -= take
      }
      if (fileRemaining === 0) mode = 'json'
      else return
    }
  }
})

let rejectFinished = () => {}
socket.on('close', () => rejectFinished(new Error('the encoder closed the connection')))
socket.on('error', (error) => rejectFinished(error))

const finished = new Promise((resolve, reject) => {
  rejectFinished = reject
  waiters.set('done', resolve)
  waiters.set('error', (message) => reject(new Error(`encoder error: ${message.message ?? 'unknown'}`)))
  waiters.set('aborted', () => reject(new Error('encoder aborted the job')))
  setTimeout(() => reject(new Error('the encoder did not finish within 10 minutes')), 600_000)
})

/* ---------- session ---------- */

await sendJson({ cmd: 'hello', token })
const hello = await waitFor('hello')
const hardware = hello.encoders.filter((entry) => entry.hardware)
console.log(
  `hardware encoders: ${hardware.map((entry) => entry.name).join(', ') || 'none'}`,
)

await sendJson({
  cmd: 'start',
  codec,
  width,
  height,
  fps,
  bitrate,
  keyframe,
  surface,
  ...(encoderName ? { encoder: encoderName } : {}),
})
const started = await waitFor('started')
console.log(`encoder started: ${started.encoder} · frame size ${started.frameSize} · surface ${started.surface}`)

const ffmpeg = spawn('ffmpeg', [
  '-v', 'error',
  '-i', source,
  '-t', String(seconds),
  '-vf', `scale=${width}:${height},fps=${fps}`,
  '-pix_fmt', 'yuv420p',
  '-f', 'rawvideo',
  '-',
])

let frames = 0
let carry = Buffer.alloc(0)
for await (const chunk of ffmpeg.stdout) {
  carry = Buffer.concat([carry, chunk])
  while (carry.length >= frameSize) {
    await send(carry.subarray(0, frameSize))
    carry = carry.subarray(frameSize)
    frames += 1
  }
}
await new Promise((resolve, reject) => {
  ffmpeg.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))))
})
console.log(`sent ${frames} frames`)

await sendJson({ cmd: 'end' })
await finished

const mp4 = Buffer.concat(fileChunks)
createWriteStream(out).end(mp4)
console.log(
  `wrote ${out}: ${mp4.length} bytes in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
)
socket.destroy()
