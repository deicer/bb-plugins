# bb-plugin-browser-lease

Hold a **durable control lease** on one already-authenticated BB Desktop browser
tab, so it stays usable across turns and threads.

`bb browser-automation` opens a short-lived session that dies after Take over
and after ~30 minutes. This plugin owns the lease itself: it stores the target
in plugin KV and re-acquires `acquireControl` in a background service before
`expiresAt` passes. The SSO cookies stay in the BB Desktop profile — the plugin
never touches them.

Ships a side-panel UI: **Browser Lease** on a thread, and the same panel as a
New Thread panel action, so hosts, lease state and Discover rows are reachable
without the CLI. The panel is a thin client over the same audited backend — it
adds no allowlist, sanitization, bounding or CDP logic of its own.

## Commands

```bash
bb browser-lease instances            # connected BB Desktop instances
bb browser-lease tabs                 # tabs of an instance, sanitized URLs
bb browser-lease attach --tab <tabId> --thread <threadId>
bb browser-lease status               # stored lease, no network call
bb browser-lease reveal               # surface the leased tab in BB Desktop
bb browser-lease release              # drop the lease and clear KV
bb browser-lease ceiling              # real server ttlMs ceiling (probe)
bb browser-lease state                # leased tab's URL, title, readyState
bb browser-lease count                # Discover hit count
bb browser-lease rows --limit 10      # bounded visible Discover rows
bb browser-lease query --range 15m --kql 'kubernetes.namespace : "x"'
```

Every command takes `--json` and `--help`. `--json` prints
`{"ok":true,...}` on success and `{"ok":false,"error":{"code","message","hint"}}`
on failure.

`state`, `count`, `rows` and `query` read the leased tab through a raw CDP
session the plugin opens itself, so no `bb browser-automation` session and no
re-login is needed. They are fixed, purpose-built operations — there is no way
to evaluate arbitrary JavaScript on the tab, because that would expose the live
SSO cookies and storage of an authenticated profile.

`query` applies a Discover preset or shorthand time range (`--range 15m`,
`--range "Last 15 minutes"`) or an absolute `--from`/`--to` pair, types `--kql`
into the Discover query bar, waits for the page to settle, and returns the
bounded result. Every returned string is sanitized (embedded URLs reduced to
origin + pathname, `Bearer`/`Cookie`/`Authorization`/`ws(s)://` redacted) and
hard-capped: title 500, hit count 200, per row 1000, total rows output 4000.

`ceiling` probes the server's real `ttlMs` ceiling on a temporary hidden
`about:blank` tab, so a stored lease is never released or disturbed, and it
works with or without a lease. It asks for 24h by default (`--request
<duration>`, 1m–7d) and, on an HTTP 400 cap, verifies the server's own
`<= <ms>` bound and falls back to a bounded binary search. `--cached` reports
the stored numbers with zero network calls. Aliases: `ttl-ceiling`,
`probe-ttl`.

## Panel

The **Browser Lease** side panel has three sections:

- **Lease status** — state badge (`No lease` / `Held` / `Expired`), tab title,
  sanitized URL (`origin + pathname`), remaining time, owning thread, and the
  last renewal error with a recovery hint. **Reveal** and **Release** act
  through the same service the CLI uses; after a `lease_release_failed`
  refusal a secondary **Force drop local record** appears.
- **Allowed hosts** — the saved hosts as removable chips plus a multi-line
  editor. Validation is the backend's (`validateAllowedHostsInput`): bare
  HTTPS hostnames only, no scheme, path, port, credentials or wildcard. An
  empty list is valid and permitted-by-nothing, and the panel says so.
- **Log viewer** — a KQL input, a time-range selector (presets or absolute
  From/To), a row limit, **Run** and **Read current**, then the hit count,
  `returnedRows`/`totalVisibleRows`, any truncation, and a bounded table of
  plain monospace rows. Quote a value that contains a colon:
  `message:"error:*"`.

The panel refetches on the `lease-changed` and `hosts-changed` realtime
signals the backend publishes after each mutation, reconciles once after a
reconnect, falls back to a 15 s status poll, and runs a 1 s countdown anchored
to the server's clock. Everything pauses while the tab is not visible.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `ttlMinutes` | `30` | Requested `ttlMs` for `acquireControl` (1–1440); the server caps the grant at 30 min, so the renew loop keeps the lease alive |
| `renewBeforeSeconds` | `120` | Re-acquire this long before `expiresAt` (10–3600), capped at 50% of the granted TTL |
| `allowedHosts` | *(empty)* | Comma/space separated https hostnames allowed for attach, reveal, ceiling, renew |

The allowlist starts empty, so nothing is permitted until you set your own
host. Set it before attaching:

```bash
bb plugin config browser-lease set ttlMinutes 240
bb plugin config browser-lease set allowedHosts "logs.example.com,metrics.example.org"
```

A settings change wakes the renew loop immediately; no reload needed.

## Host allowlist

Every URL is checked before it is leased, revealed, probed or renewed:

- not a URL → `invalid_url`
- not `https:` → `insecure_url`
- embedded `user:pass@` → `credentials_forbidden`
- host not in `allowedHosts` → `host_not_allowed`

## What is stored

Global KV key `target` (not per thread), fields only: `hostId`, `instanceId`,
`generation`, `tabId`, `url` (origin + pathname only), `title`,
`leaseThreadId`, `leaseId`, `acquiredAt`, `expiresAt`, `requestedTtlMs`,
`grantedTtlMs`, `observedCeilingMs`, `lastRenewError`. Key `ceiling` caches the
last live probe (`probeRequestedTtlMs`, `observedCeilingMs`, `clamped`,
`observedAt`) so `ceiling --cached` works without a lease.

Never stored, requested, logged or returned: usernames, passwords, cookies,
tokens, MFA codes, `wsEndpoint`, URL query strings, URL fragments. Kibana SSO
redirects carry codes and state in the query — they are stripped before
anything reaches KV, a log line or a CLI result.

## Cross-thread semantics

Every `bb.sdk.experimental_desktopBrowsers` tab/lease call requires a
`threadId`, and a lease is bound to exactly one: `target.leaseThreadId`,
captured from the tab's own `threadId` on `attach`.

Because the target is stored globally, Thread B (any thread other than the
lease owner) **can**:

- `status` — full metadata, remaining time, ceiling, which thread owns it
- `reveal` — the plugin passes `target.leaseThreadId` for you
- `ceiling` — probe the ceiling on a throwaway hidden tab, or read the cached
  one, again on the owner's thread
- `release` — release and clear KV through the owner's thread and lease id
- `instances` — list connected BB Desktop instances
- rely on the keep-alive: renewal runs in the plugin process, not in a turn
- inspect or re-attach the owner's tabs with `--thread <leaseThreadId>` taken
  from `status`

Thread B **cannot**:

- re-bind the tab or lease to itself — `acquireControl` with Thread B's id on
  Thread A's tab is refused by BB Desktop
- see Thread A's tabs with a bare `bb browser-lease tabs` — it defaults to
  Thread B's own `threadId`
- call `acquireControl` / `revealTab` / `openConnection` directly against
  Thread B's id for that tab
- recover automatically if the owning tab is closed or BB Desktop restarts
  with a new `generation` — re-attach the new tab

## Failure behaviour

The renew loop backs off exponentially (15s → 300s) and records the sanitized
failure in `target.lastRenewError`, visible in `bb browser-lease status`. It
never throws out of the service, so no restart churn; every timer is cleared
and every wake controller aborted on dispose, so BB never reports
`degraded (service did not stop)` on reload.

A BB Desktop restart changes `instance.generation` and closes tabs, so the
stored target stops renewing until you re-attach. If another controller takes
the tab over, the next renewal either reclaims control or fails — either way
`status` shows it.

## Build

```bash
npm install
npx tsc --noEmit -p tsconfig.json
npx tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters
node --test src/allowlist.test.ts
bb plugin build
```
