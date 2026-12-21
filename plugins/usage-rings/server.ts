import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { extractAntigravityAcpCommands, isAntigravityProvider, toProviderUsage } from "./antigravity-usage.ts";
import {
  contract, hostContract, preferencesSchema, providerUsageContract, providerUsageStatusSchema, usageResponseSchema, usageSchema,
  type Overview, type Usage,
} from "./contract.ts";
import { orderedProviders, type ProviderPreference } from "./limits.ts";

const PLUGIN_ID = "usage-rings";
const ANTIGRAVITY_CACHE_TTL_MS = 60_000;
const STATUS_LINE_INTERVALS = new Map([["5m", 5 * 60_000], ["15m", 15 * 60_000]]);
const resourceIdTupleSchema = z.tuple([z.string().min(1), z.string().min(1)]);
const externalResourceListSchema = z.object({ resources: z.array(z.object({
  id: z.string(), providerId: z.string(), label: z.string(),
  scope: z.object({ kind: z.enum(["shared", "host"]), hostId: z.string().optional() }),
})) });
const externalUsageSchema = z.object({
  usage: z.object({
    status: z.string(), accountEmail: z.string().nullable().optional(), planLabel: z.string().nullable().optional(),
    message: z.string().optional(),
    windows: z.array(z.object({ label: z.string(), usedPercent: z.number(), resetsAt: z.string().nullable().optional() })).optional(),
  }),
});

interface ExternalResourceEntry {
  providerId: string;
  id: string;
  label: string;
  displayName: string;
  usage: Usage | null;
}

function normalizeExternalUsage(raw: z.infer<typeof externalUsageSchema>["usage"]): Usage {
  if (raw.status === "ok") {
    return {
      status: "ok",
      accountEmail: raw.accountEmail ?? null,
      planLabel: raw.planLabel ?? null,
      windows: (raw.windows ?? []).map(window => ({
        label: window.label,
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt ?? null,
      })),
    };
  }
  if (raw.status === "not_installed" || raw.status === "unauthenticated" || raw.status === "expired") {
    return raw.message ? { status: raw.status, message: raw.message } : { status: raw.status };
  }
  return { status: "error", message: raw.message ?? "Не удалось получить лимиты." };
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    antigravitySource: {
      type: "select",
      label: "Источник лимитов Antigravity",
      description: "statusLine показывает сохранённый снимок. Требуется Python 3 на macOS или Linux.",
      options: ["provider", "statusLine"],
      experimental_optionLabels: { provider: "Провайдер", statusLine: "statusLine" },
      default: "provider",
    },
    antigravityStatusLineInterval: {
      type: "select",
      label: "Обновление снимка Antigravity",
      description: "Интервал statusLine для видимых колец. Открытие «Расхода провайдера» запрашивает снимок сразу.",
      options: ["manual", "5m", "15m"],
      experimental_optionLabels: { manual: "Вручную", "5m": "Раз в 5 минут", "15m": "Раз в 15 минут" },
      default: "manual",
    },
  });
  settings.onChange(() => bb.rpc.experimental_invalidate(["usage-rings"]));
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const antigravityCache = new Map<string, { fetchedAt: number; usage: Usage }>();
  const antigravityInflight = new Map<string, Promise<{ fetchedAt: number; usage: Usage }>>();
  const statusLineInflight = new Map<string, Promise<Usage>>();
  const statusLineAttempts = new Map<string, { startedAt: number; failure?: Usage }>();

  async function readStatusLine(
    hostId: string,
    { refresh = false, autoRefresh = false, signal }: { refresh?: boolean; autoRefresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<Usage> {
    const key = `antigravity-statusline:${hostId}`;
    let snapshot: Extract<Usage, { status: "ok" }> | undefined;
    if (!refresh) {
      const saved = usageSchema.safeParse(await bb.storage.kv.get(key));
      if (saved.success && saved.data.status === "ok" && saved.data.statusLineObservedAt !== undefined) {
        snapshot = saved.data;
      }
      const interval = autoRefresh ? STATUS_LINE_INTERVALS.get((await settings.get()).antigravityStatusLineInterval) : undefined;
      const previousAttempt = statusLineAttempts.get(hostId);
      const lastUpdate = Math.max(snapshot?.statusLineObservedAt ?? 0, previousAttempt?.startedAt ?? 0);
      if (!interval || (!statusLineInflight.has(hostId) && Date.now() - lastUpdate < interval)) {
        return snapshot ?? previousAttempt?.failure
          ?? { status: "error", message: "Нажмите «Обновить лимиты», чтобы получить снимок statusLine." };
      }
    }
    signal?.throwIfAborted();
    let pending = statusLineInflight.get(hostId);
    if (!pending) {
      const attempt: { startedAt: number; failure?: Usage } = { startedAt: Date.now() };
      statusLineAttempts.set(hostId, attempt);
      pending = readAntigravityPreferredCommands()
        .then(preferredCommands => host.call(
          "readAntigravityStatusLine",
          preferredCommands.length ? { preferredCommands } : {},
          { hostId, timeoutMs: 16_000 },
        ))
        .then(async usage => {
          if (usage.status === "ok") await bb.storage.kv.set(key, usage);
          return usage;
        })
        .catch((): Usage => ({ status: "error", message: "Не удалось прочитать statusLine Antigravity CLI." }))
        .then(usage => {
          if (usage.status !== "ok") attempt.failure = usage;
          return usage;
        })
        .finally(() => statusLineInflight.delete(hostId));
      statusLineInflight.set(hostId, pending);
    }
    const usage = await raceAbort(pending, signal);
    return !refresh && usage.status !== "ok" && snapshot ? snapshot : usage;
  }

  async function readAntigravityPreferredCommands(): Promise<string[]> {
    const getSettings = bb.sdk.plugins?.getSettings;
    if (typeof getSettings !== "function") return [];
    try {
      const settings = await getSettings({ pluginId: "provider-acp" });
      return extractAntigravityAcpCommands(settings.values?.customAgents);
    } catch {
      return [];
    }
  }

  async function readAntigravitySnapshot(
    hostId: string,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<{ fetchedAt: number; usage: Usage }> {
    const cached = antigravityCache.get(hostId);
    if (!force && cached && Date.now() - cached.fetchedAt < ANTIGRAVITY_CACHE_TTL_MS) return cached;
    let pending = !force ? antigravityInflight.get(hostId) : undefined;
    if (!pending) {
      const request = readAntigravityPreferredCommands()
        .then(preferredCommands => host.call(
          "readAntigravityUsage",
          preferredCommands.length ? { preferredCommands } : {},
          { hostId, timeoutMs: 30_000 },
        ))
        .then(usage => {
          const snapshot = { fetchedAt: Date.now(), usage };
          if (usage.status !== "error") antigravityCache.set(hostId, snapshot);
          else antigravityCache.delete(hostId);
          return snapshot;
        })
        .catch(() => {
          antigravityCache.delete(hostId);
          return {
            fetchedAt: Date.now(),
            usage: { status: "error", message: "Не удалось получить лимиты Google Antigravity." } as Usage,
          };
        })
        .finally(() => {
          if (antigravityInflight.get(hostId) === request) antigravityInflight.delete(hostId);
        });
      antigravityInflight.set(hostId, request);
      pending = request;
    }
    return raceAbort(pending, signal);
  }

  async function readAntigravity(hostId: string, force: boolean, signal?: AbortSignal): Promise<Usage> {
    return (await readAntigravitySnapshot(hostId, force, signal)).usage;
  }

  async function readExternalUsage(
    hostId: string | null,
    providers: { id: string; displayName: string }[],
    saved: readonly ProviderPreference[],
    nativeAccountIds: ReadonlySet<string>,
    skipAntigravity: boolean,
    refresh = false,
    signal?: AbortSignal,
  ): Promise<ExternalResourceEntry[]> {
    const discover = bb.sdk.plugins.experimental_discoverRpc;
    if (typeof discover !== "function") return [];
    const [listDiscovered, getDiscovered] = await Promise.all([
      discover({ method: "provider-usage.v1.listResources", signal }),
      discover({ method: "provider-usage.v1.getResource", signal }),
    ]);
    const listMethods = listDiscovered.filter(
      method => method.method === "provider-usage.v1.listResources" && method.pluginId !== PLUGIN_ID,
    );
    const getByPlugin = new Map(
      getDiscovered
        .filter(method => method.method === "provider-usage.v1.getResource")
        .map(method => [method.pluginId, method]),
    );
    const disabledIds = new Set(saved.filter(pref => !pref.enabled).map(pref => pref.id));
    const entries = await Promise.all(listMethods.map(async method => {
      const getMethod = getByPlugin.get(method.pluginId);
      if (!getMethod) return [] as ExternalResourceEntry[];
      let listed: z.infer<typeof externalResourceListSchema>;
      try {
        listed = externalResourceListSchema.parse(await bb.sdk.plugins.callRpc({
          pluginId: method.pluginId, method: method.method, input: {}, outputSchema: externalResourceListSchema, signal,
        }));
      } catch {
        return [] as ExternalResourceEntry[];
      }
      const matching = listed.resources.filter(resource =>
        (resource.scope.kind !== "host" || resource.scope.hostId === hostId)
        && (!skipAntigravity || !isAntigravityProvider({ id: resource.providerId })));
      return Promise.all(matching.map(async (resource): Promise<ExternalResourceEntry | null> => {
        // Built-in providers (provider-codex, provider-acp, …) also expose
        // provider-usage.v1 resources that bb--provider-usage already aggregates
        // under `${pluginId}:${resource.id}`; skip them to avoid duplicate accounts.
        if (nativeAccountIds.has(resource.id) || nativeAccountIds.has(`${method.pluginId}:${resource.id}`)) {
          return null;
        }
        const displayName = providers.find(provider => provider.id === resource.providerId)?.displayName ?? resource.label;
        if (disabledIds.has(resource.providerId)) {
          return { providerId: resource.providerId, id: resource.id, label: resource.label, displayName, usage: null };
        }
        try {
          const data = externalUsageSchema.parse(await bb.sdk.plugins.callRpc({
            pluginId: getMethod.pluginId, method: getMethod.method,
            input: { resourceId: resource.id, refresh }, outputSchema: externalUsageSchema, signal,
          }));
          return { providerId: resource.providerId, id: resource.id, label: resource.label, displayName, usage: normalizeExternalUsage(data.usage) };
        } catch {
          /* One external provider must not hide native limits. */
          return null;
        }
      }));
    }));
    return entries.flat().filter((entry): entry is ExternalResourceEntry => entry !== null);
  }

  async function resetTarget(input: { hostId: string | null; accountId: string }, signal?: AbortSignal) {
    const hostId = input.hostId ?? (await bb.sdk.system.config()).primaryHostId;
    if (!hostId) throw new Error("Выберите компьютер с установленным Codex CLI.");
    const data = await read(hostId, { signal });
    if (data.error) throw new Error(data.error);
    const account = data.providers.find(p => p.id === "codex")?.accounts.find(a => a.id === input.accountId);
    const email = account?.usage?.status === "ok" ? account.usage.accountEmail : null;
    if (!email) throw new Error("Аккаунт Codex не определён. Обновите лимиты и проверьте вход.");
    return { hostId, email };
  }
  async function preferences() {
    return preferencesSchema.parse(await bb.storage.kv.get("providers") ?? []);
  }

  const getUsage = (input: { force: boolean; machineIds: string[] | null; providerIds: string[]; maxAgeMs: number }, signal?: AbortSignal) =>
    bb.sdk.plugins.callRpc({
      pluginId: "bb--provider-usage", method: "getUsage", input, outputSchema: usageResponseSchema, signal,
    });

  async function read(
    hostId: string | null,
    { force = false, signal, refreshProviderId, autoRefreshStatusLine = false }:
      { force?: boolean; signal?: AbortSignal; refreshProviderId?: string; autoRefreshStatusLine?: boolean } = {},
  ): Promise<Overview> {
    const selectedHost = hostId ?? (await bb.sdk.system.config()).primaryHostId;
    const [saved, usageRoster, allProviders, { antigravitySource }] = await Promise.all([
      preferences(),
      bb.sdk.providers.list(selectedHost ? { capability: "usage", hostId: selectedHost } : { capability: "usage" }),
      bb.sdk.providers.list(selectedHost ? { hostId: selectedHost } : {}),
      settings.get(),
    ]);
    const useStatusLine = antigravitySource === "statusLine";
    const nativeUsageIds = new Set(usageRoster.map(provider => provider.id));
    const hasNativeAntigravity = usageRoster.some(isAntigravityProvider);
    const antigravityProviders = hasNativeAntigravity
      ? []
      : allProviders.filter(provider => !nativeUsageIds.has(provider.id) && isAntigravityProvider(provider));
    const antigravityIds = new Set(antigravityProviders.map(provider => provider.id));
    const statusLineProviders = useStatusLine ? [...usageRoster, ...antigravityProviders].filter(isAntigravityProvider) : [];
    const statusLineIds = new Set(statusLineProviders.map(provider => provider.id));
    const input = { force: false, machineIds: selectedHost ? [selectedHost] : null, providerIds: [] as string[], maxAgeMs: 60_000 };
    let machine: Awaited<ReturnType<typeof getUsage>>["machines"][number] | undefined;
    let antigravityUsage: Usage | null = null;
    let error: string | null = null;
    try {
      const inventory = await getUsage(input, signal);
      machine = selectedHost ? inventory.machines.find(m => m.id === selectedHost) : inventory.machines.find(m => m.status === "connected");
      const enabledNative = usageRoster.filter(provider => !statusLineIds.has(provider.id)
        && (saved.find(p => p.id === provider.id)?.enabled
          ?? machine?.providers.some(p => p.providerId === provider.id && p.usage?.status !== "not_installed") ?? false));
      const enabledAntigravity = (useStatusLine ? statusLineProviders : antigravityProviders)
        .filter(provider => saved.find(p => p.id === provider.id)?.enabled ?? true);
      if (machine?.status === "connected") {
        const machineId = machine.id;
        const refreshStatusLine = force && enabledAntigravity.some(p => p.id === refreshProviderId);
        const antigravityRead = !enabledAntigravity.length ? null : useStatusLine
          ? readStatusLine(machineId, { refresh: refreshStatusLine, autoRefresh: autoRefreshStatusLine, signal })
          : readAntigravity(machineId, force, signal);
        const [loaded, loadedAntigravity] = await Promise.all([
          enabledNative.length ? getUsage({ ...input, machineIds: [machineId], providerIds: enabledNative.map(p => p.id), force }, signal) : Promise.resolve(null),
          antigravityRead,
        ]);
        if (loaded) machine = loaded.machines.find(m => m.id === machineId);
        antigravityUsage = loadedAntigravity;
      }
      error = !machine ? "Компьютер с данными лимитов не найден."
        : machine.status !== "connected" ? "Компьютер отключён. Данные не обновлены."
        : machine.error ? "Не удалось обновить лимиты. Данные могут быть устаревшими." : null;
    } catch {
      error = "Не удалось прочитать лимиты. Проверьте, включён ли встроенный Provider Usage.";
    }
    const nativeAccountIds = new Set((machine?.providers ?? []).map(provider => provider.id));
    let external: ExternalResourceEntry[] = [];
    try { external = await readExternalUsage(selectedHost, allProviders, saved, nativeAccountIds, useStatusLine, force, signal); } catch { /* Native provider limits remain available. */ }
    const seenRosterIds = new Set([...nativeUsageIds, ...antigravityIds]);
    const externalProviders = [] as { id: string; displayName: string; logoUrl?: string | null; icon?: Overview["providers"][number]["icon"]; strings?: Overview["providers"][number]["strings"] }[];
    for (const resource of external) {
      if (seenRosterIds.has(resource.providerId)) continue;
      seenRosterIds.add(resource.providerId);
      externalProviders.push(allProviders.find(provider => provider.id === resource.providerId) ?? {
        id: resource.providerId, displayName: resource.displayName, logoUrl: null, icon: null, strings: null,
      });
    }
    const roster = [...usageRoster, ...antigravityProviders, ...externalProviders];
    const providers = roster.map(provider => {
      const accounts = antigravityIds.has(provider.id) || statusLineIds.has(provider.id)
        ? (antigravityUsage ? [{ id: `${provider.id}-account`, accountLabel: null, usage: antigravityUsage }] : [])
        : [
          ...(machine?.providers.filter(p => p.providerId === provider.id) ?? []),
          ...external
            .filter(resource => resource.providerId === provider.id && resource.usage !== null)
            .map(resource => ({ id: resource.id, accountLabel: resource.label, usage: resource.usage! })),
        ];
      return {
        id: provider.id, displayName: provider.displayName, logoUrl: provider.logoUrl ?? null, icon: provider.icon ?? null,
        strings: { iconTint: provider.strings?.iconTint ?? null }, accounts,
        enabled: saved.find(p => p.id === provider.id)?.enabled ?? accounts.some(p => p.usage?.status !== "not_installed"),
      };
    });
    return { providers: orderedProviders(providers, saved), preferences: saved, machineName: machine?.displayName ?? null, error };
  }
  bb.rpc.register(
    providerUsageContract,
    {
      async "provider-usage.v1.listResources"(_input, context) {
        const listHosts = bb.sdk.hosts?.list;
        if (typeof listHosts !== "function") return { resources: [] };
        const signal = context.experimental_signal;
        const hosts = await listHosts({ signal });
        const resources = (
          await Promise.all(
            hosts.map(async hostEntry => {
              const [usageRoster, allProviders] = await Promise.all([
                bb.sdk.providers.list({ hostId: hostEntry.id, capability: "usage", signal }).catch(() => []),
                bb.sdk.providers.list({ hostId: hostEntry.id, signal }).catch(() => []),
              ]);
              if (usageRoster.some(isAntigravityProvider)) return [];
              const nativeIds = new Set(usageRoster.map(provider => provider.id));
              return allProviders
                .filter(provider => !nativeIds.has(provider.id) && isAntigravityProvider(provider))
                .map(provider => ({
                  id: JSON.stringify([hostEntry.id, provider.id]),
                  accountKey: null,
                  providerId: provider.id,
                  label: provider.displayName,
                  scope: { kind: "host" as const, hostId: hostEntry.id, hostName: hostEntry.name },
                }));
            }),
          )
        ).flat();
        return { resources };
      },
      async "provider-usage.v1.getResource"({ resourceId, refresh }, context) {
        let parsedId: [string, string];
        try {
          parsedId = resourceIdTupleSchema.parse(JSON.parse(resourceId));
        } catch {
          throw new Error("Usage resource no longer exists.");
        }
        const [hostId, providerId] = parsedId;
        if (!isAntigravityProvider({ id: providerId })) {
          throw new Error("Usage resource no longer exists.");
        }
        const signal = context.experimental_signal;
        const getHost = bb.sdk.hosts?.get;
        if (typeof getHost === "function") {
          const hostEntry = await getHost({ hostId, signal });
          if (hostEntry.status === "disconnected") {
            return {
              accountKey: null,
              observedAt: null,
              usage: providerUsageStatusSchema.parse({
                status: "error",
                plan: null,
                accountEmail: null,
                planLabel: null,
                message: "Machine is disconnected.",
              }),
            };
          }
        }
        const [usageRoster, allProviders] = await Promise.all([
          bb.sdk.providers.list({ hostId, capability: "usage", signal }),
          bb.sdk.providers.list({ hostId, signal }),
        ]);
        if (usageRoster.some(isAntigravityProvider) || !allProviders.some(provider => provider.id === providerId)) {
          throw new Error("Usage resource no longer exists.");
        }
        if ((await settings.get()).antigravitySource === "statusLine") {
          const usage = await readStatusLine(hostId, { signal });
          return { accountKey: null, observedAt: usage.status === "ok" ? usage.statusLineObservedAt ?? null : null, usage: toProviderUsage(usage) };
        }
        const snapshot = await readAntigravitySnapshot(hostId, refresh, signal);
        return {
          accountKey: null,
          observedAt: snapshot.usage.status === "ok" ? snapshot.fetchedAt : null,
          usage: toProviderUsage(snapshot.usage),
        };
      },
      async "provider-usage.v1.getStatusLine"({ hostId, refresh, autoRefresh }, context) {
        const usage = await readStatusLine(hostId, { refresh, autoRefresh, signal: context.experimental_signal });
        return {
          accountKey: null,
          observedAt: usage.status === "ok" ? usage.statusLineObservedAt ?? null : null,
          usage: toProviderUsage(usage),
        };
      },
    },
    {
      experimental_discoverable: true,
      experimental_description: "Host-local Google Antigravity usage read via agy CLI.",
    },
  );
  bb.rpc.register(contract, {
    async resets(input, context) {
      const target = await resetTarget(input, context.experimental_signal);
      return host.call("readResets", { expectedEmail: target.email }, { hostId: target.hostId, signal: context.experimental_signal, timeoutMs: 60_000 });
    },
    async consumeReset(input, context) {
      const target = await resetTarget(input, context.experimental_signal);
      try {
        return await host.call("consumeReset", {
          expectedEmail: target.email, expectedAccountId: input.expectedAccountId,
          creditId: input.creditId, idempotencyKey: input.idempotencyKey, confirmed: input.confirmed,
        }, { hostId: target.hostId, signal: context.experimental_signal, timeoutMs: 60_000 });
      } finally { bb.rpc.experimental_invalidate(["usage-rings"]); }
    },
    overview: ({ hostId, autoRefreshStatusLine }, context) => read(hostId, { autoRefreshStatusLine, signal: context.experimental_signal }),
    async panelStatusLine({ machineName, selectedHostId }, context) {
      if ((await settings.get()).antigravitySource !== "statusLine") return null;
      const signal = context.experimental_signal;
      const { machines } = await getUsage({ force: false, machineIds: null, providerIds: [], maxAgeMs: 60_000 }, signal);
      const matches = machines.filter(machine => machine.displayName === machineName);
      const machine = matches.find(item => item.id === selectedHostId) ?? (matches.length === 1 ? matches[0] : undefined);
      if (!machine || machine.id.startsWith("source:") || machine.status !== "connected" ||
          !machine.providers.some(provider => provider.providerId === "acp-antigravity")) return null;
      const usage = await readStatusLine(machine.id, { refresh: true, signal });
      bb.rpc.experimental_invalidate(["usage-rings"]);
      if (usage.status === "ok") return { usage, refreshError: null };
      return {
        usage: await readStatusLine(machine.id, { signal }),
        refreshError: usage.message ?? "Не удалось обновить statusLine.",
      };
    },
    async savePreferences(rows) {
      await bb.storage.kv.set("providers", rows);
      bb.rpc.experimental_invalidate(["usage-rings"]);
      return rows;
    },
    async refresh({ hostId, providerId }, context) {
      const result = await read(hostId, { force: true, signal: context.experimental_signal, refreshProviderId: providerId });
      bb.rpc.experimental_invalidate(["usage-rings"]);
      if (result.error) throw new Error(result.error);
      if (providerId && isAntigravityProvider({ id: providerId }) && (await settings.get()).antigravitySource === "statusLine") {
        const usage = result.providers.find(p => p.id === providerId)?.accounts[0]?.usage;
        if (usage && usage.status !== "ok") throw new Error(usage.message ?? "Не удалось обновить statusLine.");
      }
      return null;
    },
  });
  for (const event of ["thread.idle", "thread.failed"] as const) {
    bb.events.on(event, () => {
      antigravityCache.clear();
      bb.rpc.experimental_invalidate(["usage-rings"]);
    });
  }
}
