---
"@strutvane/queue-dashboard": patch
---

Retry, Forget, Flush and Cancel work from the dashboard page again (queue-dashboard#23).

- **Same-origin check behind a port mapping.** The dashboard compared the request's `Origin` with the origin of the request URL, but the framework builds request URLs from the address its server is bound to. In the Docker dev setup the browser is on `http://localhost:3000` while request URLs say `http://127.0.0.1:3000`, so every action from the app's own page was refused with 403 `queue_dashboard_csrf_mismatch`. The check now also accepts the origin the browser used (the request's scheme with its `Host` header), the same rule the framework's own CSRF check applies. Another site, scheme or port, a sibling subdomain, a `null` origin and cross-site fetches are still refused, and actions still need the page's token.
- **The framework's CSRF token.** The page's script did not send `X-XSRF-TOKEN`, so with a real session cookie the framework's check (which runs before the dashboard) refused every action with 419 "Page expired". The script now echoes the `XSRF-TOKEN` cookie in that header, as `@strutvane/ui` does.
