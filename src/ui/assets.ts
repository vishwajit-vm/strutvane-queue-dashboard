/**
 * The page's stylesheet and script, served as same-origin files under `<base>/assets/`.
 *
 * The script is plain ES2020 with no dependencies and no build step. **XSS rule:** every value
 * from the API is put on the page with `textContent` (or as an SVG attribute that holds numbers);
 * `innerHTML`, `insertAdjacentHTML`, `document.write` and `eval` are never used (`test/ui.test.ts`
 * checks the source). Element styles are set through classes, never `style` attributes, so the
 * strict CSP needs no `'unsafe-inline'`.
 *
 * @module
 */

/** The stylesheet. Light and dark themes from the OS, high contrast where asked. */
export const STYLE: string = `
:root{--bg:#f6f7f9;--panel:#fff;--text:#1b1d23;--muted:#5d6170;--border:#d8dae1;--accent:#2f5bd3;
--ok:#1d7a4c;--warn:#9a6200;--bad:#c0362c;--row:#f0f2f6;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#111318;--panel:#1a1c22;--text:#e8e9ee;--muted:#a1a4b2;
--border:#30333c;--accent:#8fa8ff;--ok:#6fd3a0;--warn:#f0b75a;--bad:#ff7b70;--row:#22252d;color-scheme:dark}}
@media (prefers-contrast:more){:root{--muted:var(--text);--border:var(--text)}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.skip{position:absolute;left:-999px}.skip:focus{left:8px;top:8px;background:var(--panel);padding:6px;z-index:9}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:10px 16px;
border-bottom:1px solid var(--border);background:var(--panel)}
.brand{display:flex;gap:8px;align-items:center}h1{font-size:16px;margin:0}h2{font-size:15px;margin:0 0 8px}
nav{display:flex;flex-wrap:wrap;gap:4px}
nav button{border:1px solid transparent;background:none}nav button[aria-selected=true]{border-color:var(--accent);color:var(--accent)}
main{padding:12px 16px;max-width:1440px;margin:0 auto}
button,input,select{font:inherit;color:var(--text);background:var(--panel);border:1px solid var(--border);border-radius:6px;
padding:4px 10px;min-height:32px}
button{cursor:pointer}button:disabled{opacity:.5;cursor:default}
button.danger{color:var(--bad);border-color:var(--bad)}button.link{border:0;background:none;color:var(--accent);padding:0;min-height:0;text-decoration:underline}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.status{color:var(--muted);font-size:12px;min-height:18px;margin:2px 0 8px}.status.error{color:var(--bad)}
.pill{font-size:11px;border:1px solid var(--border);border-radius:999px;padding:1px 8px;color:var(--muted)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:14px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:10px 12px}
.card .label{color:var(--muted);font-size:12px}.card .value{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}
.panel{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:14px;overflow-x:auto}
.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:end;margin-bottom:10px}
label{display:flex;flex-direction:column;gap:2px;font-size:12px;color:var(--muted)}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
caption{text-align:left;font-weight:600;padding:0 0 6px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:top;white-space:nowrap}
td.wrap{white-space:normal;word-break:break-word;min-width:200px}
tbody tr:hover{background:var(--row)}
.num{text-align:right}.muted{color:var(--muted)}.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
.mono{font-family:ui-monospace,Consolas,monospace;font-size:12px}
svg.chart{width:100%;height:140px;display:block}
svg.chart .processed{fill:none;stroke:var(--ok);stroke-width:2}svg.chart .failed{fill:none;stroke:var(--bad);stroke-width:2}
svg.chart .axis{stroke:var(--border)}
.legend{display:flex;gap:14px;font-size:12px;color:var(--muted)}
pre{margin:6px 0;padding:8px;background:var(--bg);border-radius:6px;overflow:auto;max-height:360px;font-size:12px;
font-family:ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:0 0 10px}dt{color:var(--muted)}dd{margin:0;word-break:break-word}
dialog{background:var(--panel);color:var(--text);border:1px solid var(--border);border-radius:12px;max-width:min(860px,94vw);width:100%}
dialog#confirm{max-width:460px}dialog::backdrop{background:rgba(0,0,0,.5)}
.dialog-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.actions{display:flex;gap:8px;justify-content:flex-end;margin-top:12px;flex-wrap:wrap}
progress{width:120px}
.more{margin-top:10px}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`

/** The script (see the module docs for the XSS rule). */
export const SCRIPT: string = `
(function () {
  'use strict';
  var body = document.body;
  var base = body.getAttribute('data-base') || '';
  var poll = Math.max(2, Number(body.getAttribute('data-poll')) || 5) * 1000;
  var csrfMeta = document.querySelector('meta[name="queue-dashboard-csrf"]');
  var csrf = csrfMeta ? csrfMeta.getAttribute('content') || '' : '';
  // The framework checks every cookie-authenticated POST itself, before the dashboard sees it, and
  // wants the session's token from the XSRF-TOKEN cookie echoed in X-XSRF-TOKEN (as @strutvane/ui
  // does); without it every action was refused with 419 "Page expired" in a real browser. Read on
  // every POST: the framework reissues the cookie when the session changes.
  function xsrfToken() {
    var parts = (document.cookie || '').split(';');
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf('=');
      if (eq === -1 || parts[i].slice(0, eq).trim() !== 'XSRF-TOKEN') continue;
      try { return decodeURIComponent(parts[i].slice(eq + 1).trim()); } catch (e) { return ''; }
    }
    return '';
  }
  var view = document.getElementById('view');
  var statusEl = document.getElementById('status');
  var session = null;
  var current = 'overview';
  var paused = false;
  var timer = null;
  var state = { window: '1h', connection: '', jobState: 'pending', queue: '', job: '', completed: 'processed' };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (key) {
      var value = attrs[key];
      if (value === undefined || value === null || value === false) return;
      if (key === 'text') node.textContent = String(value);
      else if (key === 'onclick') node.addEventListener('click', value);
      else if (key === 'onchange') node.addEventListener('change', value);
      else node.setAttribute(key, value === true ? '' : String(value));
    });
    (children || []).forEach(function (child) {
      if (child === null || child === undefined) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function say(message, error) {
    statusEl.textContent = message || '';
    statusEl.className = error ? 'status error' : 'status';
  }
  function fmtNum(value) { return value === undefined || value === null ? '–' : Number(value).toLocaleString(); }
  function fmtMs(value) {
    if (value === undefined || value === null) return '–';
    if (value < 1000) return Math.round(value) + ' ms';
    if (value < 60000) return (value / 1000).toFixed(1) + ' s';
    return (value / 60000).toFixed(1) + ' min';
  }
  function fmtRate(value) { return value === undefined || value === null ? '–' : (value * 100).toFixed(1) + '%'; }
  function fmtTime(ms) {
    if (!ms) return '–';
    var diff = Date.now() - ms;
    var abs = Math.abs(diff);
    var text = abs < 60000 ? Math.round(abs / 1000) + 's' : abs < 3600000 ? Math.round(abs / 60000) + 'm' : abs < 86400000 ? Math.round(abs / 3600000) + 'h' : Math.round(abs / 86400000) + 'd';
    return diff >= 0 ? text + ' ago' : 'in ' + text;
  }
  function timeCell(ms) { return el('td', { text: fmtTime(ms), title: ms ? new Date(ms).toISOString() : undefined }); }

  function query(params) {
    var parts = [];
    Object.keys(params).forEach(function (key) {
      var value = params[key];
      if (value !== undefined && value !== null && value !== '') parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }
  function problemText(data, status) {
    if (data && typeof data.title === 'string') return data.title + (data.detail ? ': ' + data.detail : '') + (data.hint ? ' ' + data.hint : '');
    return 'Request failed (' + status + ')';
  }
  function api(path, params) {
    return fetch(base + '/api/' + path + query(params || {}), { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (data) {
          if (!response.ok) throw new Error(problemText(data, response.status));
          return data;
        });
      });
  }
  function post(path, payload) {
    var headers = { 'content-type': 'application/json', accept: 'application/json', 'x-queue-dashboard-csrf': csrf };
    var xsrf = xsrfToken();
    if (xsrf) headers['x-xsrf-token'] = xsrf;
    return fetch(base + '/api/' + path, {
      method: 'POST', credentials: 'same-origin',
      headers: headers,
      body: JSON.stringify(payload)
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (data) {
        if (!response.ok) throw new Error(problemText(data, response.status));
        return data;
      });
    });
  }

  function table(caption, headers, rows) {
    var head = el('tr', null, headers.map(function (h) { return el('th', { scope: 'col', text: h }); }));
    return el('div', { class: 'panel' }, [el('table', null, [el('caption', { text: caption }), el('thead', null, [head]), el('tbody', null, rows)])]);
  }
  function emptyRow(columns, text) { return el('tr', null, [el('td', { colspan: String(columns), class: 'muted', text: text })]); }
  function card(label, value, cls) { return el('div', { class: 'card' }, [el('div', { class: 'label', text: label }), el('div', { class: 'value ' + (cls || ''), text: value })]); }

  function chart(series) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'chart'); svg.setAttribute('viewBox', '0 0 600 140'); svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Jobs processed and failed over time');
    var max = 1;
    series.forEach(function (p) { max = Math.max(max, Number(p.processed) || 0, Number(p.failed) || 0); });
    function line(key, cls) {
      var points = series.map(function (p, i) {
        var x = series.length <= 1 ? 0 : (i / (series.length - 1)) * 600;
        var y = 135 - ((Number(p[key]) || 0) / max) * 125;
        return x.toFixed(1) + ',' + y.toFixed(1);
      }).join(' ');
      var node = document.createElementNS(ns, 'polyline');
      node.setAttribute('class', cls); node.setAttribute('points', points);
      svg.appendChild(node);
    }
    var axis = document.createElementNS(ns, 'line');
    axis.setAttribute('class', 'axis'); axis.setAttribute('x1', '0'); axis.setAttribute('x2', '600'); axis.setAttribute('y1', '135'); axis.setAttribute('y2', '135');
    svg.appendChild(axis);
    line('processed', 'processed'); line('failed', 'failed');
    return el('div', { class: 'panel' }, [el('h2', { text: 'Throughput' }), svg,
      el('div', { class: 'legend' }, [el('span', { class: 'ok', text: 'processed' }), el('span', { class: 'bad', text: 'failed' }), el('span', { text: 'peak ' + max + ' / min' })])]);
  }

  function select(name, value, options, onchange) {
    return el('label', null, [name, el('select', { onchange: onchange }, options.map(function (o) {
      return el('option', { value: o[0], selected: o[0] === value, text: o[1] });
    }))]);
  }
  function input(name, value, onchange) {
    return el('label', null, [name, el('input', { value: value, onchange: onchange, autocomplete: 'off', spellcheck: 'false' })]);
  }
  function listableConnections() {
    return (session && session.connections || []).filter(function (c) { return c.listable; });
  }

  var renderers = {
    overview: function () {
      return api('overview', { window: state.window }).then(function (data) {
        var t = data.totals || {};
        var pending = 0;
        (data.queues || []).forEach(function (q) { pending += Number(q.pending) || 0; });
        var nodes = [
          el('div', { class: 'filters' }, [select('Window', state.window, [['15m', '15 minutes'], ['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days']], function (e) { state.window = e.target.value; refresh(); })]),
          el('div', { class: 'cards' }, [
            card('Jobs per minute', fmtNum(t.throughputPerMinute)),
            card('Processed', fmtNum(t.processed), 'ok'),
            card('Failed', fmtNum(t.failed), t.failed ? 'bad' : ''),
            card('Failure rate', fmtRate(t.failureRate), t.failureRate > 0.05 ? 'bad' : ''),
            card('Runtime p95', fmtMs(t.runtime && t.runtime.p95)),
            card('Waiting now', fmtNum(pending)),
            card('Active workers', fmtNum(data.workers && data.workers.active))
          ]),
          chart(data.series || [])
        ];
        if (data.metrics === false) nodes.unshift(el('p', { class: 'status error', text: 'Metrics are not available: run node strut migrate (the queue dashboard tables).' }));
        nodes.push(table('Queues', ['Connection', 'Queue', 'Pending', 'Delayed', 'Reserved', 'Wait', 'Jobs/min', 'Failure rate', 'p50', 'p95', 'p99'],
          (data.queues || []).length ? data.queues.map(function (q) {
            return el('tr', null, [el('td', { text: q.connection }), el('td', { text: q.queue }), el('td', { class: 'num', text: fmtNum(q.pending) }),
              el('td', { class: 'num', text: fmtNum(q.delayed) }), el('td', { class: 'num', text: fmtNum(q.reserved) }), el('td', { class: 'num', text: fmtMs(q.waitMs) }),
              el('td', { class: 'num', text: fmtNum(q.throughputPerMinute) }), el('td', { class: 'num' + (q.failureRate > 0.05 ? ' bad' : ''), text: fmtRate(q.failureRate) }),
              el('td', { class: 'num', text: fmtMs(q.runtime.p50) }), el('td', { class: 'num', text: fmtMs(q.runtime.p95) }), el('td', { class: 'num', text: fmtMs(q.runtime.p99) })]);
          }) : [emptyRow(11, 'No queue activity yet.')]));
        nodes.push(table('Jobs', ['Job', 'Queue', 'Processed', 'Failed', 'Failure rate', 'Average', 'p95', 'Max'],
          (data.jobs || []).length ? data.jobs.map(function (j) {
            return el('tr', null, [el('td', { class: 'mono', text: j.job }), el('td', { text: j.connection + ' / ' + j.queue }), el('td', { class: 'num', text: fmtNum(j.processed) }),
              el('td', { class: 'num', text: fmtNum(j.failed) }), el('td', { class: 'num', text: fmtRate(j.failureRate) }), el('td', { class: 'num', text: fmtMs(j.runtime.avg) }),
              el('td', { class: 'num', text: fmtMs(j.runtime.p95) }), el('td', { class: 'num', text: fmtMs(j.runtime.max) })]);
          }) : [emptyRow(8, 'No jobs ran in this window.')]));
        return nodes;
      });
    },
    jobs: function () {
      var connections = listableConnections();
      if (!state.connection && connections.length) state.connection = connections[0].name;
      var filters = el('div', { class: 'filters' }, [
        select('Connection', state.connection, connections.map(function (c) { return [c.name, c.name]; }), function (e) { state.connection = e.target.value; refresh(); }),
        select('State', state.jobState, [['pending', 'Pending'], ['delayed', 'Delayed'], ['reserved', 'Reserved']], function (e) { state.jobState = e.target.value; refresh(); }),
        input('Queue', state.queue, function (e) { state.queue = e.target.value.trim(); refresh(); }),
        input('Job', state.job, function (e) { state.job = e.target.value.trim(); refresh(); })
      ]);
      if (!connections.length) return Promise.resolve([filters, el('p', { class: 'muted', text: 'No queue connection keeps its jobs in the database, so jobs cannot be listed.' })]);
      return paged('jobs', { connection: state.connection, state: state.jobState, queue: state.queue, job: state.job }, ['Job', 'Queue', 'Attempts', 'Available', 'Created', ''], function (j) {
        return el('tr', null, [el('td', { class: 'mono' + (j.verified ? '' : ' warn'), text: j.job }), el('td', { text: j.queue }), el('td', { class: 'num', text: fmtNum(j.attempts) }),
          timeCell(j.availableAt), timeCell(j.createdAt), el('td', null, [detailButton(j.id)])]);
      }).then(function (nodes) { return [filters].concat(nodes); });
    },
    completed: function () {
      var filters = el('div', { class: 'filters' }, [
        select('Outcome', state.completed, [['processed', 'Processed'], ['failed', 'Failed'], ['released', 'Released (retry)'], ['skipped', 'Skipped']], function (e) { state.completed = e.target.value; refresh(); }),
        input('Queue', state.queue, function (e) { state.queue = e.target.value.trim(); refresh(); }),
        input('Job', state.job, function (e) { state.job = e.target.value.trim(); refresh(); })
      ]);
      return paged('completed', { status: state.completed, queue: state.queue, job: state.job }, ['Job', 'Queue', 'Attempt', 'Runtime', 'Error', 'When', ''], function (r) {
        return el('tr', null, [el('td', { class: 'mono', text: r.job }), el('td', { text: r.connection + ' / ' + r.queue }), el('td', { class: 'num', text: fmtNum(r.attempt) }),
          el('td', { class: 'num', text: fmtMs(r.durationMs) }), el('td', { class: 'mono bad', text: r.errorCode || '' }), timeCell(r.recordedAt), el('td', null, [detailButton(r.jobId)])]);
      }).then(function (nodes) { return [filters].concat(nodes); });
    },
    failed: function () {
      var manage = session && session.abilities && session.abilities.manage;
      var bar = el('div', { class: 'filters' }, [
        input('Queue', state.queue, function (e) { state.queue = e.target.value.trim(); refresh(); }),
        input('Job', state.job, function (e) { state.job = e.target.value.trim(); refresh(); }),
        manage ? el('button', { type: 'button', class: 'danger', text: session.tenant ? 'Flush my failed jobs' : 'Flush all failed jobs', onclick: flush }) : null
      ]);
      return paged('failed', { queue: state.queue, job: state.job }, ['Job', 'Queue', 'Error', 'Failed', ''], function (f) {
        var err = f.error || {};
        return el('tr', null, [el('td', { class: 'mono' + (f.verified ? '' : ' warn'), text: f.job }), el('td', { text: f.connection + ' / ' + f.queue }),
          el('td', { class: 'wrap' }, [el('span', { class: 'mono bad', text: err.code || err.name || '' }), ' ', el('span', { class: err.message ? '' : 'muted', text: err.message || (err.details === 'hidden' ? 'message hidden' : '') })]),
          timeCell(f.failedAt), el('td', null, [detailButton(f.id),
            manage ? el('button', { type: 'button', class: 'link', text: ' Retry', onclick: function () { act('retry', f.id); } }) : null,
            manage ? el('button', { type: 'button', class: 'link', text: ' Forget', onclick: function () { act('forget', f.id); } }) : null])]);
      }).then(function (nodes) { return [bar].concat(nodes); });
    },
    batches: function () {
      return paged('batches', {}, ['Name', 'Progress', 'Total', 'Pending', 'Failed', 'Created', 'State', ''], function (b) {
        var stateText = b.cancelledAt ? 'cancelled' : b.finishedAt ? 'finished' : 'running';
        return el('tr', null, [el('td', { text: b.name || '(unnamed)' }), el('td', null, [el('progress', { max: '100', value: String(b.progress), 'aria-label': b.progress + '%' }), ' ' + b.progress + '%']),
          el('td', { class: 'num', text: fmtNum(b.total) }), el('td', { class: 'num', text: fmtNum(b.pending) }), el('td', { class: 'num' + (b.failed ? ' bad' : ''), text: fmtNum(b.failed) }),
          timeCell(b.createdAt), el('td', { text: stateText }), el('td', null, [el('button', { type: 'button', class: 'link', text: 'Details', onclick: function () { openBatch(b.id); } })])]);
      });
    },
    workers: function () {
      return api('workers').then(function (data) {
        return [table('Workers (heartbeats from the last 24 hours)', ['Host', 'PID', 'Connection', 'Queues', 'Status', 'Processed', 'Failed', 'Last error', 'Started', 'Last seen'],
          (data.workers || []).length ? data.workers.map(function (w) {
            var cls = w.status === 'stale' ? 'warn' : w.status === 'stopped' ? 'muted' : 'ok';
            return el('tr', null, [el('td', { text: w.host }), el('td', { class: 'num', text: String(w.pid) }), el('td', { text: w.connection }), el('td', { text: w.queues }),
              el('td', { class: cls, text: w.status }), el('td', { class: 'num', text: fmtNum(w.processed) }), el('td', { class: 'num', text: fmtNum(w.failed) }),
              el('td', { class: 'mono', text: w.lastError || '' }), timeCell(w.startedAt), timeCell(w.lastSeenAt)]);
          }) : [emptyRow(10, 'No worker has reported in the last 24 hours. Start one with node strut queue:work.')])];
      });
    },
    schedule: function () {
      return api('schedule').then(function (data) {
        if (!data.available) return [el('p', { class: 'muted', text: 'The schedule is not connected. Bind a schedule source (see the README) to list scheduled tasks here.' })];
        return [table('Scheduled tasks', ['Task', 'Expression', 'Time zone', 'Next run', 'Last run', 'Last outcome'],
          (data.tasks || []).length ? data.tasks.map(function (t) {
            return el('tr', null, [el('td', { class: 'wrap', text: t.name + (t.description ? ' (' + t.description + ')' : '') }), el('td', { class: 'mono', text: t.expression }),
              el('td', { text: t.timezone || '' }), timeCell(t.nextRunAt), timeCell(t.lastRunAt), el('td', { class: t.lastOutcome === 'failed' ? 'bad' : '', text: t.lastOutcome || '' })]);
          }) : [emptyRow(6, 'No scheduled tasks.')])];
      });
    }
  };

  function paged(path, params, headers, row) {
    var holder = el('div');
    function load(cursor, tbody, more) {
      var p = Object.assign({}, params, { cursor: cursor || '' });
      return api(path, p).then(function (data) {
        var items = data.items || [];
        if (!cursor && !items.length) tbody.appendChild(emptyRow(headers.length, data.scanned >= 2000 ? 'Nothing found in the rows scanned; load more to keep looking.' : 'Nothing here.'));
        items.forEach(function (item) { tbody.appendChild(row(item)); });
        clear(more);
        if (data.next) more.appendChild(el('button', { type: 'button', text: 'Load more', onclick: function () { load(data.next, tbody, more).catch(function (e) { say(e.message, true); }); } }));
      });
    }
    var tbody = el('tbody');
    var more = el('div', { class: 'more' });
    holder.appendChild(el('div', { class: 'panel' }, [el('table', null, [el('caption', { text: headers[0] === 'Name' ? 'Batches' : 'Jobs' }),
      el('thead', null, [el('tr', null, headers.map(function (h) { return el('th', { scope: 'col', text: h }); }))]), tbody]), more]));
    return load('', tbody, more).then(function () { return [holder]; });
  }

  function detailButton(id) {
    return el('button', { type: 'button', class: 'link', text: 'Details', onclick: function () { openJob(id); } });
  }
  function dl(pairs) {
    var list = el('dl');
    pairs.forEach(function (pair) {
      if (pair[1] === undefined || pair[1] === null || pair[1] === '') return;
      list.appendChild(el('dt', { text: pair[0] }));
      list.appendChild(el('dd', { text: String(pair[1]) }));
    });
    return list;
  }
  function openDialog(id) {
    var dialog = document.getElementById(id);
    if (dialog && !dialog.open) dialog.showModal();
  }
  function openJob(id) {
    var target = document.getElementById('detail-body');
    clear(target);
    document.getElementById('detail-title').textContent = 'Job ' + id;
    openDialog('detail');
    api('job', { id: id }).then(function (data) {
      var j = data.job;
      if (j) {
        target.appendChild(dl([['Job', j.job], ['State', j.state], ['Connection', j.connection], ['Queue', j.queue], ['Tenant', j.tenantId], ['Attempts', j.attempts],
          ['Tries', j.tries], ['Timeout', j.timeout === undefined ? undefined : j.timeout + ' s'], ['Backoff', j.backoff === undefined ? undefined : JSON.stringify(j.backoff)],
          ['Dispatched', j.dispatchedAt ? new Date(j.dispatchedAt).toISOString() : undefined], ['Available', j.availableAt ? new Date(j.availableAt).toISOString() : undefined],
          ['Failed', j.failedAt ? new Date(j.failedAt).toISOString() : undefined], ['Batch', j.batch ? j.batch.id : undefined],
          ['Chain', j.chain ? j.chain.map(function (s) { return s.job; }).join(' → ') : undefined], ['Unique', j.unique ? 'until ' + j.unique.until : undefined],
          ['Verified', j.verified ? 'yes' : 'no: ' + (j.reason || 'the signature does not match')]]));
        if (j.error) {
          target.appendChild(el('h2', { text: 'Error' }));
          target.appendChild(el('p', { class: 'bad', text: (j.error.code ? j.error.code + ': ' : '') + (j.error.message || 'message hidden: it can quote job data (needs queueDashboard.payloads)') }));
          if (j.error.stack) target.appendChild(el('pre', { text: j.error.stack }));
        }
        target.appendChild(el('h2', { text: 'Payload' }));
        if (j.payload === 'shown') target.appendChild(el('pre', { text: JSON.stringify(j.data, null, 2) }));
        else target.appendChild(el('p', { class: 'muted', text: j.payload === 'unverified' ? 'Not shown: this row does not carry a valid signature.' : 'Hidden. Payloads need the queueDashboard.payloads permission.' }));
        if (j.state === 'failed' && session.abilities.manage) {
          target.appendChild(el('div', { class: 'actions' }, [
            el('button', { type: 'button', text: 'Retry', onclick: function () { act('retry', j.id); } }),
            el('button', { type: 'button', class: 'danger', text: 'Forget', onclick: function () { act('forget', j.id); } })]));
        }
      } else target.appendChild(el('p', { class: 'muted', text: 'The job is no longer in a queue or the failed store.' }));
      if (data.history && data.history.length) {
        target.appendChild(el('h2', { text: 'History' }));
        target.appendChild(table('Recorded outcomes', ['Outcome', 'Attempt', 'Runtime', 'Error', 'When'], data.history.map(function (h) {
          return el('tr', null, [el('td', { text: h.status }), el('td', { class: 'num', text: fmtNum(h.attempt) }), el('td', { class: 'num', text: fmtMs(h.durationMs) }),
            el('td', { class: 'mono bad', text: h.errorCode || '' }), timeCell(h.recordedAt)]);
        })));
      }
    }).catch(function (e) { target.appendChild(el('p', { class: 'bad', text: e.message })); });
  }
  function openBatch(id) {
    var target = document.getElementById('detail-body');
    clear(target);
    document.getElementById('detail-title').textContent = 'Batch ' + id;
    openDialog('detail');
    api('batch', { id: id }).then(function (data) {
      var s = data.batch.status;
      var m = data.batch.members;
      target.appendChild(dl([['Name', s.name], ['Total', s.total], ['Pending', s.pending], ['Failed', s.failed], ['Progress', s.progress + '%'],
        ['Created', new Date(s.createdAt).toISOString()], ['Finished', s.finishedAt ? new Date(s.finishedAt).toISOString() : undefined],
        ['Cancelled', s.cancelledAt ? new Date(s.cancelledAt).toISOString() : undefined], ['Members done / failed / pending', m.done + ' / ' + m.failed + ' / ' + m.pending]]));
      if (m.sample.length) target.appendChild(table('Members', ['Job id', 'State', ''], m.sample.map(function (x) {
        return el('tr', null, [el('td', { class: 'mono', text: x.jobId }), el('td', { text: x.state }), el('td', null, [detailButton(x.jobId)])]);
      })));
      if (!s.cancelled && !s.finished && session.abilities.manage)
        target.appendChild(el('div', { class: 'actions' }, [el('button', { type: 'button', class: 'danger', text: 'Cancel batch', onclick: function () { act('cancel', id); } })]));
    }).catch(function (e) { target.appendChild(el('p', { class: 'bad', text: e.message })); });
  }

  var pendingAction = null;
  function confirmAction(text, phrase, run) {
    document.getElementById('confirm-text').textContent = text;
    var label = document.getElementById('confirm-phrase-label');
    var field = document.getElementById('confirm-input');
    field.value = '';
    label.hidden = !phrase;
    document.getElementById('confirm-phrase').textContent = phrase || '';
    pendingAction = { phrase: phrase, run: run };
    openDialog('confirm');
    if (phrase) field.focus();
  }
  document.getElementById('confirm-go').addEventListener('click', function () {
    var action = pendingAction;
    var field = document.getElementById('confirm-input');
    if (!action) return;
    if (action.phrase && field.value !== action.phrase) { field.focus(); return; }
    pendingAction = null;
    document.getElementById('confirm').close();
    action.run(action.phrase ? field.value : undefined);
  });
  function act(kind, id) {
    var texts = { retry: 'Run job ' + id + ' again? It may repeat side effects such as e-mails or payments.', forget: 'Delete the failed job ' + id + '? This cannot be undone.', cancel: 'Cancel batch ' + id + '? Its remaining jobs will skip their work if they check the batch.' };
    var path = kind === 'cancel' ? 'batches/cancel' : 'failed/' + kind;
    confirmAction(texts[kind], null, function () {
      post(path, { id: id, confirm: id }).then(function () {
        say(kind === 'retry' ? 'Job pushed again.' : kind === 'forget' ? 'Failed job deleted.' : 'Batch cancelled.');
        var detail = document.getElementById('detail');
        if (detail.open) detail.close();
        refresh();
      }).catch(function (e) { say(e.message, true); });
    });
  }
  function flush() {
    confirmAction(session.tenant ? 'Delete every failed job of your tenant? This cannot be undone.' : 'Delete every failed job? This cannot be undone.', 'flush failed jobs', function (phrase) {
      post('failed/flush', { confirm: phrase }).then(function (data) {
        say(data.removed + ' failed job(s) deleted.' + (data.more ? ' More remain: flush again.' : ''));
        refresh();
      }).catch(function (e) { say(e.message, true); });
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (button) {
    button.addEventListener('click', function () { var d = document.getElementById(button.getAttribute('data-close')); if (d) d.close(); });
  });

  function select_tab(name) {
    current = name;
    Array.prototype.forEach.call(document.querySelectorAll('nav [data-tab]'), function (tab) {
      var on = tab.getAttribute('data-tab') === name;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) view.setAttribute('aria-labelledby', tab.id);
    });
    state.queue = ''; state.job = '';
    refresh();
  }
  var loading = false;
  function refresh() {
    if (loading) return;
    var render = renderers[current];
    if (!render) return;
    loading = true;
    render().then(function (nodes) {
      clear(view);
      nodes.forEach(function (node) { view.appendChild(node); });
      say('Updated ' + new Date().toLocaleTimeString());
    }).catch(function (e) { say(e.message, true); }).then(function () { loading = false; });
  }
  function tick() {
    var dialogOpen = document.getElementById('detail').open || document.getElementById('confirm').open;
    var typing = document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'SELECT');
    if (!paused && !dialogOpen && !typing && document.visibilityState === 'visible' && (current === 'overview' || current === 'workers')) refresh();
  }
  document.getElementById('pause').addEventListener('click', function (e) {
    paused = !paused;
    e.target.setAttribute('aria-pressed', paused ? 'true' : 'false');
    e.target.textContent = paused ? 'Resume' : 'Pause';
  });

  api('session').then(function (data) {
    session = data;
    var hiddenTabs = data.tenant ? ['overview', 'completed', 'batches', 'workers', 'schedule'] : [];
    Array.prototype.forEach.call(document.querySelectorAll('nav [data-tab]'), function (tab) {
      var name = tab.getAttribute('data-tab');
      if (hiddenTabs.indexOf(name) >= 0) tab.hidden = true;
      tab.addEventListener('click', function () { select_tab(name); });
    });
    var scope = document.getElementById('scope');
    if (data.tenant) { scope.textContent = 'your tenant only'; scope.hidden = false; }
    else if (data.mode === 'local') { scope.textContent = 'local mode'; scope.hidden = false; }
    select_tab(data.tenant ? 'jobs' : 'overview');
    timer = setInterval(tick, poll);
  }).catch(function (e) { say(e.message, true); });
  window.addEventListener('pagehide', function () { if (timer) clearInterval(timer); });
})();
`
