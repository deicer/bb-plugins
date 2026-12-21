import assert from "node:assert/strict";
import { test } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "./server.ts";
import { contract, providerUsageContract } from "./contract.ts";
import { parseStatusLineQuota } from "./antigravity-statusline.ts";

const settings = { define: () => ({ get: async () => ({ antigravitySource: "provider" }), onChange: () => {} }) };

test("shares the statusLine interval between rings and Provider Usage, preserves snapshots, and allows manual refresh", async t => {
  const providerId = "acp-antigravity";
  const values = new Map<string, unknown>();
  const handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {};
  const nativeReads: string[][] = [];
  let source = "provider";
  let interval = "manual";
  let now = Date.parse("2026-12-13T21:00:00Z");
  t.mock.method(Date, "now", () => now);
  let statusLineReads = 0;
  let current = parseStatusLineQuota({
    "gemini-5h": { remaining_fraction: 0.75, reset_time: "2026-12-19T05:00:00Z" },
    "gemini-weekly": { remaining_fraction: -1 },
    "3p-weekly": { remaining_fraction: 0.2, disabled: true },
  }, 123);
  const providers = [{ id: providerId, displayName: "Antigravity" }];
  const bb = {
    settings: { define: () => ({ get: async () => ({ antigravitySource: source, antigravityStatusLineInterval: interval }), onChange: () => {} }) },
    hosts: { experimental_client: () => ({ call: async (method: string) => {
      assert.equal(method, "readAntigravityStatusLine");
      statusLineReads++;
      return current;
    } }) },
    storage: { kv: { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => { values.set(key, value); } } },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-1" }) },
      providers: { list: async () => providers },
      plugins: { callRpc: async ({ input }: { input: { providerIds: string[] } }) => {
        nativeReads.push(input.providerIds);
        return { machines: [{ id: "host-1", displayName: "Mac", status: "connected", error: null, providers: [{
          id: "native", providerId, displayName: "Antigravity", usage: { status: "error", message: "eligibility" },
        }] }] };
      } },
    },
    rpc: { register: (_contract: unknown, methods: typeof handlers) => Object.assign(handlers, methods), experimental_invalidate: () => {} },
    events: { on: () => {} },
  } as unknown as BbPluginApi;
  plugin(bb);
  const overview = async (autoRefreshStatusLine = false) => contract.overview.output.parse(await handlers.overview!({ hostId: null, autoRefreshStatusLine }, {}));
  const refresh = (id?: string) => handlers.refresh!({ hostId: null, providerId: id }, {});
  const statusLine = "provider-usage.v1.getStatusLine";
  const providerUsage = async (autoRefresh: boolean) => providerUsageContract[statusLine].output.parse(
    await handlers[statusLine]!({ hostId: "host-1", refresh: false, autoRefresh }, {}));
  const panelStatusLine = async (machineName: string) => contract.panelStatusLine.output.parse(
    await handlers.panelStatusLine!({ machineName, selectedHostId: null }, {}));

  assert.equal((await overview()).providers[0]?.accounts[0]?.id, "native");
  assert.equal(await panelStatusLine("Mac"), null);
  assert.deepEqual(nativeReads.at(-1), [providerId]);
  nativeReads.length = 0;
  source = "statusLine";
  assert.equal((await overview(true)).providers[0]?.accounts[0]?.usage?.status, "error");
  assert.equal((await providerUsage(true)).usage.status, "error");
  await refresh("codex");
  await refresh();
  assert.equal(statusLineReads, 0);
  assert.ok(nativeReads.every(ids => !ids.includes(providerId)));

  await Promise.all([refresh(providerId), refresh(providerId)]);
  assert.equal(statusLineReads, 1);
  plugin(bb);
  const [{ accounts }] = (await overview()).providers;
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0]?.usage, {
    status: "ok", windows: [{ label: "Five-hour limit", group: "Gemini Models", usedPercent: 25, resetsAt: "2026-12-19T05:00:00Z" }],
    accountEmail: null, planLabel: null, statusLineObservedAt: 123,
  });
  current = { status: "error", message: "no quota" };
  await assert.rejects(() => refresh(providerId), /no quota/);
  assert.deepEqual((await overview()).providers[0]?.accounts[0]?.usage, accounts[0]?.usage);
  interval = "5m";
  assert.equal((await providerUsage(true)).observedAt, 123);
  now += 5 * 60_000;
  assert.equal((await providerUsage(false)).observedAt, 123);
  assert.equal(statusLineReads, 2);

  current = parseStatusLineQuota({ "gemini-5h": { remaining_fraction: 0.7 } }, now);
  const [ring, panel] = await Promise.all([overview(true), providerUsage(true)]);
  assert.equal(panel.observedAt, now);
  assert.equal(ring.providers[0]?.accounts[0]?.usage?.status, "ok");
  assert.equal(statusLineReads, 3);

  interval = "15m";
  now += 5 * 60_000;
  await providerUsage(true);
  assert.equal(statusLineReads, 3);
  values.set("providers", [{ id: providerId, enabled: false }]);
  await refresh(providerId);
  assert.equal(statusLineReads, 3);

  assert.equal(await panelStatusLine("Another Mac"), null);
  current = parseStatusLineQuota({ "gemini-5h": { remaining_fraction: 0.6 } }, now);
  const refreshed = await panelStatusLine("Mac");
  assert.equal(statusLineReads, 4);
  assert.deepEqual(refreshed, { usage: current, refreshError: null });
  assert.equal((await providerUsage(false)).observedAt, now);
  current = { status: "error", message: "no quota" };
  assert.deepEqual(await panelStatusLine("Mac"), { usage: refreshed?.usage, refreshError: "no quota" });
});

test("RPC returns JSON with sparse provider artwork, persists selection/order, and respects disabled providers", async () => {
  const values = new Map<string, unknown>();
  const requested: string[][] = [];
  const hostCalls: unknown[] = [];
  let handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>>;
  const providers = [{ id: "codex", displayName: "Codex" }, { id: "claude", displayName: "Claude" }];
  const bb = {
    settings,
    hosts: { experimental_client: () => ({ call: async (method: string, input: unknown, options: unknown) => {
      hostCalls.push({ method, input, options });
      return { accountId: "workspace-1", email: "user@example.com", availableCount: 0, credits: [], windows: [] };
    } }) },
    storage: { kv: { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => { values.set(key, value); } } },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-1" }) },
      providers: { list: async () => providers },
      plugins: { callRpc: async ({ input }: { input: { providerIds: string[] } }) => {
        requested.push(input.providerIds);
        return { machines: [{ id: "host-1", displayName: "Laptop", status: "connected", error: null,
          providers: providers.map(p => ({ id: `${p.id}-account`, providerId: p.id, displayName: p.displayName,
            usage: { status: "ok", accountEmail: p.id === "codex" ? "user@example.com" : null, planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 11, resetsAt: null }] } })) }] };
      } },
    },
    rpc: { register: (_contract: unknown, registered: typeof handlers) => { handlers = registered; }, experimental_invalidate: () => {} },
    events: { on: () => {} },
  } as unknown as BbPluginApi;
  plugin(bb);
  async function call(method: keyof typeof contract, input: unknown) {
    const parsed = contract[method].input.parse(input);
    const result = await handlers![method]!(parsed, {});
    assert.deepEqual(result, JSON.parse(JSON.stringify(result)), "RPC output must contain no undefined fields");
    return contract[method].output.parse(result);
  }
  const initial = await call("overview", { hostId: null }) as { providers: { id: string; enabled: boolean }[] };
  assert.deepEqual(initial.providers.map(p => p.id), ["codex", "claude"]);
  await call("savePreferences", [{ id: "claude", enabled: true }, { id: "codex", enabled: false }]);
  plugin(bb);
  const after = await call("overview", { hostId: null }) as typeof initial;
  assert.deepEqual(after.providers.map(p => [p.id, p.enabled]), [["claude", true], ["codex", false]]);
  assert.deepEqual(requested.at(-1), ["claude"]);
  const resets = await call("resets", { hostId: "host-1", accountId: "codex-account" });
  assert.equal((resets as { availableCount: number }).availableCount, 0);
  assert.deepEqual(hostCalls, [{ method: "readResets", input: { expectedEmail: "user@example.com" }, options: { hostId: "host-1", signal: undefined, timeoutMs: 60_000 } }]);
  await assert.rejects(() => call("resets", { hostId: "host-1", accountId: "claude-account" }));
  await assert.rejects(() => call("savePreferences", [{ id: "codex", enabled: true }, { id: "codex", enabled: false }]));
});

test("discovers Google Antigravity, caches host usage until refresh/event, skips when disabled, and isolates errors", async () => {
  const values = new Map<string, unknown>();
  const requestedUsageIds: string[][] = [];
  let antigravityReads = 0;
  let shouldFailAntigravity = false;
  let handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>>;
  const listeners = new Map<string, () => void>();
  const nativeProviders = [{ id: "codex", displayName: "Codex" }];
  const allProviders = [
    { id: "codex", displayName: "Codex" },
    { id: "acp-antigravity-acp", displayName: "Google Antigravity", logoUrl: "/api/v1/system/providers/acp-antigravity-acp/logo" },
  ];
  const bb = {
    settings,
    hosts: { experimental_client: () => ({ call: async (method: string) => {
      if (method === "readAntigravityUsage") {
        antigravityReads++;
        if (shouldFailAntigravity) throw new Error("boom");
        return {
          status: "ok",
          accountEmail: null,
          planLabel: null,
          windows: [
            { label: "Weekly limit", usedPercent: 2, resetsAt: "2026-11-27T17:12:23Z", group: "Gemini Models" },
            { label: "Five-hour limit", usedPercent: 4, resetsAt: "2026-11-20T22:12:23Z", group: "Gemini Models" },
            { label: "Five-hour limit", usedPercent: 0, resetsAt: null, group: "Claude and GPT models" },
          ],
        };
      }
      throw new Error(`unexpected ${method}`);
    } }) },
    storage: { kv: { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => { values.set(key, value); } } },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-1" }) },
      providers: { list: async (args?: { capability?: string }) => args?.capability === "usage" ? nativeProviders : allProviders },
      plugins: { callRpc: async ({ input }: { input: { providerIds: string[] } }) => {
        requestedUsageIds.push(input.providerIds);
        return { machines: [{ id: "host-1", displayName: "Laptop", status: "connected", error: null,
          providers: [{ id: "codex-account", providerId: "codex", displayName: "Codex",
            usage: { status: "ok", accountEmail: "user@example.com", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 21, resetsAt: null }] } }] }] };
      } },
    },
    rpc: { register: (_contract: unknown, registered: typeof handlers) => { handlers = registered; }, experimental_invalidate: () => {} },
    events: { on: (event: string, listener: () => void) => { listeners.set(event, listener); } },
  } as unknown as BbPluginApi;
  plugin(bb);

  async function call(method: keyof typeof contract, input: unknown) {
    const parsed = contract[method].input.parse(input);
    const result = await handlers![method]!(parsed, {});
    assert.deepEqual(result, JSON.parse(JSON.stringify(result)), "RPC output must contain no undefined fields");
    return contract[method].output.parse(result);
  }

  const first = await call("overview", { hostId: null }) as { providers: { id: string; enabled: boolean; accounts: { usage?: { status: string; windows?: unknown[] } }[] }[] };
  assert.deepEqual(first.providers.map(p => [p.id, p.enabled]), [["codex", true], ["acp-antigravity-acp", true]]);
  assert.equal(first.providers[1]!.accounts[0]!.usage?.status, "ok");
  assert.equal(first.providers[1]!.accounts[0]!.usage?.windows?.length, 3);
  assert.equal(antigravityReads, 1);
  assert.deepEqual(requestedUsageIds.at(-1), ["codex"]);

  // Cached read does not re-invoke agy on host.
  await call("overview", { hostId: null });
  assert.equal(antigravityReads, 1);

  // Manual refresh bypasses cache.
  await call("refresh", { hostId: null });
  assert.equal(antigravityReads, 2);

  // Thread completion clears cache so next overview refreshes.
  listeners.get("thread.idle")?.();
  await call("overview", { hostId: null });
  assert.equal(antigravityReads, 3);

  // Disabling Google Antigravity skips host calls completely.
  await call("savePreferences", [{ id: "codex", enabled: true }, { id: "acp-antigravity-acp", enabled: false }]);
  listeners.get("thread.idle")?.();
  const disabled = await call("overview", { hostId: null }) as typeof first;
  assert.equal(disabled.providers[1]!.enabled, false);
  assert.equal(antigravityReads, 3);

  // Re-enabling with host failure isolates error to Google Antigravity while keeping Codex intact.
  await call("savePreferences", [{ id: "codex", enabled: true }, { id: "acp-antigravity-acp", enabled: true }]);
  shouldFailAntigravity = true;
  const failed = await call("overview", { hostId: null }) as typeof first;
  assert.equal(failed.providers[0]!.accounts[0]!.usage?.status, "ok");
  assert.equal(failed.providers[1]!.accounts[0]!.usage?.status, "error");
});

test("merges provider usage resources with strict RPC discovery, deduplicates providers, and skips disabled external providers", async () => {
  const values = new Map<string, unknown>();
  const getResourceCalls: string[] = [];
  let handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>>;
  const nativeProviders = [{ id: "codex", displayName: "Codex" }];
  const allProviders = [...nativeProviders, { id: "command-code", displayName: "Command Code" }];
  const discovered = [
    { pluginId: "command-code", method: "provider-usage.v1.listResources" },
    { pluginId: "command-code", method: "provider-usage.v1.getResource" },
  ];
  const bb = {
    settings,
    hosts: { experimental_client: () => ({ call: async () => ({ accountId: "workspace-1", email: "user@example.com", availableCount: 0, credits: [], windows: [] }) }) },
    storage: { kv: { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => { values.set(key, value); } } },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-1" }) },
      providers: { list: async (args?: { capability?: string }) => args?.capability === "usage" ? nativeProviders : allProviders },
      plugins: {
        experimental_discoverRpc: async (args?: { method?: string }) =>
          args?.method ? discovered.filter(entry => entry.method === args.method) : discovered,
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: any }) => {
          if (pluginId === "bb--provider-usage") return { machines: [{ id: "host-1", displayName: "Laptop", status: "connected", error: null, providers: [] }] };
          if (method === "provider-usage.v1.listResources") {
            return {
              resources: [
                { accountKey: null, id: "resource-1", providerId: "command-code", label: "Work", scope: { kind: "host", hostId: "host-1" } },
                { accountKey: null, id: "resource-2", providerId: "command-code", label: "Personal", scope: { kind: "host", hostId: "host-1" } },
              ],
            };
          }
          getResourceCalls.push(input.resourceId);
          return {
            accountKey: null,
            observedAt: Date.now(),
            usage: {
              status: "ok",
              plan: null,
              accountEmail: `${input.resourceId}@example.com`,
              planLabel: "Individual",
              windows: [{ kind: "custom", id: "credits", label: "Credits · 39% left", usedPercent: 61, resetsAt: null }],
            },
          };
        },
      },
    },
    rpc: { register: (_contract: unknown, registered: typeof handlers) => { handlers = registered; }, experimental_invalidate: () => {} },
    events: { on: () => {} },
  } as unknown as BbPluginApi;
  plugin(bb);
  const result = contract.overview.output.parse(await handlers!.overview!({ hostId: "host-1" }, {}));
  const commandCodes = result.providers.filter(provider => provider.id === "command-code");
  assert.equal(commandCodes.length, 1, "multiple external resources for one provider must not duplicate the provider row");
  assert.equal(commandCodes[0]!.enabled, true);
  assert.equal(commandCodes[0]!.accounts.length, 2);
  assert.deepEqual(getResourceCalls.sort(), ["resource-1", "resource-2"]);

  // Disabling the external provider keeps it visible in settings without polling getResource.
  await handlers!.savePreferences!([{ id: "codex", enabled: true }, { id: "command-code", enabled: false }], {});
  getResourceCalls.length = 0;
  const disabledResult = contract.overview.output.parse(await handlers!.overview!({ hostId: "host-1" }, {}));
  const disabledProvider = disabledResult.providers.find(provider => provider.id === "command-code");
  assert.ok(disabledProvider);
  assert.equal(disabledProvider.enabled, false);
  assert.equal(disabledProvider.accounts.length, 0);
  assert.deepEqual(getResourceCalls, []);
});

test("defaults Google Antigravity to disabled when agy CLI is not installed", async () => {
  let handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>>;
  const allProviders = [{ id: "acp-antigravity-acp", displayName: "Google Antigravity" }];
  const bb = {
    settings,
    hosts: { experimental_client: () => ({ call: async () => ({ status: "not_installed", message: "Antigravity CLI (agy) не найден." }) }) },
    storage: { kv: { get: async () => undefined, set: async () => {} } },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-1" }) },
      providers: { list: async (args?: { capability?: string }) => args?.capability === "usage" ? [] : allProviders },
      plugins: {
        callRpc: async () => ({ machines: [{ id: "host-1", displayName: "Laptop", status: "connected", error: null, providers: [] }] }),
      },
    },
    rpc: { register: (_contract: unknown, registered: typeof handlers) => { handlers = registered; }, experimental_invalidate: () => {} },
    events: { on: () => {} },
  } as unknown as BbPluginApi;
  plugin(bb);
  const result = contract.overview.output.parse(await handlers!.overview!({ hostId: "host-1" }, {}));
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0]!.id, "acp-antigravity-acp");
  assert.equal(result.providers[0]!.enabled, false);
});

test("skips provider-usage.v1 resources already aggregated by bb--provider-usage to avoid duplicate accounts", async () => {
  const values = new Map<string, unknown>();
  const getResourceCalls: string[] = [];
  let handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>>;
  const nativeProviders = [
    { id: "codex", displayName: "Codex" },
    { id: "acp-antigravity", displayName: "Antigravity" },
  ];
  const discovered = [
    { pluginId: "provider-codex", method: "provider-usage.v1.listResources" },
    { pluginId: "provider-codex", method: "provider-usage.v1.getResource" },
    { pluginId: "provider-acp", method: "provider-usage.v1.listResources" },
    { pluginId: "provider-acp", method: "provider-usage.v1.getResource" },
  ];
  const bb = {
    settings,
    hosts: { experimental_client: () => ({ call: async () => { throw new Error("should not call host"); } }) },
    storage: { kv: { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => { values.set(key, value); } } },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-1" }) },
      providers: { list: async () => nativeProviders },
      plugins: {
        experimental_discoverRpc: async (args?: { method?: string }) =>
          args?.method ? discovered.filter(entry => entry.method === args.method) : discovered,
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: any }) => {
          if (pluginId === "bb--provider-usage") {
            return {
              machines: [{
                id: "host-1",
                displayName: "Laptop",
                status: "connected",
                error: null,
                providers: [
                  {
                    id: 'provider-codex:["host-1","codex"]',
                    providerId: "codex",
                    displayName: "Codex",
                    usage: { status: "ok", accountEmail: "u@example.com", planLabel: "Prolite", windows: [{ label: "Weekly limit", usedPercent: 29, resetsAt: null }] },
                  },
                  {
                    id: 'provider-acp:["host-1","acp-antigravity"]',
                    providerId: "acp-antigravity",
                    displayName: "Antigravity",
                    usage: { status: "ok", accountEmail: null, planLabel: null, windows: [{ label: "Weekly · Gemini", usedPercent: 88, resetsAt: null }] },
                  },
                ],
              }],
            };
          }
          if (method === "provider-usage.v1.listResources") {
            if (pluginId === "provider-codex") {
              return { resources: [{ id: '["host-1","codex"]', providerId: "codex", label: "Codex", scope: { kind: "host", hostId: "host-1" } }] };
            }
            return { resources: [{ id: '["host-1","acp-antigravity"]', providerId: "acp-antigravity", label: "Antigravity", scope: { kind: "host", hostId: "host-1" } }] };
          }
          getResourceCalls.push(`${pluginId}:${input.resourceId}`);
          throw new Error("duplicate resource should not be fetched");
        },
      },
    },
    rpc: { register: (_contract: unknown, registered: typeof handlers) => { handlers = registered; }, experimental_invalidate: () => {} },
    events: { on: () => {} },
  } as unknown as BbPluginApi;
  plugin(bb);

  const result = contract.overview.output.parse(await handlers!.overview!({ hostId: "host-1" }, {}));
  const codex = result.providers.find(p => p.id === "codex");
  const agy = result.providers.find(p => p.id === "acp-antigravity");
  assert.equal(codex?.accounts.length, 1);
  assert.equal(agy?.accounts.length, 1);
  assert.deepEqual(getResourceCalls, []);
});

test("exposes Google Antigravity via provider-usage.v1 with shared cache, skips self-discovery, and respects native usage", async () => {
  const registered: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {};
  const discoverableOptions: unknown[] = [];
  let hostReads = 0;
  let host2Status: "connected" | "disconnected" = "disconnected";
  let nativeAntigravity = false;
  let selfDiscoveryCalled = false;

  const hosts = [
    { id: "host-1", name: "MacBook", status: "connected" as const },
    { id: "host-2", name: "Mini", status: "disconnected" as const },
  ];
  const allProviders = [
    { id: "codex", displayName: "Codex" },
    { id: "acp-antigravity-acp", displayName: "Google Antigravity" },
  ];

  const bb = {
    settings,
    hosts: {
      experimental_client: () => ({
        call: async (method: string) => {
          if (method !== "readAntigravityUsage") throw new Error(`unexpected ${method}`);
          hostReads++;
          return {
            status: "ok",
            accountEmail: null,
            planLabel: null,
            windows: [
              { label: "Weekly limit", usedPercent: 14, resetsAt: "2026-12-19T00:00:00Z", group: "Gemini Models" },
              { label: "Five-hour limit", usedPercent: 25, resetsAt: "2026-12-13T05:00:00Z", group: "Gemini Models" },
              { label: "Five-hour limit", usedPercent: 10, resetsAt: "2026-12-13T04:00:00Z", group: "Claude and GPT models" },
            ],
          };
        },
      }),
    },
    storage: { kv: { get: async () => undefined, set: async () => {} } },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-1" }) },
      hosts: {
        list: async () => hosts,
        get: async ({ hostId }: { hostId: string }) =>
          hostId === "host-1" ? { id: "host-1", name: "MacBook", status: "connected" } : { id: "host-2", name: "Mini", status: host2Status },
      },
      providers: {
        list: async (args?: { capability?: string }) => {
          if (args?.capability === "usage") {
            return nativeAntigravity ? allProviders : [{ id: "codex", displayName: "Codex" }];
          }
          return allProviders;
        },
      },
      plugins: {
        experimental_discoverRpc: async (args?: { method?: string }) => [
          { pluginId: "usage-rings", method: "provider-usage.v1.listResources" },
          { pluginId: "usage-rings", method: "provider-usage.v1.getResource" },
        ].filter(entry => !args?.method || entry.method === args.method),
        callRpc: async ({ pluginId }: { pluginId: string }) => {
          if (pluginId === "usage-rings") {
            selfDiscoveryCalled = true;
            throw new Error("usage-rings must not self-call provider-usage.v1");
          }
          return {
            machines: [{
              id: "host-1",
              displayName: "MacBook",
              status: "connected",
              error: null,
              providers: [{
                id: 'usage-rings:["host-1","acp-antigravity-acp"]',
                providerId: "acp-antigravity-acp",
                displayName: "Google Antigravity",
                usage: { status: "ok", accountEmail: null, planLabel: null, windows: [{ label: "Gemini · 5h", usedPercent: 25, resetsAt: null }] },
              }],
            }],
          };
        },
      },
    },
    rpc: {
      register: (_contract: unknown, handlers: typeof registered, options?: unknown) => {
        Object.assign(registered, handlers);
        if (options) discoverableOptions.push(options);
      },
      experimental_invalidate: () => {},
    },
    events: { on: () => {} },
  } as unknown as BbPluginApi;

  plugin(bb);

  assert.equal(discoverableOptions.some(o => (o as { experimental_discoverable?: boolean }).experimental_discoverable === true), true);

  // Inventory is metadata-only and does not invoke host CLI.
  const listed = providerUsageContract["provider-usage.v1.listResources"].output.parse(
    await registered["provider-usage.v1.listResources"]!({}, {}),
  );
  assert.equal(hostReads, 0);
  assert.deepEqual(
    listed.resources.map(r => [r.id, r.providerId, r.scope]),
    [
      ['["host-1","acp-antigravity-acp"]', "acp-antigravity-acp", { kind: "host", hostId: "host-1", hostName: "MacBook" }],
      ['["host-2","acp-antigravity-acp"]', "acp-antigravity-acp", { kind: "host", hostId: "host-2", hostName: "Mini" }],
    ],
  );

  // getResource reads host once, formats windows, and shares cache with overview and cached getResource.
  const first = providerUsageContract["provider-usage.v1.getResource"].output.parse(
    await registered["provider-usage.v1.getResource"]!({ resourceId: '["host-1","acp-antigravity-acp"]', refresh: false }, {}),
  );
  assert.equal(hostReads, 1);
  assert.equal(typeof first.observedAt, "number");
  assert.equal(first.usage.status, "ok");
  assert.deepEqual(
    first.usage.windows.map(w => [w.label, w.usedPercent]),
    [["Gemini · 5h", 25], ["Gemini · 7d", 14], ["Claude/GPT · 5h", 10]],
  );

  const overview = contract.overview.output.parse(await registered.overview!({ hostId: "host-1" }, {}));
  assert.equal(hostReads, 1, "overview reuses cached Antigravity snapshot populated by getResource");
  assert.equal(selfDiscoveryCalled, false, "overview must skip self provider-usage.v1 registration");
  const agy = overview.providers.find(p => p.id === "acp-antigravity-acp");
  assert.equal(agy?.accounts.length, 1);

  // refresh: true bypasses cache.
  await registered["provider-usage.v1.getResource"]!({ resourceId: '["host-1","acp-antigravity-acp"]', refresh: true }, {});
  assert.equal(hostReads, 2);

  // Disconnected host returns structured error without hitting host daemon.
  const disconnected = providerUsageContract["provider-usage.v1.getResource"].output.parse(
    await registered["provider-usage.v1.getResource"]!({ resourceId: '["host-2","acp-antigravity-acp"]', refresh: false }, {}),
  );
  assert.equal(disconnected.usage.status, "error");
  assert.equal(disconnected.observedAt, null);
  assert.equal(hostReads, 2);

  // Unknown/malformed resourceId throws.
  await assert.rejects(() =>
    registered["provider-usage.v1.getResource"]!({ resourceId: "not-json", refresh: false }, {}),
  );

  // When native capability: "usage" appears for Antigravity, listResources omits duplicates.
  nativeAntigravity = true;
  const afterNative = providerUsageContract["provider-usage.v1.listResources"].output.parse(
    await registered["provider-usage.v1.listResources"]!({}, {}),
  );
  assert.deepEqual(afterNative.resources, []);
  host2Status = "connected";
});

test("forwards provider-acp customAgents command for Antigravity to host readAntigravityUsage", async () => {
  const receivedInputs: unknown[] = [];
  let handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {};
  const bb = {
    settings,
    hosts: {
      experimental_client: () => ({
        call: async (method: string, input: unknown) => {
          if (method !== "readAntigravityUsage") throw new Error(`unexpected ${method}`);
          receivedInputs.push(input);
          return {
            status: "ok",
            accountEmail: null,
            planLabel: null,
            windows: [{ label: "Five-hour limit", usedPercent: 1, resetsAt: null, group: "Gemini Models" }],
          };
        },
      }),
    },
    storage: { kv: { get: async () => undefined, set: async () => {} } },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-1" }) },
      providers: {
        list: async (args?: { capability?: string }) =>
          args?.capability === "usage" ? [] : [{ id: "acp-antigravity-acp", displayName: "Google Antigravity" }],
      },
      plugins: {
        getSettings: async ({ pluginId }: { pluginId: string }) => {
          assert.equal(pluginId, "provider-acp");
          return {
            ok: true,
            schema: {},
            values: {
              customAgents: JSON.stringify([
                { id: "antigravity-acp", displayName: "Google Antigravity", command: "/opt/nodetool/antigravity/agy", args: ["acp"] },
              ]),
            },
          };
        },
        callRpc: async () => ({
          machines: [{ id: "host-1", displayName: "Laptop", status: "connected", error: null, providers: [] }],
        }),
      },
    },
    rpc: {
      register: (_contract: unknown, registered: Record<string, (input: unknown, context: unknown) => Promise<unknown>>) => {
        Object.assign(handlers, registered);
      },
      experimental_invalidate: () => {},
    },
    events: { on: () => {} },
  } as unknown as BbPluginApi;
  plugin(bb);

  const overview = contract.overview.output.parse(await handlers.overview!({ hostId: "host-1" }, {}));
  assert.equal(overview.providers[0]!.id, "acp-antigravity-acp");
  assert.deepEqual(receivedInputs, [{ preferredCommands: ["/opt/nodetool/antigravity/agy"] }]);
});
