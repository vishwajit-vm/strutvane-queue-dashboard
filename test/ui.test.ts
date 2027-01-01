/**
 * The page and its assets: no inline script or style, a nonce-based CSP, escaped attributes, and a
 * script that only ever renders data with `textContent` (no `innerHTML`, `eval` or friends).
 */
import { describe, expect, it } from 'vitest'
import { SCRIPT, STYLE } from '../src/ui/assets.ts'
import { escapeHtml, pageCsp, renderPage } from '../src/ui/page.ts'

const options = {
  nonce: 'n0nce+/=',
  basePath: '/_strutvane/queues',
  csrf: '1800000000000.abc_-',
  pollSeconds: 5,
  assetVersion: 'v1',
}

describe('the page', () => {
  const html = renderPage(options)

  it('has no inline script, inline style, event handler or javascript: URL', () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
    expect(scripts).toHaveLength(1)
    for (const [, attrs, body] of scripts) {
      expect(attrs).toContain('src="/_strutvane/queues/assets/app.js?v=v1"')
      expect(attrs).toContain('nonce="n0nce+/="')
      expect(body?.trim()).toBe('')
    }
    expect(html).not.toMatch(/<style\b/)
    expect(html).not.toMatch(/\sstyle=/)
    expect(html).not.toMatch(/\son[a-z]+=/i)
    expect(html).not.toMatch(/javascript:/i)
    expect(html).toContain(
      '<link rel="stylesheet" href="/_strutvane/queues/assets/app.css?v=v1" nonce="n0nce+/=">',
    )
  })

  it('passes values through escaped attributes', () => {
    const hostile = renderPage({
      ...options,
      basePath: '/q"><script>alert(1)</script>',
      csrf: '"><img src=x onerror=1>',
    })
    expect(hostile).not.toContain('<script>alert(1)')
    expect(hostile).not.toContain('<img src=x')
    expect(hostile).toContain('data-base="/q&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"')
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;')
  })

  it('carries the CSRF token and poll interval for the script', () => {
    expect(html).toContain('<meta name="queue-dashboard-csrf" content="1800000000000.abc_-">')
    expect(html).toContain('data-poll="5"')
  })

  it('locks the CSP to the nonce, same-origin fetch and no framing', () => {
    const csp = pageCsp('abc')
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("script-src 'nonce-abc'")
    expect(csp).toContain("style-src 'nonce-abc'")
    expect(csp).toContain("connect-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("form-action 'none'")
    expect(csp).not.toContain('unsafe')
  })
})

describe('the script', () => {
  it('never uses HTML sinks or dynamic code', () => {
    for (const sink of [
      'innerHTML',
      'outerHTML',
      'insertAdjacentHTML',
      'document.write',
      'eval(',
      'new Function',
      "setTimeout('",
      "setAttribute('style",
      '.style.',
    ])
      expect(SCRIPT, sink).not.toContain(sink)
  })

  it('renders with textContent and sends the CSRF header on POST', () => {
    expect(SCRIPT).toContain('textContent')
    expect(SCRIPT).toContain("'x-queue-dashboard-csrf': csrf")
    expect(SCRIPT).toContain("credentials: 'same-origin'")
  })

  it("echoes the framework's XSRF-TOKEN cookie in X-XSRF-TOKEN on POST (#23)", () => {
    expect(SCRIPT).toContain("headers['x-xsrf-token'] = xsrf")
    // Run the script's own cookie reader against a few cookie strings.
    const source = /function xsrfToken\(\) \{[\s\S]*?\n {2}\}\n/.exec(SCRIPT)?.[0]
    expect(source).toBeDefined()
    const read = (cookie: string): unknown =>
      new Function('document', `${source ?? ''}\nreturn xsrfToken();`)({ cookie })
    expect(read('a=1; XSRF-TOKEN=ab%2Bc; b=2')).toBe('ab+c')
    expect(read('XSRF-TOKEN=plain')).toBe('plain')
    expect(read('MY-XSRF-TOKEN=x; other=1')).toBe('')
    expect(read('XSRF-TOKEN=%E0%A4')).toBe('')
    expect(read('')).toBe('')
  })

  it('is valid JavaScript', () => {
    expect(() => new Function(SCRIPT)).not.toThrow()
  })

  it('has light and dark themes and no remote resources in the stylesheet', () => {
    expect(STYLE).toContain('prefers-color-scheme:dark')
    expect(STYLE).not.toMatch(/url\(|@import/)
  })
})
