import spawn from "cross-spawn";
import { execFile, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { providerUsageStatusSchema, usageSchema, type ProviderUsageStatus, type Usage } from "./contract.ts";

const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const TIMEOUT_MS = 25_000;
const AGY_ARGS = ["--print", "/usage", "--output-format", "json", "--print-timeout", "20s"] as const;

const agyBucketSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  window: z.string().optional(),
  remaining_fraction: z.number().finite(),
  reset_time: z.string().nullable().optional(),
});

const agyGroupSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  buckets: z.array(agyBucketSchema),
});

const agyOutputSchema = z.object({
  status: z.string(),
  response: z.string().optional(),
  error: z.string().optional(),
  command: z.object({
    name: z.string(),
    data: z.object({
      groups: z.array(agyGroupSchema),
    }).optional(),
  }).optional(),
});

export function isAntigravityProvider(provider: { id: string }): boolean {
  return /^(acp-)?antigravity(-acp)?$/i.test(provider.id);
}

const customAcpAgentSchema = z.object({
  id: z.string().optional(),
  command: z.string().optional(),
});

export function extractAntigravityAcpCommands(customAgentsRaw: unknown): string[] {
  if (typeof customAgentsRaw !== "string" || !customAgentsRaw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(customAgentsRaw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const commands = new Set<string>();
  for (const item of parsed) {
    const entry = customAcpAgentSchema.safeParse(item);
    if (!entry.success) continue;
    const id = entry.data.id?.trim();
    const command = entry.data.command?.trim();
    if (id && command && isAntigravityProvider({ id })) commands.add(command);
  }
  return Array.from(commands);
}

function classifyFailure(text: string): Usage {
  if (/session expired|token expired|re-?auth|re-?login/i.test(text)) {
    return { status: "expired", message: "Сессия Google Antigravity истекла. Войдите снова." };
  }
  if (/not logged in|not authenticated|unauthenticated|unauthorized|sign in|log in|login required|credentials/i.test(text)) {
    return { status: "unauthenticated", message: "Войдите в Google Antigravity и обновите лимиты." };
  }
  return { status: "error", message: "Не удалось получить лимиты Google Antigravity." };
}

function normalizeWindowLabel(bucket: z.infer<typeof agyBucketSchema>): string {
  if (bucket.window && /^(5h|5[- ]?hours?|five[- ]?hour)$/i.test(bucket.window)) return "Five-hour limit";
  if (bucket.window && /^(weekly|7d|week)$/i.test(bucket.window)) return "Weekly limit";
  if (/five[- ]?hour|5h/i.test(bucket.name)) return "Five-hour limit";
  if (/weekly/i.test(bucket.name)) return "Weekly limit";
  return bucket.name;
}

function extractJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { /* Fall back to scanning lines for a JSON payload. */ }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try { return JSON.parse(line); } catch { /* Keep scanning. */ }
  }
  return null;
}

export function parseAntigravityUsage(stdout: string): Usage {
  const raw = extractJson(stdout);
  const parsed = agyOutputSchema.safeParse(raw);
  if (!parsed.success) return classifyFailure(stdout);
  const data = parsed.data;
  if (data.status !== "SUCCESS") {
    return classifyFailure([data.error, data.response].filter(Boolean).join("\n"));
  }
  const groups = data.command?.name === "usage" ? data.command.data?.groups : undefined;
  if (!groups) return { status: "error", message: "Antigravity CLI не вернул данные о лимитах." };

  const orderedGroups = [...groups].sort((a, b) => {
    const aGemini = /^Gemini Models$/i.test(a.name) ? 0 : 1;
    const bGemini = /^Gemini Models$/i.test(b.name) ? 0 : 1;
    return aGemini - bGemini;
  });

  const windows = orderedGroups.flatMap(group => group.buckets.map(bucket => {
    const remaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
    const usedPercent = Number(((1 - remaining) * 100).toFixed(4));
    const untouched = remaining >= 1 && !bucket.description;
    const resetsAt = untouched ? null : (bucket.reset_time?.trim() || null);
    return {
      label: normalizeWindowLabel(bucket),
      usedPercent,
      resetsAt,
      group: group.name,
    };
  }));

  return usageSchema.parse({ status: "ok", windows, accountEmail: null, planLabel: null });
}

function killProcessTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => {});
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill(); }
    const kill = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} }, 1000);
    kill.unref();
    child.once("close", () => clearTimeout(kill));
  }
}

export function defaultAgyCandidates(preferredCommands?: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const command of preferredCommands ?? []) {
    const trimmed = command.trim();
    if (trimmed) candidates.add(trimmed);
  }
  candidates.add("agy");
  const localBin = join(homedir(), ".local", "bin", process.platform === "win32" ? "agy.exe" : "agy");
  if (existsSync(localBin)) candidates.add(localBin);
  return Array.from(candidates);
}

type SpawnFn = (command: string, args: readonly string[], options: Record<string, unknown>) => ChildProcess;

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  notFound: boolean;
  overflow: boolean;
  timedOut: boolean;
  aborted: boolean;
}

function runCandidate(command: string, signal: AbortSignal | undefined, spawnFn: SpawnFn, timeoutMs: number): Promise<ExecResult> {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", notFound: false, overflow: false, timedOut: false, aborted: true });
      return;
    }
    const child = spawnFn(command, AGY_ARGS, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let overflow = false;
    let timedOut = false;
    let aborted = false;

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
      finish({ code: null, stdout, stderr, notFound: false, overflow, timedOut, aborted: true });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      finish({ code: null, stdout, stderr, notFound: false, overflow, timedOut: true, aborted });
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length + chunk.length > MAX_STDOUT_BYTES) {
        overflow = true;
        killProcessTree(child);
        finish({ code: null, stdout: "", stderr: "", notFound: false, overflow: true, timedOut, aborted });
        return;
      }
      stdout += chunk;
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.slice(0, MAX_STDERR_BYTES - stderr.length);
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({ code: null, stdout, stderr, notFound: error.code === "ENOENT", overflow, timedOut, aborted });
    });

    child.once("close", code => {
      finish({ code, stdout, stderr, notFound: false, overflow, timedOut, aborted });
    });
  });
}

export async function readAntigravityUsage(
  signal?: AbortSignal,
  options?: { spawn?: SpawnFn; candidates?: readonly string[]; preferredCommands?: readonly string[]; timeoutMs?: number },
): Promise<Usage> {
  const spawnFn: SpawnFn = options?.spawn ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
  const candidates = options?.candidates ?? defaultAgyCandidates(options?.preferredCommands);
  const timeoutMs = options?.timeoutMs ?? TIMEOUT_MS;

  let lastNotFound = false;
  for (const command of candidates) {
    const result = await runCandidate(command, signal, spawnFn, timeoutMs);
    if (result.aborted) throw signal?.reason instanceof Error ? signal.reason : new Error("Запрос лимитов Google Antigravity отменён.");
    if (result.notFound) { lastNotFound = true; continue; }
    if (result.overflow) return { status: "error", message: "Ответ Antigravity CLI слишком большой." };
    if (result.timedOut) return { status: "error", message: "Antigravity CLI не ответил вовремя." };
    if (result.code !== 0) {
      const parsedFromStdout = result.stdout.trim() ? parseAntigravityUsage(result.stdout) : null;
      if (parsedFromStdout && parsedFromStdout.status !== "error") return parsedFromStdout;
      return classifyFailure(`${result.stderr}\n${result.stdout}`);
    }
    return parseAntigravityUsage(result.stdout);
  }

  if (lastNotFound) {
    return { status: "not_installed", message: "Antigravity CLI (agy) не найден на этом компьютере." };
  }
  return { status: "error", message: "Не удалось получить лимиты Google Antigravity." };
}

function classifyWindowKind(label: string): "five-hour" | "weekly" | "custom" {
  if (/^(five[- ]?hour limit|5 hours?|5h)$/i.test(label)) return "five-hour";
  if (/^(weekly limit|weekly|7d|week)$/i.test(label)) return "weekly";
  return "custom";
}

function shortGroupLabel(group: string): string {
  const trimmed = group.trim();
  if (/^Gemini Models$/i.test(trimmed)) return "Gemini";
  if (/^Claude and GPT models$/i.test(trimmed)) return "Claude/GPT";
  if (/^Gemini 4 Argon$/i.test(trimmed)) return "Argon";
  return trimmed.replace(/\s+models?$/i, "").trim() || trimmed;
}

function shortWindowLabel(label: string, kind: "five-hour" | "weekly" | "custom"): string {
  if (kind === "five-hour") return "5h";
  if (kind === "weekly") return "7d";
  return label.trim() || "Limit";
}

function windowPriority(kind: "five-hour" | "weekly" | "custom"): number {
  if (kind === "five-hour") return 0;
  if (kind === "weekly") return 1;
  return 2;
}

export function toProviderUsage(usage: Usage): ProviderUsageStatus {
  if (usage.status === "ok") {
    const groupsOrder: string[] = [];
    const grouped = new Map<string, typeof usage.windows>();
    for (const window of usage.windows) {
      const key = window.group?.trim() ?? "";
      let list = grouped.get(key);
      if (!list) {
        list = [];
        grouped.set(key, list);
        groupsOrder.push(key);
      }
      list.push(window);
    }
    const distinctNamedGroups = groupsOrder.filter(Boolean).length;
    const ordered = groupsOrder.flatMap(key =>
      [...(grouped.get(key) ?? [])].sort(
        (a, b) => windowPriority(classifyWindowKind(a.label)) - windowPriority(classifyWindowKind(b.label)),
      ),
    );
    const windows = ordered.map((window, index) => {
      const baseKind = classifyWindowKind(window.label);
      const group = window.group?.trim() || null;
      const includeGroup = distinctNamedGroups > 1 && group !== null;
      const label = includeGroup
        ? `${shortGroupLabel(group)} · ${shortWindowLabel(window.label, baseKind)}`
        : (window.label.trim() || shortWindowLabel(window.label, baseKind));
      const kind = includeGroup ? "custom" : baseKind;
      const usedPercent = Number.isFinite(window.usedPercent) ? Math.max(0, window.usedPercent) : 0;
      const resetsAt = window.resetsAt?.trim() ? window.resetsAt.trim() : null;
      return {
        kind,
        id: `${index}:${group ?? "default"}:${label}`,
        label,
        usedPercent,
        resetsAt,
        model: group,
        cost: null,
      };
    });
    return providerUsageStatusSchema.parse({
      status: "ok",
      plan: null,
      accountEmail: usage.accountEmail ?? null,
      planLabel: usage.planLabel ?? null,
      windows,
    });
  }
  if (usage.status === "error") {
    return providerUsageStatusSchema.parse({
      status: "error",
      plan: null,
      accountEmail: null,
      planLabel: null,
      message: usage.message ?? "Не удалось получить лимиты Google Antigravity.",
    });
  }
  return providerUsageStatusSchema.parse({
    status: usage.status,
    plan: null,
    accountEmail: null,
    planLabel: null,
  });
}
