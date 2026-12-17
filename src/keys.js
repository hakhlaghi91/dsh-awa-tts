import { AwaError } from './errors.js'

/**
 * Chooses an API key for each request and records per-key health.
 *
 * A 429/quota response cools a key down; an authentication failure marks it
 * exhausted until an operator resets it. Keys are rotated round-robin so load
 * is spread even while all of them are healthy.
 */
export class KeyPool {
  constructor({ store, cooldownSeconds = 60, maxFailures = 3 }) {
    this.store = store
    this.cooldownSeconds = cooldownSeconds
    this.maxFailures = maxFailures
    this.cursor = 0
  }

  /**
   * Configured keys, or a single in-memory entry from GEMINI_API_KEY when the
   * store is empty. The environment key is never persisted or returned.
   */
  #entries() {
    if (this.store.keys.length > 0) return this.store.keys
    const envKey = process.env.GEMINI_API_KEY
    if (!envKey) return []
    this.envEntry ??= {
      id: 'env',
      label: 'GEMINI_API_KEY',
      key: envKey,
      state: { status: 'available', failures: 0, cooldownUntil: null, lastUsedAt: null, lastError: null },
    }
    return [this.envEntry]
  }

  get size() {
    return this.#entries().length
  }

  /** Next usable key entry, or a structured QUOTA_EXHAUSTED/NO_API_KEYS error. */
  acquire(now = Date.now()) {
    const entries = this.#entries()
    if (entries.length === 0) {
      throw new AwaError(
        'NO_API_KEYS',
        'No Gemini API key is configured.',
        {
          hint: 'Add one with POST /api/keys (or the CLI: awa keys add <key>), or enable mock mode for a dry run.',
          mockAvailable: true,
        },
      )
    }
    const usable = entries.filter(
      (entry) =>
        entry.state.status === 'available' ||
        (entry.state.status === 'cooling' &&
          (entry.state.cooldownUntil ?? 0) <= now),
    )
    if (usable.length === 0) {
      const retryAt = Math.min(
        ...entries.map((entry) => entry.state.cooldownUntil ?? Infinity),
      )
      const retryAfterSeconds = Number.isFinite(retryAt)
        ? Math.max(0, Math.ceil((retryAt - now) / 1000))
        : null
      throw new AwaError(
        'QUOTA_EXHAUSTED',
        'Every configured API key is cooling down or exhausted.',
        {
          retryAfterSeconds,
          keys: this.store.maskedKeys(),
          hint: 'Wait for the cooldown, add another key, or reset a key with POST /api/keys/:id/reset.',
        },
      )
    }
    const entry = usable[this.cursor % usable.length]
    this.cursor += 1
    return entry
  }

  async reportSuccess(id) {
    const entry = this.#entries().find((item) => item.id === id)
    if (!entry) return
    entry.state.status = 'available'
    entry.state.failures = 0
    entry.state.cooldownUntil = null
    entry.state.lastUsedAt = new Date().toISOString()
    entry.state.lastError = null
    if (id !== 'env') await this.store.saveKeys()
  }

  /**
   * @param {string} id
   * @param {{ status?: number, message?: string, retryAfterSeconds?: number, permanent?: boolean }} failure
   */
  async reportFailure(id, failure = {}) {
    const entry = this.#entries().find((item) => item.id === id)
    if (!entry) return
    entry.state.failures = (entry.state.failures ?? 0) + 1
    entry.state.lastUsedAt = new Date().toISOString()
    entry.state.lastError = {
      status: failure.status ?? null,
      message: (failure.message ?? 'request failed').slice(0, 500),
      at: new Date().toISOString(),
    }
    const permanent =
      failure.permanent === true ||
      entry.state.failures >= this.maxFailures
    if (permanent) {
      entry.state.status = 'exhausted'
      entry.state.cooldownUntil = null
    } else {
      const cooldownMs =
        Math.max(
          failure.retryAfterSeconds ?? this.cooldownSeconds,
          this.cooldownSeconds,
        ) * 1000
      entry.state.status = 'cooling'
      entry.state.cooldownUntil = Date.now() + cooldownMs
    }
    if (id !== 'env') await this.store.saveKeys()
  }
}
