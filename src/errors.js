/**
 * Structured, agent-readable errors.
 *
 * Every failure that an agent can act on carries a stable machine code, a
 * human message and optional details. HTTP handlers map codes to status codes;
 * CLI output prints the same JSON shape.
 */
export class AwaError extends Error {
  /**
   * @param {string} code stable machine code, e.g. SRT_PARSE_ERROR
   * @param {string} message human-readable explanation
   * @param {Record<string, unknown>} [details] extra structured facts
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, details = {}, options = {}) {
    super(message, options)
    this.name = 'AwaError'
    this.code = code
    this.details = details
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
    }
  }
}

/** Coerce any thrown value into the stable JSON error shape. */
export function toErrorJson(error) {
  if (error instanceof AwaError) return error.toJSON()
  const message = error instanceof Error ? error.message : String(error)
  return { code: 'INTERNAL_ERROR', message, details: {} }
}

export const ERROR_STATUS = {
  VALIDATION_ERROR: 400,
  INVALID_JSON: 400,
  SRT_PARSE_ERROR: 400,
  NO_API_KEYS: 400,
  NOT_FOUND: 404,
  JOB_NOT_READY: 409,
  JOB_NOT_RUNNING: 409,
  JOB_CANCELLED: 409,
  QUOTA_EXHAUSTED: 429,
  GEMINI_HTTP_ERROR: 502,
  EMOTION_TAGGER_ERROR: 502,
  YOUTUBE_EXTRACTION_FAILED: 502,
  PYTHON_NOT_FOUND: 503,
  EXTRACTION_TIMEOUT: 504,
  TRANSLATION_ERROR: 502,
  DSH_MODEL_NOT_CONFIGURED: 400,
  DSH_MODEL_ERROR: 502,
  PROVIDER_UNAVAILABLE: 503,
  REQUEST_TIMEOUT: 504,
  INTERNAL_ERROR: 500,
}

export function statusForError(error) {
  const code = error instanceof AwaError ? error.code : 'INTERNAL_ERROR'
  return ERROR_STATUS[code] ?? 500
}
