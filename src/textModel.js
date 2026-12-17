import { AwaError } from './errors.js'
import { postGeminiJson, withKeyRotation } from './geminiTransport.js'

/** Text models tried in order for auxiliary work such as emotion tagging. */
export const DEFAULT_TEXT_MODELS = Object.freeze([
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
])

/** Small Gemini text-model client sharing the API-key pool with TTS. */
export class TextGenerator {
  constructor({ keyPool, fetchImpl = globalThis.fetch }) {
    this.keyPool = keyPool
    this.fetchImpl = fetchImpl
  }

  /**
   * Generate text, falling back through the model list on 404.
   * @returns {Promise<{text: string, model: string, keyId: string, usage: object|null}>}
   */
  async generate({ prompt, settings, signal, onAttempt, model }) {
    const preferred = model ?? settings.emotionModel ?? DEFAULT_TEXT_MODELS[0]
    const models = [
      preferred,
      ...DEFAULT_TEXT_MODELS.filter((candidate) => candidate !== preferred),
    ]
    const attempts =
      Math.max(1, this.keyPool.size) * (settings.retryPerKey + 1) + 1
    let lastError = null
    for (const selected of models) {
      try {
        const result = await withKeyRotation({
          keyPool: this.keyPool,
          signal,
          onAttempt,
          attempts,
          request: async (apiKey) => {
            const base = settings.apiBase.replace(/\/+$/, '')
            const url = `${base}/models/${encodeURIComponent(selected)}:generateContent`
            const data = await postGeminiJson({
              apiKey,
              url,
              body: {
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: {
                  temperature: 0.2,
                  responseMimeType: 'application/json',
                },
              },
              signal,
              timeoutSeconds: settings.requestTimeoutSeconds,
              fetchImpl: this.fetchImpl,
            })
            const text = (data.candidates?.[0]?.content?.parts ?? [])
              .map((part) => part.text ?? '')
              .join('')
              .trim()
            if (!text) {
              throw new AwaError(
                'GEMINI_HTTP_ERROR',
                'The text model returned no text.',
                {
                  model: selected,
                  finishReason: data.candidates?.[0]?.finishReason ?? null,
                  blockReason: data.promptFeedback?.blockReason ?? null,
                },
              )
            }
            return { text, usage: data.usageMetadata ?? null }
          },
        })
        return { ...result, model: selected }
      } catch (error) {
        if (
          error instanceof AwaError &&
          error.code === 'GEMINI_HTTP_ERROR' &&
          error.details?.status === 404
        ) {
          lastError = error
          continue
        }
        throw error
      }
    }
    throw new AwaError(
      'GEMINI_HTTP_ERROR',
      'No configured text model was available.',
      {
        triedModels: models,
        lastFailure: lastError?.details ?? null,
        hint: 'Set emotionModel to a model your key can use (see the Gemini model list).',
      },
    )
  }
}
