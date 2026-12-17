import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Timeline,
  decodeWav,
  encodeWav,
  resamplePcm,
  wsolaTimeStretch,
} from '../src/audio.js'
import { encodeMp3 } from '../src/mp3.js'

const sine = (length, frequency, sampleRate = 24000, amplitude = 10000) => {
  const pcm = new Int16Array(length)
  for (let i = 0; i < length; i += 1) {
    pcm[i] = Math.round(
      amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate),
    )
  }
  return pcm
}

const rms = (pcm) => {
  let sum = 0
  for (const sample of pcm) sum += sample * sample
  return Math.sqrt(sum / pcm.length)
}

test('encodes and decodes mono 16-bit WAV', () => {
  const pcm = new Int16Array([0, 1, -1, 32767, -32768, 1234])
  const wav = encodeWav(pcm, 24000)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  const decoded = decodeWav(wav)
  assert.equal(decoded.sampleRate, 24000)
  assert.deepEqual(decoded.pcm, pcm)
})

test('resamples between rates', () => {
  const pcm = sine(1000, 100, 24000)
  const resampled = resamplePcm(pcm, 24000, 12000)
  assert.equal(resampled.length, 500)
  assert.ok(rms(resampled) > 1000)
})

test('wsola changes length while preserving pitch and continuity', () => {
  const input = sine(24000, 440)
  const output = wsolaTimeStretch(input, 0.8)
  assert.ok(Math.abs(output.length - 19200) <= 2, `length ${output.length}`)
  assert.ok(rms(output) > 5000, 'signal should not collapse')
  // Zero crossings stay near the original pitch (no pitch shift).
  let crossings = 0
  for (let i = 1; i < output.length; i += 1) {
    if (output[i - 1] < 0 && output[i] >= 0) crossings += 1
  }
  const estimatedHz = crossings / (output.length / 24000)
  assert.ok(
    Math.abs(estimatedHz - 440) < 40,
    `pitch drifted to ${estimatedHz.toFixed(1)} Hz`,
  )
  // Hann overlap-add keeps neighbouring samples smooth: no clicks.
  let maxDelta = 0
  for (let i = 1; i < output.length; i += 1) {
    maxDelta = Math.max(maxDelta, Math.abs(output[i] - output[i - 1]))
  }
  assert.ok(maxDelta < 6000, `max sample delta ${maxDelta}`)
})

test('wsola returns a copy for a no-op ratio', () => {
  const input = sine(8000, 220)
  const output = wsolaTimeStretch(input, 1)
  assert.notEqual(output, input)
  assert.deepEqual(output, input)
})

test('timeline mixes placements without overflow and honors ensure()', () => {
  const timeline = new Timeline(10)
  timeline.add(new Int16Array([1000, 2000, 3000]), 0)
  timeline.add(new Int16Array([1000, 2000]), 1)
  timeline.ensure(10)
  const pcm = timeline.toPcm()
  assert.equal(pcm.length, 10)
  assert.equal(pcm[0], 1000)
  assert.equal(pcm[1], 3000)
  assert.equal(pcm[2], 5000)
  assert.equal(pcm[3], 0)
})

test('downmixes stereo WAV to mono', () => {
  const header = Buffer.from(encodeWav(new Int16Array(0), 24000).subarray(0, 44))
  const frames = [
    [100, 300],
    [200, 400],
    [-100, 100],
  ]
  const data = Buffer.alloc(frames.length * 4)
  frames.forEach(([left, right], index) => {
    data.writeInt16LE(left, index * 4)
    data.writeInt16LE(right, index * 4 + 2)
  })
  header.writeUInt16LE(2, 22) // stereo
  header.writeUInt32LE(24000 * 4, 28) // byte rate
  header.writeUInt16LE(4, 32) // block align
  header.writeUInt32LE(data.length, 40)
  header.writeUInt32LE(36 + data.length, 4)
  const decoded = decodeWav(Buffer.concat([header, data]))
  assert.equal(decoded.sampleRate, 24000)
  assert.deepEqual([...decoded.pcm], [200, 300, 0])
})

test('encodes MP3 frames', () => {
  const pcm = sine(24000, 220)
  const mp3 = encodeMp3(pcm, 24000, 64)
  assert.ok(mp3.length > 0)
  assert.equal(mp3[0], 0xff)
  assert.equal(mp3[1] & 0xe0, 0xe0)
})
