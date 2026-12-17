import { clamp } from './util.js'

const INT16_MAX = 32767

export function floatToInt16(value) {
  const scaled = Math.round(clamp(value, -1, 1) * INT16_MAX)
  return scaled < 0 ? scaled : Math.min(scaled, INT16_MAX)
}

export function int16ToFloat(sample) {
  return sample / INT16_MAX
}

/** Encode mono 16-bit PCM as a RIFF/WAVE buffer. */
export function encodeWav(pcm, sampleRate) {
  const dataBytes = pcm.length * 2
  const buffer = Buffer.alloc(44 + dataBytes)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + dataBytes, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16) // PCM header size
  buffer.writeUInt16LE(1, 20) // PCM format
  buffer.writeUInt16LE(1, 22) // mono
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * 2, 28) // byte rate
  buffer.writeUInt16LE(2, 32) // block align
  buffer.writeUInt16LE(16, 34) // bits per sample
  buffer.write('data', 36)
  buffer.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < pcm.length; i += 1) {
    buffer.writeInt16LE(pcm[i], 44 + i * 2)
  }
  return buffer
}

/** Decode a mono 16-bit WAV buffer (only the layout encodeWav produces). */
export function decodeWav(buffer) {
  if (
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('Not a RIFF/WAVE file')
  }
  let offset = 12
  let sampleRate = 0
  let channels = 1
  let bitsPerSample = 16
  let dataOffset = -1
  let dataLength = 0
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      channels = buffer.readUInt16LE(body + 2)
      sampleRate = buffer.readUInt32LE(body + 4)
      bitsPerSample = buffer.readUInt16LE(body + 14)
    } else if (id === 'data') {
      dataOffset = body
      dataLength = Math.min(size, buffer.length - body)
      break
    }
    offset = body + size + (size % 2)
  }
  if (dataOffset < 0) throw new Error('WAV file has no data chunk')
  if (bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV bit depth ${bitsPerSample}; expected 16`)
  }
  if (channels < 1 || channels > 2) {
    throw new Error(`Unsupported WAV channel count ${channels}; expected 1 or 2`)
  }
  const frameCount = Math.floor(dataLength / 2 / channels)
  const pcm = new Int16Array(frameCount)
  for (let i = 0; i < frameCount; i += 1) {
    if (channels === 1) {
      pcm[i] = buffer.readInt16LE(dataOffset + i * 2)
    } else {
      const left = buffer.readInt16LE(dataOffset + i * 4)
      const right = buffer.readInt16LE(dataOffset + i * 4 + 2)
      pcm[i] = Math.round((left + right) / 2)
    }
  }
  return { pcm, sampleRate }
}

export function decodeBase64Pcm(base64) {
  const bytes = Buffer.from(base64, 'base64')
  const pcm = new Int16Array(Math.floor(bytes.length / 2))
  for (let i = 0; i < pcm.length; i += 1) {
    pcm[i] = bytes.readInt16LE(i * 2)
  }
  return pcm
}

/** Linear resampling for the rare case a provider returns another rate. */
export function resamplePcm(pcm, fromRate, toRate) {
  if (fromRate === toRate || pcm.length === 0) return pcm
  const ratio = toRate / fromRate
  const length = Math.max(1, Math.round(pcm.length * ratio))
  const output = new Int16Array(length)
  for (let i = 0; i < length; i += 1) {
    const position = i / ratio
    const left = Math.floor(position)
    const right = Math.min(pcm.length - 1, left + 1)
    const fraction = position - left
    output[i] = Math.round(pcm[left] * (1 - fraction) + pcm[right] * fraction)
  }
  return output
}

function hannWindow(size) {
  const window = new Float64Array(size)
  for (let i = 0; i < size; i += 1) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1))
  }
  return window
}

/**
 * WSOLA time stretching: changes duration while preserving pitch.
 *
 * ratio = output length / input length (0.8 shortens by 20%). Overlapping
 * windows are placed at a fixed synthesis hop, each chosen near its ideal
 * analysis position by maximizing similarity with the previous frame's natural
 * continuation, then overlap-added.
 */
export function wsolaTimeStretch(pcm, ratio, options = {}) {
  const target = clamp(ratio, 0.5, 2)
  if (Math.abs(target - 1) < 0.005 || pcm.length < 4096) {
    return pcm.slice()
  }
  const windowSize = options.windowSize ?? 512
  const synthesisHop = windowSize / 2
  const analysisHop = synthesisHop / target
  const tolerance = options.tolerance ?? 64
  const correlationStep = options.correlationStep ?? 4
  const input = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i += 1) input[i] = int16ToFloat(pcm[i])

  const outputLength = Math.max(1, Math.round(pcm.length * target))
  const overlap = new Float64Array(outputLength + windowSize)
  const weights = new Float64Array(outputLength + windowSize)
  const window = hannWindow(windowSize)
  let previousPosition = 0

  for (let frame = 0; ; frame += 1) {
    const outputPosition = frame * synthesisHop
    if (outputPosition >= outputLength) break
    const ideal = Math.round(frame * analysisHop)
    if (ideal + windowSize > input.length) break

    const targetStart = previousPosition + synthesisHop
    const canCorrelate = targetStart + windowSize <= input.length
    let bestPosition = ideal
    let bestScore = -Infinity
    for (let delta = -tolerance; delta <= tolerance; delta += 1) {
      const position = ideal + delta
      if (position < 0 || position + windowSize > input.length) continue
      let score = 0
      if (canCorrelate) {
        for (let i = 0; i < windowSize; i += correlationStep) {
          score += input[position + i] * input[targetStart + i]
        }
      } else {
        score = -Math.abs(delta)
      }
      if (score > bestScore) {
        bestScore = score
        bestPosition = position
      }
    }

    for (let i = 0; i < windowSize; i += 1) {
      const index = outputPosition + i
      if (index >= overlap.length) break
      overlap[index] += input[bestPosition + i] * window[i]
      weights[index] += window[i]
    }
    previousPosition = bestPosition
  }

  const output = new Int16Array(outputLength)
  for (let i = 0; i < outputLength; i += 1) {
    // At the very edges a single window has near-zero weight; clamping keeps
    // the normalization from amplifying rounding noise into a click.
    const weight = Math.max(weights[i], 0.02)
    const value = overlap[i] / weight
    output[i] = floatToInt16(value)
  }
  return output
}

/** Mixing timeline over float samples, so overlapping placements never wrap. */
export class Timeline {
  constructor(sampleRate) {
    this.sampleRate = sampleRate
    this.samples = new Float64Array(0)
    this.minimumLength = 0
  }

  /** Guarantee the rendered PCM is at least this many samples long. */
  ensure(length) {
    this.minimumLength = Math.max(this.minimumLength, Math.max(0, Math.round(length)))
    this.#ensure(this.minimumLength)
  }

  #ensure(length) {
    if (length <= this.samples.length) return
    let capacity = Math.max(length, Math.ceil(this.samples.length * 1.5), 1024)
    while (capacity < length) capacity *= 2
    const next = new Float64Array(capacity)
    next.set(this.samples)
    this.samples = next
  }

  /** Mix 16-bit PCM at a sample offset. Returns the placed end offset. */
  add(pcm, offsetSamples) {
    const start = Math.max(0, Math.round(offsetSamples))
    this.#ensure(start + pcm.length)
    for (let i = 0; i < pcm.length; i += 1) {
      this.samples[start + i] += int16ToFloat(pcm[i])
    }
    return start + pcm.length
  }

  /** Overwrite a range with silence, used to trim an overlong chunk tail. */
  silence(startSamples, endSamples) {
    const start = Math.max(0, Math.round(startSamples))
    const end = Math.min(this.samples.length, Math.round(endSamples))
    for (let i = start; i < end; i += 1) this.samples[i] = 0
  }

  get length() {
    let last = 0
    for (let i = this.samples.length - 1; i >= 0; i -= 1) {
      if (Math.abs(this.samples[i]) > 1e-5) {
        last = i + 1
        break
      }
    }
    return last
  }

  toPcm() {
    const length = Math.max(this.length, this.minimumLength)
    const pcm = new Int16Array(length)
    for (let i = 0; i < length; i += 1) pcm[i] = floatToInt16(this.samples[i])
    return pcm
  }
}
