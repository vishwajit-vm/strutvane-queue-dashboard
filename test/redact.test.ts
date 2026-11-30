/**
 * Redaction of what the dashboard shows: sensitive keys at any depth, secrets in free text, the
 * app's own personal-data keys, and bounds on size and depth. Property tests show that a secret
 * planted under a sensitive key never survives, whatever surrounds it.
 */
import { REDACTED } from '@strutvane/framework/core'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createRedactor, ELIDED } from '../src/redact.ts'

describe('createRedactor().value', () => {
  const redactor = createRedactor({ extraKeys: ['email', 'phone'] })

  it('replaces sensitive keys at any depth, keeps the rest', () => {
    expect(
      redactor.value({
        orderId: 'o-1',
        password: 'hunter2',
        nested: { apiKey: 'k', list: [{ accessToken: 't', ok: 1 }] },
        customer: { email: 'a@example.test', Phone_Number: '+1 555', name: 'Ada' },
      }),
    ).toEqual({
      orderId: 'o-1',
      password: REDACTED,
      nested: { apiKey: REDACTED, list: [{ accessToken: REDACTED, ok: 1 }] },
      customer: { email: REDACTED, Phone_Number: REDACTED, name: 'Ada' },
    })
  })

  it('masks secrets inside strings', () => {
    const out = redactor.value({
      note: 'call with Bearer abc.def-ghi and password=hunter2 at https://user:pw@db.example.test/x',
      jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl',
    }) as Record<string, string>
    expect(out['note']).not.toContain('abc.def-ghi')
    expect(out['note']).not.toContain('hunter2')
    expect(out['note']).not.toContain(':pw@')
    expect(out['note']).toContain('user:[REDACTED]@db.example.test')
    expect(out['jwt']).toBe(REDACTED)
  })

  it('bounds strings, arrays, objects, depth and the total size', () => {
    const small = createRedactor({ maxString: 10, maxItems: 3, maxDepth: 2, maxChars: 40 })
    const out = small.value({
      a: 'x'.repeat(50),
      b: [1, 2, 3, 4],
      c: { d: { e: 1 } },
      z: 'more',
    }) as Record<string, unknown>
    expect(String(out['a'])).toContain(ELIDED)
    expect(String(out['a']).startsWith('xxxxxxxxxx')).toBe(true)
    expect(out['b']).toEqual([1, 2, 3, `${ELIDED} (1 more)`])
    expect(out['c']).toEqual({ d: ELIDED })
    expect(out[ELIDED]).toBe('1 more')
    const budget = createRedactor({ maxChars: 40 }).value({
      a: 'y'.repeat(9),
      b: 'y'.repeat(9),
      c: 'y'.repeat(9),
      d: 'y'.repeat(9),
      e: 'y'.repeat(9),
    }) as Record<string, unknown>
    expect(Object.values(budget)).toContain(ELIDED)
  })

  it('keeps a __proto__ key as plain data (no prototype change)', () => {
    const input = JSON.parse('{"__proto__":{"polluted":true},"x":1}') as unknown
    const out = redactor.value(input) as Record<string, unknown>
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(Object.hasOwn(out, '__proto__')).toBe(true)
  })

  it('turns values JSON cannot hold into text', () => {
    expect(redactor.value([Number.NaN, Number.POSITIVE_INFINITY, true, null])).toEqual([
      'NaN',
      'Infinity',
      true,
      null,
    ])
    expect(redactor.value(() => 1)).toBe(ELIDED)
    expect(redactor.value(10n)).toBe(ELIDED)
  })

  it('never lets a value under a sensitive key through (property)', () => {
    const keys = fc.constantFrom(
      'password',
      'api_key',
      'AccessToken',
      'secret',
      'cardNumber',
      'session',
      'email',
      'x-csrf-token',
    )
    fc.assert(
      fc.property(
        keys,
        fc.string({ minLength: 6 }).filter((s) => !s.includes('REDACTED')),
        fc.jsonValue(),
        (key, secret, noise) => {
          const value = { noise, deep: [{ [key]: secret }], [key]: { inner: secret } }
          const out = JSON.stringify(redactor.value(value))
          expect(out).not.toContain(JSON.stringify(secret))
        },
      ),
      { numRuns: 200 },
    )
  })

  it('always returns JSON-serialisable output (property)', () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(() => JSON.stringify(redactor.value(value))).not.toThrow()
      }),
      { numRuns: 300 },
    )
  })
})

describe('createRedactor().text', () => {
  const redactor = createRedactor()

  it('redacts pairs in several notations and keeps the message readable', () => {
    expect(redactor.text('login failed: password=hunter2')).toBe(
      `login failed: password=${REDACTED}`,
    )
    expect(redactor.text('{"token":"abc","user":"u1"}')).toBe(`{"token":${REDACTED},"user":"u1"}`)
    expect(redactor.text('Authorization: Basic dXNlcjpwYXNz')).not.toContain('dXNlcjpwYXNz')
    expect(redactor.text('secret: s3cr3t, next')).toBe(`secret: ${REDACTED}, next`)
  })

  it('redacts PostgreSQL-style (key)=(value) pairs for extra keys', () => {
    const out = createRedactor({ extraKeys: ['email'] }).text(
      'duplicate key value violates unique constraint: Key (email)=(alice@example.test) already exists.',
    )
    expect(out).not.toContain('alice@example.test')
    expect(out).toContain('Key (email)=[REDACTED]')
  })

  it('scans a long run of letters in linear time', () => {
    const started = performance.now()
    for (let i = 0; i < 20; i++) redactor.text('a'.repeat(16_256), 8000)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('cuts long text and says how long it was', () => {
    const out = redactor.text('a'.repeat(5000), 100)
    expect(out.length).toBeLessThan(140)
    expect(out).toContain('(5000 characters)')
  })

  it('stays fast on hostile input (no catastrophic backtracking)', () => {
    const started = performance.now()
    redactor.text(`${'a='.repeat(50_000)}${'Bearer '.repeat(10_000)}`, 2000)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('reports sensitive keys', () => {
    expect(redactor.sensitive('password')).toBe(true)
    expect(redactor.sensitive('orderId')).toBe(false)
  })

  it('falls back to defaults for invalid limits', () => {
    const odd = createRedactor({ maxString: -1, maxDepth: 0, maxItems: 1.5, maxChars: Number.NaN })
    expect(odd.text('x'.repeat(600))).toContain(ELIDED)
  })
})
