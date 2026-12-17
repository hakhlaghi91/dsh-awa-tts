import { estimateSpeechSeconds } from './chunker.js'

/**
 * Deterministic offline provider used for tests, demos and dry runs.
 *
 * It produces a speech-like amplitude-modulated tone whose duration follows
 * the same character-rate estimate the chunker uses, so the whole timing,
 * stretching and assembly pipeline can be exercised without any API key.
 */
export class MockTtsProvider {
  constructor() {
    this.name = 'mock'
  }

  async synthesize({ text, settings, signal, onAttempt }) {
    if (signal?.aborted) {
      throw new Error('cancelled')
    }
    onAttempt?.({ keyId: null, masked: null, attempt: 1 })
    const seconds = Math.max(
      0.3,
      estimateSpeechSeconds(text, settings.charsPerSecond),
    )
    const sampleRate = settings.sampleRate
    const length = Math.round(seconds * sampleRate)
    const pcm = new Int16Array(length)
    let phase = 0
    for (let i = 0; i < length; i += 1) {
      const t = i / sampleRate
      const syllable = Math.floor(t / 0.18)
      const local = t - syllable * 0.18
      const envelope = local < 0.14 ? Math.exp(-local * 12) : 0
      const frequency = 150 + (syllable % 5) * 22
      phase += (2 * Math.PI * frequency) / sampleRate
      const value =
        Math.sin(phase) * 0.18 * envelope +
        Math.sin(phase * 2.01) * 0.05 * envelope
      pcm[i] = Math.round(Math.max(-1, Math.min(1, value)) * 32767)
    }
    return {
      pcm,
      sampleRate,
      mimeType: `audio/L16;codec=pcm;rate=${sampleRate}`,
      provider: 'mock',
      keyId: null,
      usage: null,
    }
  }
}
