import { Mp3Encoder } from '@breezystack/lamejs'

/**
 * Encode mono 16-bit PCM as MP3.
 * @param {Int16Array} pcm
 * @param {number} sampleRate 24000 is valid MPEG-2
 * @param {number} bitrate kbps
 * @returns {Buffer}
 */
export function encodeMp3(pcm, sampleRate, bitrate = 64) {
  const encoder = new Mp3Encoder(1, sampleRate, bitrate)
  const blockSize = 1152
  const chunks = []
  for (let offset = 0; offset < pcm.length; offset += blockSize) {
    const encoded = encoder.encodeBuffer(pcm.subarray(offset, offset + blockSize))
    if (encoded.length > 0) chunks.push(Buffer.from(encoded))
  }
  const tail = encoder.flush()
  if (tail.length > 0) chunks.push(Buffer.from(tail))
  return Buffer.concat(chunks)
}
