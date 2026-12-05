/**
 * Redaction for what the dashboard shows: job payloads, error messages and stacks.
 *
 * **Why again?** The framework already refuses secret-looking keys at dispatch and redacts stored
 * errors (RFC-0006 §2, §7.2). But a jobs table is data anyone with database access can edit, old
 * rows predate rules, and "secret" isn't the only thing an operator shouldn't see: apps add their
 * own personal-data keys (`email`, `phone`) through `redact` in `config/queue-dashboard.ts`. So the
 * dashboard redacts on the way out, every time, with the framework's own key matcher plus those
 * keys, and bounds what it sends so one huge payload can't stall the page:
 *
 * - **Keys** that look sensitive (`password`, `token`, `apiKey`, `cardNumber`, …, the framework's
 *   list, plus `extraKeys`) have their value replaced by `[REDACTED]`, at any depth. Keys are data
 *   too (a map keyed by e-mail address or token), so every key is itself run through the text
 *   redactor and cut to {@link MAX_KEY_LENGTH} characters.
 * - **Strings** are scanned for secrets in free text: `Bearer`/`Basic` credentials, credentials
 *   in URLs (`scheme://user:pass@host`), sensitive `key=value` / `key: value` / `"key":"value"`
 *   pairs, and JSON Web Tokens. Then they are cut to `maxString` characters.
 * - **Shape** is bounded: depth, items per array or object, and a total character budget; what
 *   falls outside is replaced by a marker, never silently dropped.
 *
 * @module
 */
import { DEFAULT_SENSITIVE_KEYS, REDACTED, sensitiveKeyMatcher } from '@strutvane/framework/core'

/** What replaces content cut for depth or size. */
export const ELIDED = '[…]'

/** Longest object key shown, in characters (after redaction). */
export const MAX_KEY_LENGTH = 128

/**
 * Redaction options.
 *
 * @example
 * const options: RedactOptions = { extraKeys: ['email', 'phone'] }
 */
export interface RedactOptions {
  /** More key fragments to redact (matched like the framework's: case and separators ignored). */
  readonly extraKeys?: readonly string[]
  /** Longest string kept, in characters. Default 500. */
  readonly maxString?: number
  /** Deepest nesting shown. Default 8. */
  readonly maxDepth?: number
  /** Items shown per array or object. Default 50. */
  readonly maxItems?: number
  /** Total characters of string content shown per value. Default 16,000. */
  readonly maxChars?: number
}

/**
 * A configured redactor.
 *
 * @example
 * const redactor = createRedactor({ extraKeys: ['email'] })
 * redactor.value({ email: 'a@b.c', id: 1 }) // { email: '[REDACTED]', id: 1 }
 */
export interface Redactor {
  /** Redact and bound any JSON-like value. */
  value(data: unknown): unknown
  /** Redact and bound free text (an error message or stack). */
  text(text: string, max?: number): string
  /** Is this key sensitive? */
  sensitive(key: string): boolean
}

/** A JWT: three base64url parts, the first two starting with `{"` encoded (`eyJ`). */
const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g
const AUTH_VALUE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/]+):([^\s@/]+)@/gi
/**
 * The key half of a `key=value` / `key: value` / `"key":"value"` / `(key)=(value)` pair (the last
 * is how PostgreSQL quotes a duplicate key). The lookbehind only lets a key start at a word
 * boundary, so a long run of letters is scanned once, not once per position. The value is read
 * separately ({@link PAIR_VALUE}) and only after a sensitive key, so text such as `a=a=a=…` costs
 * one pass instead of one pass per pair (linear, not quadratic).
 */
const PAIR_KEY = /(?<![\w.-])(["']?)([A-Za-z_][\w.-]*)\1(\)?)(\s*[:=]\s*)/g
/** A pair's value, matched right where its key ended (sticky). */
const PAIR_VALUE = /"[^"]*"|'[^']*'|[^\s,;&)}\]]+/y

/**
 * Create a redactor (see the module docs).
 *
 * @example
 * createRedactor().text('login failed: password=hunter2') // 'login failed: password=[REDACTED]'
 */
export function createRedactor(options: RedactOptions = {}): Redactor {
  const isSensitive = sensitiveKeyMatcher([...DEFAULT_SENSITIVE_KEYS, ...(options.extraKeys ?? [])])
  const maxString = positive(options.maxString, 500)
  const maxDepth = positive(options.maxDepth, 8)
  const maxItems = positive(options.maxItems, 50)
  const maxChars = positive(options.maxChars, 16_000)

  const text = (input: string, max: number = maxString): string => {
    // Redact before cutting (a cut could split a secret and hide it from the patterns), but scan
    // a bounded prefix so a megabyte string can't cost a megabyte of regex work.
    const head = input.length > max * 2 + 256 ? input.slice(0, max * 2 + 256) : input
    const redacted = redactPairs(
      head
        .replace(JWT, REDACTED)
        .replace(AUTH_VALUE, (_m, scheme: string) => `${scheme} ${REDACTED}`)
        .replace(
          URL_CREDENTIALS,
          (_m, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`,
        ),
      isSensitive,
    )
    if (redacted.length <= max && head.length === input.length) return redacted
    const kept = redacted.slice(0, max)
    return `${kept}${ELIDED} (${input.length} characters)`
  }

  const value = (data: unknown): unknown => {
    let budget = maxChars
    const walk = (node: unknown, depth: number): unknown => {
      if (node === null || typeof node === 'boolean') return node
      if (typeof node === 'number') return Number.isFinite(node) ? node : String(node)
      if (typeof node === 'string') {
        if (budget <= 0) return ELIDED
        const out = text(node, Math.min(maxString, Math.max(budget, 16)))
        budget -= out.length
        return out
      }
      if (typeof node !== 'object') return ELIDED
      if (depth >= maxDepth) return ELIDED
      if (Array.isArray(node)) {
        const items: unknown[] = node.slice(0, maxItems).map((item) => walk(item, depth + 1))
        if (node.length > maxItems) items.push(`${ELIDED} (${node.length - maxItems} more)`)
        return items
      }
      const entries: [string, unknown][] = []
      const keys = Object.keys(node)
      for (const key of keys.slice(0, maxItems)) {
        // Sensitivity is decided on the real key; what is shown is the key redacted and bounded.
        const shown = text(key, MAX_KEY_LENGTH)
        budget -= shown.length
        const child = (node as Record<string, unknown>)[key]
        entries.push([shown, isSensitive(key) ? REDACTED : walk(child, depth + 1)])
      }
      if (keys.length > maxItems) entries.push([ELIDED, `${keys.length - maxItems} more`])
      // fromEntries defines own properties, so a "__proto__" key stays plain data.
      return Object.fromEntries(entries)
    }
    return walk(data, 0)
  }

  return { value, text, sensitive: isSensitive }
}

/**
 * Redact the values of `key=value`-style pairs whose key is sensitive. After a pair whose key
 * isn't, the scan goes on inside its value (`failed: password=x` hides `password`'s value).
 */
function redactPairs(input: string, isSensitive: (key: string) => boolean): string {
  const keys = new RegExp(PAIR_KEY.source, 'g')
  const values = new RegExp(PAIR_VALUE.source, 'y')
  let out = ''
  let copied = 0
  for (let match = keys.exec(input); match !== null; match = keys.exec(input)) {
    const keyEnd = match.index + match[0].length
    if (!isSensitive(match[2] ?? '')) continue
    values.lastIndex = keyEnd
    const value = values.exec(input)
    if (value === null) continue
    out += `${input.slice(copied, keyEnd)}${REDACTED}`
    copied = keyEnd + value[0].length
    keys.lastIndex = copied
  }
  return out + input.slice(copied)
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback
}
