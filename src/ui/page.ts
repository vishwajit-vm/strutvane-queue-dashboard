/**
 * The dashboard's HTML page: a shell with **no inline script and no inline style**. The script
 * and stylesheet are same-origin files (`<base>/assets/app.js`, `app.css`) that carry a
 * per-response CSP nonce, so nothing else can run or style the page, not even markup that slipped
 * into a job name (which the script only ever renders with `textContent`).
 *
 * The values the script needs (base path, refresh interval, CSRF token) reach it through escaped
 * `data-` and `<meta>` attributes, never by string concatenation into code.
 *
 * @module
 */

/**
 * Escape text for an HTML attribute value or text node.
 *
 * @example
 * escapeHtml('<b>') // '&lt;b&gt;'
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** What the page needs. */
export interface PageOptions {
  readonly nonce: string
  readonly basePath: string
  readonly csrf: string
  readonly pollSeconds: number
  /** A version string for the asset URLs, so a new release is never served from cache. */
  readonly assetVersion: string
}

/**
 * The page's CSP: only the nonce'd script and stylesheet, `fetch` to this origin, no frames, no
 * forms, no base-URI changes.
 *
 * @example
 * pageCsp('abc') // "default-src 'none'; script-src 'nonce-abc'; …"
 */
export function pageCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

const TABS: readonly (readonly [string, string])[] = [
  ['overview', 'Overview'],
  ['jobs', 'Jobs'],
  ['completed', 'Completed'],
  ['failed', 'Failed'],
  ['batches', 'Batches'],
  ['workers', 'Workers'],
  ['schedule', 'Schedule'],
]

/**
 * Render the page.
 *
 * @example
 * renderPage({ nonce, basePath: '/_strutvane/queues', csrf, pollSeconds: 5, assetVersion: '1' })
 */
export function renderPage(options: PageOptions): string {
  const base = escapeHtml(options.basePath)
  const nonce = escapeHtml(options.nonce)
  const version = encodeURIComponent(options.assetVersion)
  const tabs = TABS.map(
    ([id, label]) =>
      `<button type="button" role="tab" id="tab-${id}" data-tab="${id}" aria-selected="false" aria-controls="view">${label}</button>`,
  ).join('')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta name="queue-dashboard-csrf" content="${escapeHtml(options.csrf)}">
<title>Queues</title>
<link rel="stylesheet" href="${base}/assets/app.css?v=${version}" nonce="${nonce}">
</head>
<body data-base="${base}" data-poll="${options.pollSeconds}">
<a class="skip" href="#view">Skip to content</a>
<header>
<div class="brand"><h1>Queues</h1><span id="scope" class="pill" hidden></span></div>
<nav role="tablist" aria-label="Dashboard sections">${tabs}</nav>
<div class="tools"><button type="button" id="pause" aria-pressed="false">Pause</button></div>
</header>
<main>
<p id="status" class="status" role="status" aria-live="polite"></p>
<section id="view" role="tabpanel" tabindex="-1" aria-labelledby="tab-overview"></section>
</main>
<dialog id="detail" aria-labelledby="detail-title"><div class="dialog-head"><h2 id="detail-title">Job</h2><button type="button" class="close" data-close="detail" aria-label="Close">Close</button></div><div id="detail-body"></div></dialog>
<dialog id="confirm" aria-labelledby="confirm-title"><h2 id="confirm-title">Are you sure?</h2><p id="confirm-text"></p><label id="confirm-phrase-label" hidden>Type <code id="confirm-phrase"></code> to confirm<input id="confirm-input" autocomplete="off" spellcheck="false"></label><div class="actions"><button type="button" data-close="confirm">Cancel</button><button type="button" id="confirm-go" class="danger">Confirm</button></div></dialog>
<script src="${base}/assets/app.js?v=${version}" nonce="${nonce}" defer></script>
</body>
</html>
`
}
