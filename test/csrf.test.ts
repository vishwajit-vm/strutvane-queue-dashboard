/**
 * The dashboard's CSRF token and same-origin check: bound to the actor and an expiry, signed with
 * a keyring subkey (previous keys still verify), refused when forged, expired, from far in the
 * future, issued to someone else, or garbled.
 */
import { randomBytes } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  CSRF_TTL_MS,
  crossOriginReason,
  csrfSubject,
  hostOrigin,
  issueCsrfToken,
  verifyCsrfToken,
} from '../src/csrf.ts'
import { ACTORS, TENANT_A } from './helpers/app.ts'

const key = randomBytes(32)
const now = 1_800_000_000_000

describe('CSRF tokens', () => {
  it('verify for the subject they were issued to, until they expire', () => {
    const subject = csrfSubject(ACTORS.platformAdmin)
    const token = issueCsrfToken(key, subject, now)
    expect(verifyCsrfToken([key], subject, token, now)).toBe(true)
    expect(verifyCsrfToken([key], subject, token, now + CSRF_TTL_MS - 1)).toBe(true)
    expect(verifyCsrfToken([key], subject, token, now + CSRF_TTL_MS)).toBe(false)
  })

  it('are refused for another actor, another tenant or local mode', () => {
    const token = issueCsrfToken(key, csrfSubject(ACTORS.platformAdmin), now)
    expect(verifyCsrfToken([key], csrfSubject(ACTORS.platformViewer), token, now)).toBe(false)
    expect(
      verifyCsrfToken([key], csrfSubject({ ...ACTORS.platformAdmin, tenantId: 'x' }), token, now),
    ).toBe(false)
    expect(verifyCsrfToken([key], csrfSubject(null), token, now)).toBe(false)
    expect(csrfSubject(null)).toBe('local')
    expect(csrfSubject(ACTORS.tenantAAdmin)).toBe(JSON.stringify(['user', 'a-1', TENANT_A]))
    // Ids containing a separator never collide with another actor's subject.
    expect(csrfSubject({ ...ACTORS.platformAdmin, id: 'a:b' })).not.toBe(
      csrfSubject({ ...ACTORS.platformAdmin, id: 'a', tenantId: 'b' }),
    )
  })

  it('still verify under a previous key (key rotation), never under an unrelated one', () => {
    const old = randomBytes(32)
    const subject = csrfSubject(ACTORS.platformAdmin)
    const token = issueCsrfToken(old, subject, now)
    expect(verifyCsrfToken([key, old], subject, token, now)).toBe(true)
    expect(verifyCsrfToken([key], subject, token, now)).toBe(false)
  })

  it('refuse malformed, oversized and far-future tokens', () => {
    const subject = csrfSubject(ACTORS.platformAdmin)
    const valid = issueCsrfToken(key, subject, now)
    const mac = valid.slice(valid.indexOf('.') + 1)
    for (const token of [
      null,
      undefined,
      '',
      '.',
      'abc',
      `x.${mac}`,
      `${now + 1}.`,
      `${'1'.repeat(17)}.${mac}`,
      `${valid}x`,
      'a'.repeat(300),
    ])
      expect(verifyCsrfToken([key], subject, token, now), String(token)).toBe(false)
    // An expiry beyond the TTL can't have been issued by us.
    const future = issueCsrfToken(key, subject, now + CSRF_TTL_MS)
    expect(verifyCsrfToken([key], subject, future, now)).toBe(false)
  })

  it('never verifies a random string (fuzz)', () => {
    const subject = csrfSubject(ACTORS.platformAdmin)
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (token) => {
        expect(verifyCsrfToken([key], subject, token, now)).toBe(false)
      }),
    )
  })
})

describe('crossOriginReason', () => {
  const url = 'http://app.example.test/_strutvane/queues/api/failed/retry'
  const post = (headers: Record<string, string>) => new Request(url, { method: 'POST', headers })

  it('accepts same-origin requests and requests without the headers', () => {
    expect(crossOriginReason(post({}))).toBeUndefined()
    expect(
      crossOriginReason(
        post({ origin: 'http://app.example.test', 'sec-fetch-site': 'same-origin' }),
      ),
    ).toBeUndefined()
  })

  it('refuses other origins, null origins and cross-site or same-site fetches', () => {
    expect(crossOriginReason(post({ origin: 'http://evil.test' }))).toBe('cross-origin request')
    expect(crossOriginReason(post({ origin: 'null' }))).toBe('cross-origin request')
    expect(crossOriginReason(post({ origin: 'https://app.example.test' }))).toBe(
      'cross-origin request',
    )
    expect(crossOriginReason(post({ 'sec-fetch-site': 'cross-site' }))).toBe('cross-site request')
    expect(crossOriginReason(post({ 'sec-fetch-site': 'same-site' }))).toBe('cross-site request')
    expect(crossOriginReason(post({ 'sec-fetch-site': 'none' }))).toBe('cross-site request')
  })

  it('accepts the origin the browser used when the request URL is the bind address (#23)', () => {
    // Behind the Docker dev port mapping the framework builds request URLs from the address it is
    // bound to, while the browser (and its Origin) says localhost.
    const docker = (headers: Record<string, string>) =>
      new Request('http://127.0.0.1:3000/_strutvane/queues/api/failed/retry', {
        method: 'POST',
        headers: { host: 'localhost:3000', ...headers },
      })
    expect(crossOriginReason(docker({ origin: 'http://localhost:3000' }))).toBeUndefined()
    expect(crossOriginReason(docker({ origin: 'http://127.0.0.1:3000' }))).toBeUndefined()
    // Only that host, scheme and port: everything else is still another origin.
    for (const origin of [
      'http://evil.test',
      'https://localhost:3000',
      'http://localhost:3001',
      'http://localhost',
      'http://admin.localhost:3000',
      'null',
    ])
      expect(crossOriginReason(docker({ origin }))).toBe('cross-origin request')
    expect(
      crossOriginReason(
        docker({ origin: 'http://localhost:3000', 'sec-fetch-site': 'cross-site' }),
      ),
    ).toBe('cross-site request')
  })

  it('never lets a malformed Host name another origin', () => {
    for (const host of [
      'evil.test/x',
      'user@evil.test',
      'evil.test?x',
      'evil.test#x',
      'evil .test',
      'evil.test\\x',
      '',
      'x'.repeat(256),
    ]) {
      expect(hostOrigin('http:', host)).toBeUndefined()
      const request = new Request('http://127.0.0.1:3000/x', { method: 'POST' })
      const headers = new Headers({ origin: 'http://evil.test' })
      expect(
        crossOriginReason({
          url: request.url,
          headers: new Headers([...headers, ['host', host]]),
        } as Request),
      ).toBe('cross-origin request')
    }
    expect(hostOrigin('http:', null)).toBeUndefined()
    expect(hostOrigin('ftp:', 'localhost')).toBeUndefined()
    expect(hostOrigin('http:', 'LocalHost:80')).toBe('http://localhost')
    expect(hostOrigin('https:', '[::1]:8443')).toBe('https://[::1]:8443')
  })

  it('refuses a request whose URL cannot be parsed', () => {
    expect(crossOriginReason({ url: '::', headers: new Headers() } as unknown as Request)).toBe(
      'invalid request URL',
    )
  })
})
