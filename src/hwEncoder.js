/**
 * Client for the Awa hardware encoder (the Android app in awa-hw-encoder).
 *
 * The app listens on 127.0.0.1 and speaks a framed protocol: a 4 byte
 * big-endian length, then either a JSON control message or one raw YUV420
 * planar frame. This module feeds FFmpeg's raw output into it and collects
 * the encoded video-only MP4.
 *
 * @module hwEncoder
 */

import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import net from 'node:net'
import { AwaError } from './errors.js'

const CONNECT_TIMEOUT_MS = 5000

/** Run FFmpeg and reject with its stderr tail when it fails. */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args)
    let error = ''
    child.stderr.on('data', (chunk) => {
      error += String(chunk)
    })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolve()
      else reject(new AwaError('FFMPEG_FAILED', `FFmpeg failed: ${error.slice(-500)}`))
    })
  })
}
const CONTROL_TIMEOUT_MS = 240000

/** Open one bridge connection. */
export class HardwareEncoderClient {
  constructor({ host = '127.0.0.1', port = 8930, token }) {
    this.host = host
    this.port = port
    this.token = token
    this.socket = null
    this.pending = Buffer.alloc(0)
    this.mode = 'json'
    this.fileRemaining = 0
    this.fileChunks = []
    this.waiters = new Map()
    this.closed = false
    this.error = null
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.port, this.host)
      socket.setNoDelay(true)
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new AwaError('HW_ENCODER_UNAVAILABLE', 'The encoder app did not answer on 127.0.0.1.'))
      }, CONNECT_TIMEOUT_MS)
      socket.once('connect', () => {
        clearTimeout(timer)
        this.socket = socket
        socket.on('data', (chunk) => this.read(chunk))
        socket.on('error', (error) => this.fail(error))
        socket.on('close', () => this.fail(new Error('the encoder closed the connection')))
        resolve(this)
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(
          new AwaError('HW_ENCODER_UNAVAILABLE', `Cannot reach the encoder app: ${error.message}`),
        )
      })
    })
  }

  fail(error) {
    this.closed = true
    this.error = error
    for (const [, waiter] of this.waiters) waiter.reject(error)
    this.waiters.clear()
  }

  read(chunk) {
    this.pending = Buffer.concat([this.pending, chunk])
    for (;;) {
      if (this.mode === 'json') {
        const index = this.pending.indexOf(0x0a)
        if (index < 0) return
        const line = this.pending.subarray(0, index).toString('utf8')
        this.pending = this.pending.subarray(index + 1)
        if (!line.trim()) continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.event === 'file') {
          this.mode = 'binary'
          this.fileRemaining = message.bytes
          this.fileChunks = []
        }
        this.emit(message.event, message)
      } else {
        const take = Math.min(this.fileRemaining, this.pending.length)
        if (take > 0) {
          this.fileChunks.push(this.pending.subarray(0, take))
          this.pending = this.pending.subarray(take)
          this.fileRemaining -= take
        }
        if (this.fileRemaining > 0) return
        this.mode = 'json'
      }
    }
  }

  emit(event, value) {
    const waiter = this.waiters.get(event)
    if (waiter) {
      this.waiters.delete(event)
      waiter.resolve(value)
    }
  }

  waitFor(event, timeoutMs = CONTROL_TIMEOUT_MS) {
    if (this.error) return Promise.reject(this.error)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(event)
        reject(new AwaError('HW_ENCODER_TIMEOUT', `The encoder did not send "${event}".`))
      }, timeoutMs)
      this.waiters.set(event, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
    })
  }

  async send(payload) {
    if (this.closed) throw this.error ?? new Error('connection closed')
    const header = Buffer.allocUnsafe(4)
    header.writeUInt32BE(payload.length, 0)
    // Two writes through one cork: the header is not copied into the frame.
    this.socket.cork()
    this.socket.write(header)
    const flushed = this.socket.write(payload)
    this.socket.uncork()
    if (!flushed) {
      await new Promise((resolve) => this.socket.once('drain', resolve))
    }
  }

  sendJson(value) {
    return this.send(Buffer.from(JSON.stringify(value), 'utf8'))
  }

  async hello() {
    const waiting = this.waitFor('hello')
    await this.sendJson({ cmd: 'hello', token: this.token })
    return waiting
  }

  async start(options) {
    const waiting = this.waitFor('started')
    await this.sendJson({ cmd: 'start', ...options })
    return waiting
  }

  async end(outputPath) {
    const done = this.waitFor('done')
    await this.sendJson({ cmd: 'end' })
    // A warning (partial file) may arrive before the file itself.
    await done
    await mkdir(dirname(outputPath), { recursive: true })
    await new Promise((resolve, reject) => {
      const stream = createWriteStream(outputPath)
      for (const chunk of this.fileChunks) stream.write(chunk)
      stream.end(() => resolve())
      stream.on('error', reject)
    })
    return { bytes: this.fileChunks.reduce((total, chunk) => total + chunk.length, 0) }
  }

  close() {
    this.closed = true
    this.socket?.destroy()
  }

  /**
   * Whole-file mode: FFmpeg renders the edited video once, the file is sent to
   * the app, and the app decodes and encodes it locally. Only the file crosses
   * the socket, so the per-frame transfer disappears.
   */
  async transcodeFile({
    source,
    outputPath,
    width,
    height,
    fps = 30,
    bitrate = 8_000_000,
    codec = 'h264',
    keyframe = 2,
    subtitleFile = null,
    maxSeconds = null,
    onProgress = () => {},
  }) {
    const intermediate = `${outputPath}.intermediate.mp4`
    const filters = [`scale=${width}:${height}:flags=fast_bilinear`]
    if (subtitleFile) filters.push(`subtitles=${subtitleFile.replaceAll(':', '\\\\:')}`)
    const args = ['-y', '-v', 'error', '-i', source]
    if (maxSeconds) args.push('-t', String(maxSeconds))
    args.push(
      '-vf', filters.join(','),
      '-r', String(fps),
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '16',
      '-pix_fmt', 'yuv420p',
      '-an',
      intermediate,
    )
    await runFfmpeg(args)
    const { size } = await stat(intermediate)
    await this.sendJson({
      cmd: 'file-begin',
      bytes: size,
      codec,
      bitrate,
      keyframe,
      fps,
      surface: true,
      // On this device buffer decode is faster: drawing every frame through
      // a SurfaceTexture costs more than the copies it saves.
      decode: 'buffer',
    })
    let sent = 0
    for await (const chunk of createReadStream(intermediate, { highWaterMark: 8 * 1024 * 1024 })) {
      await this.send(chunk)
      sent += chunk.length
      onProgress({ phase: 'send', sent, total: size })
    }
    const done = this.waitFor('done')
    await done
    await mkdir(dirname(outputPath), { recursive: true })
    await new Promise((resolve, reject) => {
      const stream = createWriteStream(outputPath)
      for (const chunk of this.fileChunks) stream.write(chunk)
      stream.end(() => resolve())
      stream.on('error', reject)
    })
    const { rm } = await import('node:fs/promises')
    await rm(intermediate, { force: true })
    return { bytes: this.fileChunks.reduce((total, chunk) => total + chunk.length, 0) }
  }

  /**
   * Encode one source file: FFmpeg produces raw frames, the bridge encodes
   * them, the MP4 is written to `outputPath`. Resolves with frame statistics.
   */
  async encodeFile({
    source,
    outputPath,
    width,
    height,
    fps = 30,
    bitrate = 4_000_000,
    keyframe = 2,
    codec = 'h264',
    encoder = '',
    subtitleFile = null,
    maxSeconds = null,
    onProgress = () => {},
  }) {
    const started = await this.start({ codec, encoder, width, height, fps, bitrate, keyframe })
    // Cheapest order: scale first (subtitles then run on the smaller frame),
    // no fps filter at all - the output rate is handled by -fps_mode/-r, and
    // bilinear scaling is plenty for a downscale before encoding.
    const filters = [`scale=${width}:${height}:flags=fast_bilinear`]
    if (subtitleFile) filters.push(`subtitles=${subtitleFile.replaceAll(':', '\\\\:')}`)
    const args = ['-v', 'error', '-i', source]
    if (maxSeconds) args.push('-t', String(maxSeconds))
    args.push(
      '-vf', filters.join(','),
      '-r', String(fps),
      '-fps_mode', 'cfr',
      '-pix_fmt', 'yuv420p',
      '-f', 'rawvideo',
      '-',
    )

    const ffmpeg = spawn('ffmpeg', args)
    let ffmpegError = ''
    ffmpeg.stderr.on('data', (chunk) => {
      ffmpegError += String(chunk)
    })
    const frameSize = started.frameSize
    let carry = Buffer.alloc(0)
    let frames = 0
    for await (const chunk of ffmpeg.stdout) {
      // One concat per chunk, not per frame.
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk
      let offset = 0
      while (data.length - offset >= frameSize) {
        await this.send(data.subarray(offset, offset + frameSize))
        offset += frameSize
        frames += 1
        if (frames % 10 === 0) onProgress(frames)
      }
      carry = data.subarray(offset)
    }
    const code = await new Promise((resolve) => ffmpeg.once('exit', resolve))
    if (code !== 0) {
      throw new AwaError('HW_ENCODER_FAILED', `FFmpeg failed: ${ffmpegError.slice(-500)}`)
    }
    const result = await this.end(outputPath)
    return { ...result, frames, encoder: started.encoder }
  }
}
