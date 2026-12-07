Keep one already-signed-in BB Desktop browser tab under a durable control
lease, so it survives turns, threads and the death of an automation session.

## What you get

- A background keep-alive that re-acquires the control lease before it
  expires, inside the plugin process — not inside a CLI session.
- `bb browser-lease` with `instances`, `tabs`, `attach`, `status`, `reveal`,
  `release`, `ceiling` and the fixed Discover readers `state`, `count`, `rows`
  and `query`, every one supporting `--json`.
- Built-in CDP reads of the leased tab, so Kibana can be read through the lease
  with no automation session and no re-login — bounded, sanitized, and limited
  to fixed Discover operations (never arbitrary JavaScript).
- A global lease record, so any thread can inspect, reveal, probe or release
  the same tab.
- An https-only host allowlist, empty by default so nothing is permitted until
  you configure your own host, re-checked on the stored target, on the live CDP
  target, and on the page's own `location`.
- `ceiling` probing on a throwaway hidden `about:blank` tab, so measuring the
  server's 30-minute TTL cap never disturbs a stored lease.
- A **Browser Lease** side panel (also a New Thread panel action) with a live
  lease status, the allowed-hosts editor and the Discover log viewer, driven by
  the same backend over RPC — no second trust boundary.

## How it works

You sign in to the target page once in BB Desktop; the SSO cookies live in the
BB profile and stay there. `bb browser-lease attach --tab <tabId> --thread
<threadId>` takes a control lease on that tab and stores the ids and
timestamps in plugin storage. A background service re-acquires the lease
`renewBeforeSeconds` before expiry, with an exponential backoff and the last
error surfaced in `status` if the tab or BB Desktop goes away.

Lease TTL, renew lead time and the allowed hosts are settings; a change takes
effect immediately.

## Privacy

The plugin never stores, requests, logs or returns usernames, passwords,
cookies, tokens, MFA codes, or URL query strings and fragments. Only ids,
titles, sanitized URLs (origin plus pathname) and timestamps leave the machine.
