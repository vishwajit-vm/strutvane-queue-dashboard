/**
 * Query parsing and cursors (attack-style and fuzzed): unknown or repeated parameters, values
 * outside their pattern, limits out of range, and cursors that are not ours are all refused with
 * `queue_dashboard_invalid_query`; nothing else ever throws.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isQueueDashboardError } from '../src/errors.ts'
import {
  cursorCodec,
  DEFAULT_LIMIT,
  decodeCursor,
  encodeCursor,
  ID_PATTERN,
  JOB_PATTERN,
  NAME_PATTERN,
  QueryReader,
} from '../src/http/query.ts'

const reader = (query: string, allowed: readonly string[]) =>
  new QueryReader(new URLSearchParams(query), allowed)

function refused(run: () => unknown): void {
  try {
    run()
  } catch (error) {
    expect(isQueueDashboardError(error)).toBe(true)
    expect((error as { code: string }).code).toBe('queue_dashboard_invalid_query')
    return
  }
  throw new Error('expected a refusal')
}

describe('QueryReader', () => {
  it('reads allowed parameters', () => {
    const q = reader('queue=mail&limit=10&state=delayed', ['queue', 'limit', 'state'])
    expect(q.string('queue', NAME_PATTERN)).toBe('mail')
    expect(q.limit()).toBe(10)
    expect(q.oneOf('state', ['pending', 'delayed'])).toBe('delayed')
    expect(reader('', ['limit']).limit()).toBe(DEFAULT_LIMIT)
    expect(reader('queue=', ['queue']).string('queue', NAME_PATTERN)).toBeUndefined()
    expect(reader('state=', ['state']).oneOf('state', ['a'])).toBeUndefined()
    expect(reader('', ['cursor']).cursor()).toBeUndefined()
  })

  it('refuses unknown and repeated parameters', () => {
    refused(() => reader('evil=1', ['queue']))
    refused(() => reader('queue=a&queue=b', ['queue']))
  })

  it('refuses values outside their pattern or list, and bad limits', () => {
    refused(() => reader("queue=a'b", ['queue']).string('queue', NAME_PATTERN))
    refused(() => reader(`queue=${'a'.repeat(65)}`, ['queue']).string('queue', NAME_PATTERN))
    refused(() => reader('job=%3Cscript%3E', ['job']).string('job', JOB_PATTERN))
    refused(() => reader('state=all', ['state']).oneOf('state', ['pending']))
    for (const limit of ['0', '101', '-1', '1e2', 'abc', '1000'])
      refused(() => reader(`limit=${limit}`, ['limit']).limit())
  })
})

describe('cursors', () => {
  it('round-trip', () => {
    const position = { t: 1_800_000_000_000, id: '0193f-abc' }
    expect(decodeCursor(encodeCursor(position))).toEqual(position)
    expect(reader(`cursor=${encodeCursor(position)}`, ['cursor']).cursor()).toEqual(position)
  })

  it('refuse anything that is not one of ours', () => {
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    for (const cursor of [
      'not base64!',
      'a'.repeat(300),
      Buffer.from('not json').toString('base64url'),
      b64([1, 2]),
      b64(null),
      b64({ t: 'x', id: 'a' }),
      b64({ t: 1.5, id: 'a' }),
      b64({ t: 1, id: "a' OR 1=1" }),
      b64({ t: 1, id: 'a', extra: true }),
      b64({ t: Number.MAX_SAFE_INTEGER + 2, id: 'a' }),
    ])
      refused(() => decodeCursor(cursor))
  })

  it('either decode to a valid position or are refused, for any input (fuzz)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.base64String(),
          fc.jsonValue().map((v) => Buffer.from(JSON.stringify(v)).toString('base64url')),
        ),
        (input) => {
          try {
            const position = decodeCursor(input)
            expect(Number.isSafeInteger(position.t)).toBe(true)
            expect(ID_PATTERN.test(position.id)).toBe(true)
          } catch (error) {
            expect(isQueueDashboardError(error)).toBe(true)
          }
        },
      ),
      { numRuns: 500 },
    )
  })

  it('QueryReader never throws anything but a dashboard error (fuzz)', () => {
    fc.assert(
      fc.property(fc.string(), (query) => {
        try {
          const q = reader(query, ['queue', 'job', 'limit', 'cursor', 'state'])
          q.string('queue', NAME_PATTERN)
          q.string('job', JOB_PATTERN)
          q.limit()
          q.cursor()
          q.oneOf('state', ['pending'])
        } catch (error) {
          expect(isQueueDashboardError(error)).toBe(true)
        }
      }),
      { numRuns: 500 },
    )
  })
})

describe('sealed cursors', () => {
  const key = new Uint8Array(32).fill(3)

  it('round-trip for the caller they were issued to, and hide the position', () => {
    const codec = cursorCodec(key, 'user-1')
    const sealed = codec.seal({ t: 1_800_000_000_000, id: 'other-tenant-job' })
    expect(Buffer.from(sealed, 'base64url').toString('latin1')).not.toContain('other-tenant-job')
    expect(codec.open(sealed)).toEqual({ t: 1_800_000_000_000, id: 'other-tenant-job' })
    expect(codec.seal({ t: 1, id: 'a' })).not.toBe(codec.seal({ t: 1, id: 'a' }))
    expect(reader(`cursor=${sealed}`, ['cursor']).cursor(codec.open)).toEqual({
      t: 1_800_000_000_000,
      id: 'other-tenant-job',
    })
  })

  it("refuse another caller's, another key's, a tampered, a short or a plain cursor", () => {
    const sealed = cursorCodec(key, 'user-1').seal({ t: 1, id: 'a' })
    const mine = cursorCodec(key, 'user-2')
    refused(() => mine.open(sealed))
    refused(() => cursorCodec(new Uint8Array(32).fill(4), 'user-1').open(sealed))
    const raw = Buffer.from(sealed, 'base64url')
    raw[raw.length - 1] = (raw.at(-1) ?? 0) ^ 1
    refused(() => cursorCodec(key, 'user-1').open(raw.toString('base64url')))
    refused(() => mine.open('abc'))
    refused(() => mine.open(encodeCursor({ t: 1, id: 'a' })))
    refused(() => reader(`cursor=${'a'.repeat(600)}`, ['cursor']).cursor(mine.open))
    refused(() => reader('cursor=a.b', ['cursor']).cursor(mine.open))
  })
})
