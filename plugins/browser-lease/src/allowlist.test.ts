/**
 * Runnable check for the two redaction guarantees the plugin depends on:
 * credential headers in every JSON shape Node serializes (string AND array
 * values, plain and JSON-escaped) never leak, and a URL-shaped tab title never
 * keeps its query or fragment.
 *
 * Run with: `node --test src/allowlist.test.ts` (Node 22+ strips the types).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_HOSTS_MAX_CHARS,
  parseAllowedHosts,
  redactSensitiveText,
  sanitizeTabTitle,
  validateAllowedHostsInput,
} from "./allowlist.ts";

const ESCAPED = (raw: string): string => raw.replace(/"/g, '\\"');

test("redacts credential headers in every JSON value shape", () => {
  const cases = [
    '{"set-cookie":["sid=SECRET; HttpOnly"]}',
    '{"cookie":["sid=SECRET"]}',
    '{"authorization":["Bearer SECRET"]}',
    ESCAPED('{"cookie":["sid=SECRET"]}'),
    '{"set-cookie":"sid=SECRET; HttpOnly"}',
    '{"cookie":"sid=SECRET"}',
    '{"set-cookie":["a=1","b=SECRET"],"x":1}',
    '{"set-cookie":["sid=SECRE',
    '{"a":1,"cookie":"sid=SECRET","b":2}',
    "cookie: sid=SECRET; Path=/",
    "'authorization': 'Basic SECRET'",
    // One level of JSON escaping, with an escaped inner quote in the value.
    ESCAPED('{"cookie":"a=\\"1\\", sid=SECRET"}'),
    // Two levels: `\\\"` is an inner quote, not the field terminator.
    ESCAPED(ESCAPED('{"cookie":"a=\\"1\\", sid=SECRET"}')),
  ];
  for (const input of cases) {
    const output = redactSensitiveText(input);
    assert.ok(!output.includes("SECRET"), `leaked for ${input}: ${output}`);
  }
});

test("keeps the rest of the row intact while redacting", () => {
  const output = redactSensitiveText('{"cookie":["sid=SECRET"],"x":1}');
  assert.ok(output.includes('"x":1'), output);
  assert.ok(output.startsWith('{"cookie":'), output);
});

/**
 * Regression: an inner escaped quote followed by `}`/`]` must never look like
 * the field terminator, at any JSON escaping depth, and a `]` inside a header
 * value must never close the array early.
 */
test("redacts credentials behind nested quotes and brackets", () => {
  const cases = [
    JSON.stringify(
      JSON.stringify({ cookie: 'prefs={"a":"b"}; sid=SECRET' }),
    ),
    JSON.stringify(
      JSON.stringify(JSON.stringify({ cookie: 'prefs={"a":"b"}; sid=SECRET' })),
    ),
    JSON.stringify({ cookie: 'tags=["x"]; sid=SECRET' }),
    JSON.stringify({ cookie: 'tags=["x",["y"]]; sid=SECRET' }),
    '{"set-cookie":["a=1]2; sid=SECRET"]}',
    ESCAPED('{"set-cookie":["a=]b; sid=SECRET"]}'),
    '{"cookie":["a=[1; sid=SECRET"]}',
    ESCAPED('{"cookie":["a=[1; sid=SECRET"]}'),
    '{"proxy-authorization":"Basic dXNlcjpwYXNz"}',
    // Element 2 opens with `]`/`}`: element 1 must close at its `,`, not stay
    // open until that bracket and leak the rest of the array.
    JSON.stringify(JSON.stringify({ "set-cookie": ["a=1", "]x; sid=SECRET"] })),
    JSON.stringify(JSON.stringify({ "set-cookie": ["a=1", "}x; sid=SECRET"] })),
    JSON.stringify(
      JSON.stringify({ "set-cookie": ["a=1", "b=2", "]x; sid=SECRET"] }),
    ),
  ];
  for (const input of cases) {
    const output = redactSensitiveText(input);
    assert.ok(!output.includes("SECRET"), `leaked for ${input}: ${output}`);
    assert.ok(!output.includes("dXNlcjpwYXNz"), `leaked for ${input}: ${output}`);
  }
});

/**
 * Regression: the terminator rule must not wipe the fields after the credential
 * header, and must not leave a dangling closing delimiter behind.
 */
test("keeps the fields after a credential header", () => {
  const cases = [
    '{"cookie":"sid=SECRET","msg":"ok"}',
    ESCAPED('{"cookie":"sid=SECRET","msg":"ok"}'),
    ESCAPED(ESCAPED('{"cookie":"sid=SECRET","msg":"ok"}')),
    '{"set-cookie":["sid=SECRET"],"msg":"ok"}',
    // Exact one-level escapes: `\"` around the key AND around the closing
    // quote, so the terminator must accept an escaped next key.
    String.raw`{\"cookie\":\"sid=SECRET\",\"msg\":\"ok\"}`,
    String.raw`{\"set-cookie\":[\"a=1; sid=SECRET\"],\"msg\":\"ok\"}`,
    // A multi-element escaped array with no `,"key":` after element 1: the
    // element terminator (`,") closes element 1 and keeps the trailing field.
    JSON.stringify(JSON.stringify({ "set-cookie": ["a=1", "b=2"], msg: "ok" })),
  ];
  for (const input of cases) {
    const output = redactSensitiveText(input);
    assert.ok(!output.includes("SECRET"), `leaked for ${input}: ${output}`);
    assert.ok(/ok/.test(output), `lost the next field for ${input}: ${output}`);
    assert.ok(
      !/\[redacted]["']|\[redacted]$/.test(output.replace(/[}\]]+$/, "")),
      `dangling delimiter for ${input}: ${output}`,
    );
  }
});

test("drops the query and fragment of a URL-shaped tab title", () => {
  const url = "https://logs.example.com/app/discover";
  const cases = [
    `logs.example.com/app/discover#/?_a=(query:'user: "a" and token: "SECRET"')`,
    "https://sso.example.org/callback?error_description=access denied&code=SECRET",
    "logs.example.com/callback?code=SECRET",
    "(logs.example.com/callback?code=SECRET)",
    "(https://sso.example.org/cb?err=access denied&code=SECRET)",
    '(logs.example.com/app/discover#/?_a=(query:"token SECRET"))',
    "https://logs/cb?err=access denied&code=SECRET",
    "user:pass@logs/app",
    "https://user:pass@logs/app?token=SECRET",
  ];
  for (const title of cases) {
    const output = sanitizeTabTitle(title, url);
    assert.ok(!output.includes("SECRET"), `leaked for ${title}: ${output}`);
    assert.ok(!output.includes("?"), `kept a query for ${title}: ${output}`);
    assert.ok(!output.includes("pass@"), `kept userinfo for ${title}: ${output}`);
  }
});

test("leaves prose titles alone", () => {
  const url = "https://logs.example.com/app/discover";
  for (const title of ["Discover - Kibana", "Node.js and Kibana", "<blank>"]) {
    assert.equal(sanitizeTabTitle(title, url), title);
  }
});

/**
 * The hosts editor saves whatever `validateAllowedHostsInput` accepts, so the
 * two halves must agree on every shape: an accepted token must be a host that
 * `parseAllowedHosts` would later match against a real tab URL, and anything
 * else must be refused with the offending entry named. Fixtures stay on
 * RFC 2606 reserved names.
 */
test("accepts bare hostnames and normalizes the list", () => {
  const input = " Example.COM,\n  logs.example.org   a.example.test \nexample.com ";
  const result = validateAllowedHostsInput(input);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.hosts, [
    "example.com",
    "logs.example.org",
    "a.example.test",
  ]);
  assert.equal(result.normalized, "example.com\nlogs.example.org\na.example.test");
  assert.deepEqual(parseAllowedHosts(result.normalized), result.hosts);
});

test("accepts an empty list as fail-closed", () => {
  for (const input of ["", "   ", "\n\n", " , "]) {
    const result = validateAllowedHostsInput(input);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.hosts, []);
    assert.equal(result.normalized, "");
  }
});

test("refuses schemes, paths, ports, credentials and wildcards", () => {
  const cases = [
    "https://example.com",
    "example.com/app/discover",
    "example.com:9243",
    "user:pass@example.com",
    "user@example.com",
    "*.example.com",
    "example.com/path",
    "example.com?query=1",
    "example.com#fragment",
  ];
  for (const input of cases) {
    const result = validateAllowedHostsInput(input);
    assert.equal(result.ok, false, `accepted ${input}`);
    if (result.ok) continue;
    assert.ok(result.message.startsWith("Invalid host entry:"), result.message);
  }
});

test("refuses malformed hostnames", () => {
  // A default port leaves `new URL().port` empty, so the explicit `:` guard in
  // `validateAllowedHostsInput` is what refuses it.
  const cases = [
    "example..com",
    ".example.com",
    "example.com.",
    "http://",
    "example.com:443",
  ];
  for (const input of cases) {
    const result = validateAllowedHostsInput(input);
    assert.equal(result.ok, false, `accepted ${input}`);
  }
});

test("names every rejected entry", () => {
  const result = validateAllowedHostsInput(
    "example.com https://example.org *.example.test",
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.invalidEntries, [
    "https://example.org",
    "*.example.test",
  ]);
  assert.ok(result.message.includes("https://example.org"), result.message);
  assert.ok(result.message.includes("*.example.test"), result.message);
});

test("refuses control characters and oversized input", () => {
  const withControl = validateAllowedHostsInput("example.com\u0000");
  assert.equal(withControl.ok, false);
  if (!withControl.ok) {
    assert.equal(
      withControl.message,
      "Allowed hosts must not contain control characters.",
    );
  }

  const tooLong = validateAllowedHostsInput(
    "a".repeat(ALLOWED_HOSTS_MAX_CHARS + 1),
  );
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) {
    assert.equal(
      tooLong.message,
      `Allowed hosts must be at most ${ALLOWED_HOSTS_MAX_CHARS} characters.`,
    );
  }

  // Exactly at the ceiling is still accepted: 341 `example.com` entries joined
  // by newlines are 3750 characters, and the remaining 346 are trailing
  // separators, which carry no token.
  const ceilingParts: string[] = [];
  let ceilingLength = 0;
  while (ceilingLength + "example.com".length + 1 <= ALLOWED_HOSTS_MAX_CHARS) {
    ceilingParts.push("example.com");
    ceilingLength += "example.com".length + 1;
  }
  const atCeiling = ceilingParts
    .join("\n")
    .padEnd(ALLOWED_HOSTS_MAX_CHARS, "\n");
  assert.equal(atCeiling.length, ALLOWED_HOSTS_MAX_CHARS);
  const atLimit = validateAllowedHostsInput(atCeiling);
  assert.equal(atLimit.ok, true);
  if (atLimit.ok) {
    assert.deepEqual(atLimit.hosts, ["example.com"]);
    assert.equal(atLimit.normalized, "example.com");
  }
});
