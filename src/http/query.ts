/**
 * Query-string parsing for the API: every parameter is checked against a strict pattern and a
 * length limit, and unknown parameters are refused, so nothing unexpected reaches a query.
 *
 * Cursors are opaque to clients: the last scanned row's position (`{ t, id }`), sealed with
 * AES-256-GCM under a keyring subkey and bound to the caller ({@link cursorCodec}). Sealed, because
 * a tenant-scoped list may stop on another tenant's row, and a plain position would reveal that
 * row's id and time. Bound, so a cursor handed to someone else is refused. They are positions,
 * not permissions: a cursor never widens what the caller may see.
 *
 * @module
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { QueueDashboardError } from '../errors.ts'
import type { ListPosition } from '../metrics/store.ts'

/** Job ids, batch ids. */
export const ID_PATTERN: RegExp = /^[A-Za-z0-9._:-]{1,64}$/
/** Connection and queue names. */
export const NAME_PATTERN: RegExp = /^[A-Za-z0-9._:-]{1,64}$/
/** Job names. */
export const JOB_PATTERN: RegExp = /^[A-Za-z0-9._:/@-]{1,128}$/

/** The largest page. */
export const MAX_LIMIT = 100
/** The default page. */
export const DEFAULT_LIMIT = 25

/** The overview windows, in milliseconds. */
export const WINDOWS: Readonly<Record<string, number>> = Object.freeze({
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
})

function bad(detail: string): QueueDashboardError {
  return new QueueDashboardError('queue_dashboard_invalid_query', detail)
}

/**
 * A validated view of a query string: read each allowed parameter once; anything else is refused.
 *
 * @example
 * const query = new QueryReader(url.searchParams, ['queue', 'limit'])
 */
export class QueryReader {
  readonly #params: URLSearchParams

  constructor(params: URLSearchParams, allowed: readonly string[]) {
    const known = new Set(allowed)
    const seen = new Set<string>()
    for (const key of params.keys()) {
      if (!known.has(key)) throw bad(`unknown parameter "${key.slice(0, 32)}"`)
      if (seen.has(key)) throw bad(`parameter "${key}" given twice`)
      seen.add(key)
    }
    this.#params = params
  }

  /** An optional string matching `pattern`. */
  string(name: string, pattern: RegExp): string | undefined {
    const value = this.#params.get(name)
    if (value === null || value === '') return undefined
    if (!pattern.test(value)) throw bad(`${name} has characters or a length that is not allowed`)
    return value
  }

  /** An optional value from a fixed list. */
  oneOf<TValue extends string>(name: string, values: readonly TValue[]): TValue | undefined {
    const value = this.#params.get(name)
    if (value === null || value === '') return undefined
    const found = values.find((candidate) => candidate === value)
    if (found === undefined) throw bad(`${name} must be one of: ${values.join(', ')}`)
    return found
  }

  /** The page size (1–100, default 25). */
  limit(): number {
    const value = this.#params.get('limit')
    if (value === null || value === '') return DEFAULT_LIMIT
    if (!/^\d{1,3}$/.test(value)) throw bad(`limit must be a whole number from 1 to ${MAX_LIMIT}`)
    const limit = Number(value)
    if (limit < 1 || limit > MAX_LIMIT)
      throw bad(`limit must be a whole number from 1 to ${MAX_LIMIT}`)
    return limit
  }

  /** The cursor, if any, opened with `open` (default: the plain format, {@link decodeCursor}). */
  cursor(open: (text: string) => ListPosition = decodeCursor): ListPosition | undefined {
    const value = this.#params.get('cursor')
    if (value === null || value === '') return undefined
    if (value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw bad('cursor is not valid')
    return open(value)
  }
}

/**
 * Encode a list position as an opaque cursor.
 *
 * @example
 * encodeCursor({ t: 1700000000000, id: 'abc' }) // 'eyJ0Ijox…'
 */
export function encodeCursor(position: ListPosition): string {
  return Buffer.from(JSON.stringify({ t: position.t, id: position.id }), 'utf8').toString(
    'base64url',
  )
}

/**
 * Decode and check a cursor.
 *
 * @throws QueueDashboardError `queue_dashboard_invalid_query` for anything that isn't one
 * @example
 * decodeCursor(encodeCursor({ t: 1, id: 'a' })) // { t: 1, id: 'a' }
 */
export function decodeCursor(value: string): ListPosition {
  if (value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) throw bad('cursor is not valid')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    throw bad('cursor is not valid')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw bad('cursor is not valid')
  const t: unknown = Reflect.get(parsed, 't')
  const id: unknown = Reflect.get(parsed, 'id')
  if (
    typeof t !== 'number' ||
    !Number.isSafeInteger(t) ||
    typeof id !== 'string' ||
    !ID_PATTERN.test(id) ||
    Object.keys(parsed).length !== 2
  )
    throw bad('cursor is not valid')
  return { t, id }
}

/**
 * Seals and opens cursors for one caller.
 *
 * @example
 * const cursors = cursorCodec(key, csrfSubject(actor))
 * cursors.open(cursors.seal({ t: 1, id: 'a' })) // { t: 1, id: 'a' }
 */
export interface CursorCodec {
  seal(position: ListPosition): string
  open(text: string): ListPosition
}

const IV_BYTES = 12
const TAG_BYTES = 16

/**
 * A cursor codec: AES-256-GCM with a key derived (HKDF) from `key`, and `subject` (who the cursor
 * was issued to) as additional authenticated data.
 *
 * @throws QueueDashboardError `queue_dashboard_invalid_query` from `open` for a cursor that wasn't
 *   sealed by this key for this subject
 * @example
 * const cursors = cursorCodec(keyring.derive('queue-dashboard-csrf'), 'user:u1:')
 */
export function cursorCodec(key: Uint8Array, subject: string): CursorCodec {
  const aesKey = Buffer.from(hkdfSync('sha256', key, '', 'strutvane-queue-dashboard-cursor', 32))
  const aad = Buffer.from(subject, 'utf8')
  return {
    seal(position) {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', aesKey, iv)
      cipher.setAAD(aad)
      const body = Buffer.concat([cipher.update(encodeCursor(position), 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
    },
    open(text) {
      const raw = Buffer.from(text, 'base64url')
      if (raw.length <= IV_BYTES + TAG_BYTES) throw bad('cursor is not valid')
      let plain: string
      try {
        const decipher = createDecipheriv('aes-256-gcm', aesKey, raw.subarray(0, IV_BYTES))
        decipher.setAAD(aad)
        decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
        plain = Buffer.concat([
          decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
          decipher.final(),
        ]).toString('utf8')
      } catch {
        throw bad('cursor is not valid')
      }
      return decodeCursor(plain)
    },
  }
}
