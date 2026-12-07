/** URL sanitizing, the https-only host allowlist, and output bounding. */
import { PluginCliError } from "@get-bb/plugin-sdk";
import type { TruncationRecord } from "./types";

const HOST_HINT =
  "Update allowedHosts via `bb plugin config browser-lease set allowedHosts <hosts>`.";

/** Hard ceiling for any single string leaving the plugin. */
export const MAX_OUTPUT_CHARS = 4_000;
/** Cap for a tab title, which is page-controlled text. */
const TITLE_MAX_CHARS = 500;

const URL_PATTERN = /https?:\/\/\S+/gi;
const WS_URL_PATTERN = /wss?:\/\/\S+/gi;
const BEARER_PATTERN = /(Bearer\s+)\S+/gi;
const COOKIE_PATTERN = /((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi;
const AUTHORIZATION_PATTERN = /(Authorization\s*:\s*)[^\r\n]+/gi;

/**
 * Opener of a credential header in any style a log row can use: JSON
 * (`"cookie": "…"`), single quotes (`'authorization': '…'`) and one level of
 * JSON escaping (`\"cookie\":\"…\"`). Group 1 = key quote. The value that
 * follows is read by `headerValueEnd`, whatever its shape: a plain or escaped
 * string, or a plain or escaped JSON array (Node's own `Set-Cookie` shape).
 * `proxy-authorization` carries the same Basic token as `authorization`.
 */
const HEADER_KEY_OPENER =
  /\\*(["'])(?:set-cookie|cookie|authorization|proxy-authorization)\\*\1\s*:\s*/gi;

/**
 * Standalone Basic credentials. Kept conservative (base64 alphabet, 20+ chars)
 * so prose such as "Basic knowledge" is not redacted; header-shaped Basic auth
 * is already covered by the authorization patterns above.
 * ponytail: conservative heuristic — a short Basic token with no header name in
 * front of it is masked only when it carries `=` padding. Upgrade path: match
 * the header name once such rows actually appear in a log.
 */
const BASIC_PATTERN =
  /(Basic\s+)(?=[A-Za-z0-9+/]{8,}={1,2}(?!\w)|[A-Za-z0-9+/]{20,}(?!\w))[A-Za-z0-9+/]+=*/gi;
/** C0 (minus tab/newline/carriage return), DEL and C1 controls. */
const LONE_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** Host shapes a page title can carry: DNS, localhost, IPv6, IPv4. */
const HOST_CORE = String.raw`(?:localhost|\[[0-9a-f:.]+\]|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})`;
/** A single-label internal hostname, e.g. `kibana` inside `user:pass@kibana`. */
const SINGLE_LABEL_HOST = String.raw`[a-z0-9-]+`;
/** Any `user@` / `user:pass@` prefix. */
const AT_CRED_CORE = String.raw`[^\s/@]+@`;
/** A real embedded credential: `user:pass@`. */
const USERINFO_CORE = String.raw`[^\s/@:]+:[^\s/@]*@`;
/** A whole title that is nothing but a URL, scheme-less included. */
const URL_LIKE_TITLE_PATTERN = new RegExp(
  `^(?:${AT_CRED_CORE})?${HOST_CORE}(?::\\d+)?(?:[/?#]|$)`,
  "i",
);
/** A token that can only be a URL inside a longer title: it carries a path. */
const URL_TOKEN_PATTERN = new RegExp(
  `^(?:${AT_CRED_CORE})?${HOST_CORE}(?::\\d+)?[/?#]`,
  "i",
);
/** A token with embedded `user:pass@` is a credential whatever follows it. */
const CREDENTIAL_TOKEN_PATTERN = new RegExp(
  `^${USERINFO_CORE}(?:${HOST_CORE}|${SINGLE_LABEL_HOST})(?::\\d+)?`,
  "i",
);
/** With an explicit scheme, a single-label internal host is a real host. */
const SCHEME_HEAD = String.raw`https?:\/\/(?:${AT_CRED_CORE})?(?:${HOST_CORE}|${SINGLE_LABEL_HOST})(?::\d+)?`;
/** Without a scheme, a bare single-label host needs embedded `user:pass@`. */
const BARE_HEAD = String.raw`(?:${AT_CRED_CORE})?(?:${HOST_CORE}(?::\d+)?|${USERINFO_CORE}${SINGLE_LABEL_HOST}(?::\d+)?)`;
/**
 * Head of a title that is a URL carrying a query string or a fragment, with or
 * without a scheme. Such a title may contain spaces (a real Discover KQL
 * fragment does), so it must be cut before any token splitting.
 */
const URL_QUERY_TITLE_PATTERN = new RegExp(
  `^(?:${SCHEME_HEAD}|${BARE_HEAD})[^\\s]*[?#]`,
  "i",
);
/** Wrapper punctuation a URL wears when it sits inside prose or a title. */
const WRAPPER_LEAD_PATTERN = /^[(\["']+/;
const WRAPPER_TRAIL_PATTERN = /[)\]"']+$/;

export function parseAllowedHosts(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,]+/)) {
    const host = part.trim().toLowerCase();
    if (host !== "") seen.add(host);
  }
  return [...seen];
}

/** Strips control characters from text that is about to be logged or thrown. */
export function stripControlChars(raw: string): string {
  return raw.replace(LONE_CONTROL_PATTERN, "");
}

/** Hard ceiling on the stored `allowedHosts` string, shared with the setting schema. */
export const ALLOWED_HOSTS_MAX_CHARS = 4096;

const HOST_FORBIDDEN_CHARS = /[:/?#@*\\\s]/;

type AllowedHostsValidation =
  | { ok: true; hosts: string[]; normalized: string }
  | { ok: false; invalidEntries: string[]; message: string };

/**
 * One token is a bare HTTPS hostname or nothing: no scheme, path, port,
 * credentials, wildcard, or decoration. `new URL` does the label grammar, so
 * the check below only has to prove the token round-trips to itself.
 */
function isBareHttpsHostname(token: string): boolean {
  if (token === "") return false;
  if (HOST_FORBIDDEN_CHARS.test(token)) return false;
  if (token.startsWith(".") || token.endsWith(".")) return false;
  if (token.includes("..")) return false;
  let parsed: URL;
  try {
    parsed = new URL(`https://${token}`);
  } catch {
    return false;
  }
  return (
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.port === "" &&
    parsed.pathname === "/" &&
    parsed.search === "" &&
    parsed.hash === "" &&
    parsed.hostname.toLowerCase() === token
  );
}

/**
 * Validate editor input before it reaches `allowedHosts`. Normalizes exactly
 * like `parseAllowedHosts` (whitespace/comma separated, trimmed, lowercased,
 * deduplicated) but refuses anything that would only ever fail closed later,
 * so the panel can show the real problem instead of silently saving a host
 * that can never match.
 */
export function validateAllowedHostsInput(raw: string): AllowedHostsValidation {
  if (raw.length > ALLOWED_HOSTS_MAX_CHARS) {
    return {
      ok: false,
      invalidEntries: [],
      message: `Allowed hosts must be at most ${ALLOWED_HOSTS_MAX_CHARS} characters.`,
    };
  }
  if (stripControlChars(raw) !== raw) {
    return {
      ok: false,
      invalidEntries: [],
      message: "Allowed hosts must not contain control characters.",
    };
  }
  const hosts = parseAllowedHosts(raw);
  const invalidEntries = hosts.filter((host) => !isBareHttpsHostname(host));
  if (invalidEntries.length > 0) {
    return {
      ok: false,
      invalidEntries,
      message: `Invalid host entry: ${invalidEntries.join(", ")}. Enter bare HTTPS hostnames only (no scheme, path, port, credentials, or wildcards).`,
    };
  }
  return { ok: true, hosts, normalized: hosts.join("\n") };
}

/**
 * origin + pathname only: strips userinfo, query strings and fragments so
 * OIDC codes/tokens from a Kibana SSO redirect never reach KV, logs or CLI
 * output. Non-http(s) URLs collapse to a placeholder.
 */
export function sanitizeUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "[non-http-url]";
  }
  if (parsed.protocol === "about:") return "about:blank";
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "[non-http-url]";
  }
  return `${parsed.origin}${parsed.pathname}`;
}

export function assertAllowedUrl(
  rawUrl: string,
  allowedHostsRaw: string,
): { sanitizedUrl: string; hostname: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PluginCliError("Invalid URL", {
      code: "invalid_url",
      hint: "Retry `bb browser-lease tabs` and attach a tab with a real https URL.",
    });
  }
  if (parsed.protocol !== "https:") {
    throw new PluginCliError("Only https URLs are allowed", {
      code: "insecure_url",
      hint: "Open the page over https (SSO will redirect an http URL), then retry.",
    });
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new PluginCliError("URLs with embedded credentials are not allowed", {
      code: "credentials_forbidden",
      hint: "Open the page without `user:pass@` in the URL (sign in through SSO instead).",
    });
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!parseAllowedHosts(allowedHostsRaw).includes(hostname)) {
    throw new PluginCliError(`Host ${parsed.hostname} is not in allowedHosts`, {
      code: "host_not_allowed",
      hint: HOST_HINT,
    });
  }
  return { sanitizedUrl: `${parsed.origin}${parsed.pathname}`, hostname };
}

/**
 * Index just past the closing delimiter of a plain (unescaped) quoted value,
 * matching `arrayValueEnd` so the two shapes redact alike. A truncated value
 * stops at the line end or at the end of the row.
 */
function plainValueEnd(raw: string, start: number, quote: string): number {
  let index = start;
  while (index < raw.length) {
    const char = raw[index];
    // A backslash-escaped character never ends the value.
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "\n" || char === "\r") return index;
    if (char === quote) return index + 1;
    index += 1;
  }
  return index;
}

/**
 * What may follow the closing quote of a credential header for it to be the
 * JSON field terminator rather than an escaped quote inside the value: the end
 * of the row, an enclosing bracket, or a comma before the next JSON key. The
 * next key's quotes may themselves be escaped, so a row serialized at one or
 * two JSON levels keeps every field after the credential header.
 */
const ESCAPED_FIELD_END_PATTERN =
  /^\s*(?:[}\]](?:\\*[}\]])*|$|,\s*(?:\\*["'])(?:[^"'\\]|\\.){0,80}(?:\\*["'])\s*:)/;

/**
 * What may follow the closing quote of a JSON ARRAY element: the enclosing
 * bracket, the end of the row, or a comma before the next element. Element 2 of
 * `["a=1", "]x; sid=SECRET"]` opens with a quote that `ESCAPED_FIELD_END_PATTERN`
 * (which wants `,"key":`) would never accept, so reusing that pattern there let
 * element 1 stay open and leak the rest of the array.
 */
const ESCAPED_ELEMENT_END_PATTERN = /^\s*(?:\\*\]|\\*}|,|$)/;

/**
 * End index of an escaped string value.
 *
 * A quote is a closing candidate only when the backslash run in front of it has
 * the same parity as the opener's: a row serialized at JSON depth `n` writes
 * the closing quote with `2n-1` backslashes (`\"` at one level, `\\\"` at two),
 * while an inner quote differs by `2(n+1)` backslashes. Exact for any depth, so
 * an inner escaped quote — `prefs={"a":"b"}; sid=SECRET` inside a JSON cookie
 * value — is never mistaken for the field terminator.
 *
 * A truncated row is redacted to its end instead of leaving its tail visible.
 */
function escapedValueEnd(
  raw: string,
  start: number,
  openerSlashes: number,
  quote = '"',
  endPattern: RegExp = ESCAPED_FIELD_END_PATTERN,
): number {
  let index = start;
  while (index < raw.length) {
    const char = raw[index];
    if (char === "\n" || char === "\r") return index;
    if (char !== "\\") {
      index += 1;
      continue;
    }
    // Consume the whole backslash run together, then the character it escapes.
    let slashes = 0;
    while (raw[index + slashes] === "\\") slashes += 1;
    if (
      raw[index + slashes] === quote &&
      slashes >= openerSlashes &&
      (slashes - openerSlashes) % (2 * (openerSlashes + 1)) === 0 &&
      endPattern.test(raw.slice(index + slashes + 1))
    ) {
      return index + slashes + 1;
    }
    index += slashes + 1;
  }
  return raw.length;
}

/** Advances past a quoted string element and returns the index after it. */
function stringElementEnd(
  raw: string,
  index: number,
  endPattern?: RegExp,
): number {
  const escaped = ESCAPED_QUOTE_OPENER.exec(raw.slice(index));
  if (escaped !== null) {
    const quote = escaped[0][escaped[0].length - 1];
    return escapedValueEnd(
      raw,
      index + escaped[0].length,
      escaped[0].length - 1,
      quote,
      endPattern,
    );
  }
  const quote = raw[index];
  if (quote === '"' || quote === "'") {
    return plainValueEnd(raw, index + 1, quote);
  }
  return index;
}

/**
 * End index of a JSON array value, scanning to its matching closing bracket.
 * Brackets are counted whatever the escaping level, a quoted string element is
 * consumed whole (so a `]` inside a header value cannot close the array), and
 * an escaped bracket is skipped: `["a"]`, `[\"a\"]` and `["a=1]2; sid"]` all
 * redact as a whole. Stops at the end of the line or of the row when the array
 * was truncated, so a cut array never leaks its tail.
 */
function arrayValueEnd(raw: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < raw.length) {
    const char = raw[index];
    if (char === "\n" || char === "\r") return index;
    if (char === "\\") {
      if (ESCAPED_QUOTE_OPENER.test(raw.slice(index))) {
        // An escaped string element: its own brackets are not structure, and
        // it ends at `,`/`]`/`}` rather than at the object-property shape.
        index = stringElementEnd(raw, index, ESCAPED_ELEMENT_END_PATTERN);
        continue;
      }
      // Consume the escape run and the character it escapes.
      index += 1;
      while (raw[index] === "\\") index += 1;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      // A string element's own brackets and quotes are not structure.
      index = stringElementEnd(raw, index, ESCAPED_ELEMENT_END_PATTERN);
      continue;
    }
    if (char === "[") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === "]") {
      depth -= 1;
      index += 1;
      if (depth <= 0) return index;
      continue;
    }
    index += 1;
  }
  return raw.length;
}

/**
 * End index of one credential-header value in whatever shape the log row used:
 * a JSON array (plain or escaped), an escaped string or a plain quoted string.
 * Node's own `Set-Cookie` serialization is an array, so an array value must
 * redact as a whole instead of passing through as text.
 *
 * ponytail: ceiling — a bare (unquoted) value is bounded by the line end, the
 * best bound available; the header patterns below re-scan the same row.
 */
function headerValueEnd(raw: string, start: number, quote: string): number {
  const lead = /^\s*/.exec(raw.slice(start))?.[0].length ?? 0;
  const valueStart = start + lead;
  const rest = raw.slice(valueStart);
  if (ARRAY_OPENER_PATTERN.test(rest)) return arrayValueEnd(raw, valueStart);
  const escaped = ESCAPED_QUOTE_OPENER.exec(rest);
  if (escaped !== null) {
    return escapedValueEnd(
      raw,
      valueStart + escaped[0].length,
      escaped[0].length - 1,
      escaped[0][escaped[0].length - 1],
    );
  }
  if (rest.startsWith(quote)) return plainValueEnd(raw, valueStart + 1, quote);
  // A bare value: the line end is the best available bound.
  const lineEnd = /[\r\n]/.exec(rest);
  return lineEnd === null ? raw.length : valueStart + lineEnd.index;
}

/** `[`, plain or with any number of escaping backslashes in front of it. */
const ARRAY_OPENER_PATTERN = /^\\*\[/;
/** `\"` (or a deeper run) opening an escaped string value. */
const ESCAPED_QUOTE_OPENER = /^\\+["']/;

/**
 * Redacts the value of every credential header, whatever its quoting style,
 * escaping or JSON value shape, so a log row cannot hide a session cookie from
 * the other patterns below.
 */
function redactHeaderValues(raw: string): string {
  HEADER_KEY_OPENER.lastIndex = 0;
  let output = "";
  let cursor = 0;
  for (
    let match = HEADER_KEY_OPENER.exec(raw);
    match !== null;
    match = HEADER_KEY_OPENER.exec(raw)
  ) {
    const valueStart = match.index + match[0].length;
    const valueEnd = headerValueEnd(raw, valueStart, match[1]);
    output += `${raw.slice(cursor, valueStart)}[redacted]`;
    cursor = valueEnd;
    HEADER_KEY_OPENER.lastIndex = valueEnd;
  }
  return cursor === 0 ? raw : `${output}${raw.slice(cursor)}`;
}

/**
 * Drops secrets a page may render into its own text: embedded URLs keep only
 * origin + pathname, WebSocket endpoints disappear, and inline auth headers
 * (plain or JSON-quoted, Bearer or Basic) lose their values.
 */
export function redactSensitiveText(raw: string): string {
  return redactHeaderValues(raw)
    .replace(WS_URL_PATTERN, "[redacted-ws]")
    .replace(URL_PATTERN, (match) => sanitizeUrl(match))
    .replace(BASIC_PATTERN, "$1[redacted]")
    .replace(BEARER_PATTERN, "$1[redacted]")
    .replace(COOKIE_PATTERN, "$1[redacted]")
    .replace(AUTHORIZATION_PATTERN, "$1[redacted]");
}

/**
 * Every page-derived string passes here: secrets redacted, control characters
 * neutralized, length hard-capped, and any shortening reported by name only.
 */
export function boundText(
  raw: string,
  maxChars: number,
  field: string,
  truncations?: TruncationRecord[],
): string {
  const limit = Math.max(0, Math.min(MAX_OUTPUT_CHARS, maxChars));
  const cleaned = stripControlChars(redactSensitiveText(raw));
  if (cleaned.length <= limit) return cleaned;
  truncations?.push({
    field,
    originalLength: cleaned.length,
    keptLength: limit,
  });
  return cleaned.slice(0, limit);
}

/** `user:pass@host.tld/cb?code=…#…` -> `https://host.tld/cb`. */
function schemeLessUrl(token: string): string {
  const sanitized = sanitizeUrl(`https://${token}`);
  return sanitized === "[non-http-url]" ? "[url]" : sanitized;
}

/**
 * Replaces a URL-shaped title token with its sanitized URL. Prose tokens such
 * as "Node.js" stay untouched: a token only counts as a URL when it carries a
 * path/query/fragment, embedded userinfo, or is the whole title. Wrapper
 * punctuation (`(…`, `[…]`, `"…`) is stripped for the test and dropped from the
 * result, so a credential URL inside parentheses cannot dodge the check.
 */
function sanitizeTitleToken(token: string): string {
  const lead = WRAPPER_LEAD_PATTERN.exec(token)?.[0] ?? "";
  const trail = WRAPPER_TRAIL_PATTERN.exec(token)?.[0] ?? "";
  const core = token.slice(
    lead.length,
    Math.max(lead.length, token.length - trail.length),
  );
  if (core === "") return token;
  if (/^https?:\/\//i.test(core)) return sanitizeUrl(core);
  if (
    !URL_TOKEN_PATTERN.test(core) &&
    !CREDENTIAL_TOKEN_PATTERN.test(core)
  ) {
    return token;
  }
  return schemeLessUrl(core);
}

/**
 * Known Chromium/BB status suffixes a loading title can carry. A whitelist,
 * because whatever trails the URL in a title may be query text.
 */
const STATUS_SUFFIX_PATTERN =
  /(\s-\s(?:Loading|Pending|Waiting|Connecting|Redirecting|Untitled))$/i;

/**
 * A title that starts with a URL carrying `?` or `#` is cut before the query:
 * such a title may contain spaces (a real Discover KQL fragment does), so
 * token splitting alone would keep the query and fragment of every later
 * token verbatim. Only a known status suffix (` - Loading`) survives.
 */
function sanitizeQueryTitle(cleaned: string): string | null {
  // Wrapper punctuation (`(`, `[`, `"`) is stripped for the test: a URL pasted
  // inside prose or parentheses must not dodge the query cut.
  const unwrapped = cleaned.replace(WRAPPER_LEAD_PATTERN, "");
  if (!URL_QUERY_TITLE_PATTERN.test(unwrapped)) return null;
  const head = /^\S+/.exec(unwrapped)?.[0] ?? "";
  const suffix = STATUS_SUFFIX_PATTERN.exec(cleaned)?.[1] ?? "";
  const questionMark = head.indexOf("?");
  const hash = head.indexOf("#");
  const cut =
    questionMark === -1
      ? hash
      : hash === -1
        ? questionMark
        : Math.min(questionMark, hash);
  const bare = head.slice(0, cut);
  const sanitized = /^https?:\/\//i.test(bare)
    ? sanitizeUrl(bare)
    : schemeLessUrl(bare);
  // `schemeLessUrl` already folds `[non-http-url]` into `[url]`; only the
  // direct `sanitizeUrl` path above can still produce the placeholder.
  const usable = sanitized === "[non-http-url]" ? "[url]" : sanitized;
  return `${usable}${suffix}`;
}

/**
 * Tab titles are page-controlled on every tab, allowlisted or not: Chromium
 * falls back to the URL (often scheme-less) while a page loads or redirects,
 * which would carry OIDC `code`/`state` and fragments into KV and CLI output.
 * A URL-shaped title — the whole title, a token inside a longer one, with
 * userinfo, a localhost/IPv4 host or a ` - Loading` suffix — is therefore
 * replaced by its sanitized URL.
 */
export function sanitizeTabTitle(
  rawTitle: string,
  rawUrl: string,
  truncations?: TruncationRecord[],
): string {
  const pre = stripControlChars(rawTitle).replace(/\s+/g, " ").trim();
  if (pre === "") return "";
  // Before redaction: `URL_PATTERN` stops at the first space, which would cut a
  // URL-shaped title at its query and leave the rest of the query as prose.
  const queryTitle = sanitizeQueryTitle(pre);
  if (queryTitle !== null) {
    return boundText(queryTitle, TITLE_MAX_CHARS, "title", truncations);
  }
  const cleaned = redactSensitiveText(pre);
  if (cleaned === "") return "";
  if (!/\s/.test(cleaned) && URL_LIKE_TITLE_PATTERN.test(cleaned)) {
    const sanitized = schemeLessUrl(cleaned);
    // Unparseable URL-shaped title: fall back to the tab's own sanitized URL.
    // `schemeLessUrl` already folds `[non-http-url]` into `[url]`.
    return boundText(
      sanitized === "[url]" ? sanitizeUrl(rawUrl) : sanitized,
      TITLE_MAX_CHARS,
      "title",
      truncations,
    );
  }
  const tokens = cleaned.split(" ").map(sanitizeTitleToken);
  return boundText(tokens.join(" "), TITLE_MAX_CHARS, "title", truncations);
}
