import { decodeBase64Pcm, decodeWav, resamplePcm } from './audio.js'
import { AwaError } from './errors.js'
import { postGeminiJson, withKeyRotation } from './geminiTransport.js'

function findInlineAudio(data) {
  const parts = data?.candidates?.[0]?.content?.parts ?? []
  for (const part of parts) {
    const inline = part.inlineData ?? part.inline_data
    if (inline?.data) {
      return {
        data: inline.data,
        mimeType: inline.mimeType ?? inline.mime_type ?? '',
      }
    }
  }
  return null
}

/**
 * Gemini TTS models return different containers: raw L16 PCM
 * (`audio/L16;codec=pcm;rate=24000`) or a complete WAV (`audio/wav`).
 */
function decodeAudioPayload(base64, mimeType, fallbackRate) {
  const type = String(mimeType ?? '').toLowerCase()
  if (type.includes('wav')) {
    const wav = decodeWav(Buffer.from(base64, 'base64'))
    return { pcm: wav.pcm, sampleRate: wav.sampleRate || fallbackRate }
  }
  if (type.includes('l16') || type.includes('pcm') || type === '') {
    const rateMatch = /rate=(\d+)/i.exec(type)
    return {
      pcm: decodeBase64Pcm(base64),
      sampleRate: rateMatch ? Number(rateMatch[1]) : fallbackRate,
    }
  }
  throw new AwaError(
    'GEMINI_HTTP_ERROR',
    `Unsupported Gemini audio format "${mimeType}".`,
    { mimeType, supported: ['audio/L16', 'audio/pcm', 'audio/wav'] },
  )
}

/**
 * Gemini text-to-speech provider.
 *
 * Each request takes the next key from the pool. Quota/auth failures are
 * charged to that key and the same chunk is retried with the next key, so one
 * exhausted account never fails the job while another key still works.
 */
export class GeminiTtsProvider {
  constructor({ keyPool, fetchImpl = globalThis.fetch }) {
    this.name = 'gemini'
    this.keyPool = keyPool
    this.fetchImpl = fetchImpl
  }

  async synthesize({ text, settings, signal, onAttempt }) {
    const attempts =
      Math.max(1, this.keyPool.size) * (settings.retryPerKey + 1) + 1
    const result = await withKeyRotation({
      keyPool: this.keyPool,
      signal,
      onAttempt,
      attempts,
      request: async (apiKey) => {
        const base = settings.apiBase.replace(/\/+$/, '')
        const url = `${base}/models/${encodeURIComponent(settings.model)}:generateContent`
        // Gemini TTS treats a leading [..] block as a delivery directive, not
        // text. Plain instructions before the transcript are read aloud
        // (verified live: 11.5 s of audio for a 1.2 s sentence).
        const prompt = settings.stylePrompt
          ? `[${settings.stylePrompt}] ${text}`
          : text
        const body = {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: settings.voice },
              },
            },
          },
        }
        const data = await postGeminiJson({
          apiKey,
          url,
          body,
          signal,
          timeoutSeconds: settings.requestTimeoutSeconds,
          fetchImpl: this.fetchImpl,
        })
        const inline = findInlineAudio(data)
        if (!inline) {
          throw new AwaError(
            'GEMINI_HTTP_ERROR',
            'Gemini response contained no audio.',
            {
              finishReason: data?.candidates?.[0]?.finishReason ?? null,
              blockReason: data?.promptFeedback?.blockReason ?? null,
            },
          )
        }
        const { pcm, sampleRate } = decodeAudioPayload(
          inline.data,
          inline.mimeType,
          settings.sampleRate,
        )
        return {
          pcm: resamplePcm(pcm, sampleRate, settings.sampleRate),
          sampleRate: settings.sampleRate,
          mimeType: inline.mimeType,
          usage: data.usageMetadata ?? null,
        }
      },
    })
    return { ...result, provider: 'gemini' }
  }
}
