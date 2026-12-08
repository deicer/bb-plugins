import { z } from "zod";

export const THREAD_MODES = ["default", "all", "errors-only", "off"] as const;
export type ThreadMode = (typeof THREAD_MODES)[number];
export const threadModeSchema = z.enum(THREAD_MODES);

export const DECISION_KINDS = [
  "scheduled-retry",
  "scheduled-nudge",
  "manual-push",
  "skipped",
  "exhausted",
  "cancelled",
] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
export const decisionKindSchema = z.enum(DECISION_KINDS);

export const TRIGGER_SOURCES = [
  "turn-failed",
  "thread-idle",
  "watchdog",
  "manual",
  "message-cancelled",
] as const;
export type TriggerSource = (typeof TRIGGER_SOURCES)[number];
export const triggerSourceSchema = z.enum(TRIGGER_SOURCES);

export interface AutoContinueSettings {
  enabled: boolean;
  retryOnError: boolean;
  nudgeOnIdle: boolean;
  maxAttempts: number;
  maxIdleNudges: number;
  initialDelaySeconds: number;
  maxDelaySeconds: number;
  idleDelaySeconds: number;
  watchdogLookbackMinutes: number;
  providers: string;
  idleNudgePrompt: string;
  fatalErrorPatterns: string;
  includeHiddenThreads: boolean;
}

export const DEFAULT_FATAL_ERROR_PATTERNS = [
  "refresh token was revoked",
  "log out and sign in again",
  "invalid_api_key",
  "invalid api key",
  "authentication failed",
  "unauthorized",
  "http 401",
  "insufficient_quota",
  "credit balance",
  "spend limit",
  "billing",
  "context_length_exceeded",
  "maximum context length",
  "prompt is too long",
  "model_not_found",
  "unsupported model",
  "aborted by user",
  "user aborted",
  "cancelled by user",
  "canceled by user",
].join("\n");

export const DEFAULT_IDLE_NUDGE_PROMPT =
  "Продолжай выполнение задачи с того места, где остановился.";

export const threadStateSchema = z.object({
  threadId: z.string(),
  mode: threadModeSchema,
  consecutiveErrorAttempts: z.number().int().nonnegative(),
  consecutiveIdleNudges: z.number().int().nonnegative(),
  lastRequestId: z.string().nullable(),
  lastIdleTextHash: z.string().nullable(),
  lastOutcome: decisionKindSchema.nullable(),
  lastReason: z.string().nullable(),
  lastDetail: z.string().nullable(),
  lastScheduledAt: z.number().nullable(),
  updatedAt: z.number(),
});

export type ThreadAutoContinueState = z.infer<typeof threadStateSchema>;

export const decisionRecordSchema = z.object({
  id: z.number().int(),
  threadId: z.string(),
  threadTitle: z.string().nullable(),
  providerId: z.string().nullable(),
  source: triggerSourceSchema,
  kind: decisionKindSchema,
  reason: z.string(),
  detail: z.string().nullable(),
  attempt: z.number().int().nullable(),
  maxAttempts: z.number().int().nullable(),
  scheduledFor: z.number().nullable(),
  createdAt: z.number(),
});

export type DecisionRecord = z.infer<typeof decisionRecordSchema>;

export const activeQueueItemSchema = z.object({
  queuedMessageId: z.string(),
  threadId: z.string(),
  threadTitle: z.string().nullable(),
  providerId: z.string().nullable(),
  kind: z.enum(["retry", "message"]),
  sendAt: z.number().nullable(),
  reason: z.string().nullable(),
});

export type ActiveQueueItem = z.infer<typeof activeQueueItemSchema>;

export const statusSummarySchema = z.object({
  enabled: z.boolean(),
  retryOnError: z.boolean(),
  nudgeOnIdle: z.boolean(),
  maxAttempts: z.number().int(),
  maxIdleNudges: z.number().int(),
  providers: z.string(),
  activeQueue: z.array(activeQueueItemSchema),
  exhaustedThreads: z.array(threadStateSchema),
  recentDecisions: z.array(decisionRecordSchema),
  stats: z.object({
    totalRetries24h: z.number().int(),
    totalNudges24h: z.number().int(),
    totalSkipped24h: z.number().int(),
    totalExhausted24h: z.number().int(),
  }),
});

export type StatusSummary = z.infer<typeof statusSummarySchema>;

export const threadSnapshotSchema = z.object({
  threadId: z.string(),
  globalEnabled: z.boolean(),
  mode: threadModeSchema,
  consecutiveErrorAttempts: z.number().int(),
  consecutiveIdleNudges: z.number().int(),
  maxAttempts: z.number().int(),
  maxIdleNudges: z.number().int(),
  lastOutcome: decisionKindSchema.nullable(),
  lastReason: z.string().nullable(),
  lastDetail: z.string().nullable(),
  lastScheduledAt: z.number().nullable(),
  updatedAt: z.number().nullable(),
});

export type ThreadSnapshot = z.infer<typeof threadSnapshotSchema>;

export const scanResultSchema = z.object({
  scanned: z.number().int(),
  scheduled: z.number().int(),
  skipped: z.number().int(),
  details: z.array(
    z.object({
      threadId: z.string(),
      outcome: z.enum(["scheduled", "skipped"]),
      reason: z.string(),
    }),
  ),
});

export type ScanResult = z.infer<typeof scanResultSchema>;

export const pushResultSchema = z.object({
  threadId: z.string(),
  action: z.enum(["retried", "nudged", "skipped"]),
  reason: z.string(),
});

export type PushResult = z.infer<typeof pushResultSchema>;
