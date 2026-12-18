import { randomBytes } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

export const round = (value, digits = 3) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export const newId = (prefix, bytes = 6) =>
  `${prefix}_${randomBytes(bytes).toString('hex')}`

/** Write JSON atomically: a temp file in the same directory, then rename. */
export async function writeJsonAtomic(path, value, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    mode,
  })
  await rename(temporary, path)
}

/** Mask a secret for API output. Never returns the full value. */
export function maskSecret(secret) {
  const text = String(secret ?? '')
  if (text.length <= 8) return '••••••••'
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

export function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  )
}

export function percent(done, total) {
  if (!total) return 0
  return Math.min(100, Math.round((done / total) * 100))
}

/** Filesystem-safe base name that keeps Unicode letters (e.g. Persian). */
export function fileSlug(value, fallback = 'output') {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80)
  return text || fallback
}
