import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  DecisionKind,
  DecisionRecord,
  ThreadAutoContinueState,
  ThreadMode,
  TriggerSource,
} from "./types.ts";

const MAX_DECISION_ROWS = 500;

export interface RecordDecisionInput {
  threadId: string;
  threadTitle: string | null;
  providerId: string | null;
  source: TriggerSource;
  kind: DecisionKind;
  reason: string;
  detail: string | null;
  attempt: number | null;
  maxAttempts: number | null;
  scheduledFor: number | null;
  createdAt?: number;
}

export interface UpsertThreadStatePatch {
  mode?: ThreadMode;
  consecutiveErrorAttempts?: number;
  consecutiveIdleNudges?: number;
  lastRequestId?: string | null;
  lastIdleTextHash?: string | null;
  lastOutcome?: DecisionKind | null;
  lastReason?: string | null;
  lastDetail?: string | null;
  lastScheduledAt?: number | null;
}

interface ThreadStateRow {
  thread_id: string;
  mode: string;
  consecutive_error_attempts: number;
  consecutive_idle_nudges: number;
  last_request_id: string | null;
  last_idle_text_hash: string | null;
  last_outcome: string | null;
  last_reason: string | null;
  last_detail: string | null;
  last_scheduled_at: number | null;
  updated_at: number;
}

interface DecisionRow {
  id: number;
  thread_id: string;
  thread_title: string | null;
  provider_id: string | null;
  source: string;
  kind: string;
  reason: string;
  detail: string | null;
  attempt: number | null;
  max_attempts: number | null;
  scheduled_for: number | null;
  created_at: number;
}

function mapThreadState(row: ThreadStateRow): ThreadAutoContinueState {
  return {
    threadId: row.thread_id,
    mode:
      row.mode === "all" ||
      row.mode === "errors-only" ||
      row.mode === "off" ||
      row.mode === "default"
        ? row.mode
        : "default",
    consecutiveErrorAttempts: row.consecutive_error_attempts,
    consecutiveIdleNudges: row.consecutive_idle_nudges,
    lastRequestId: row.last_request_id,
    lastIdleTextHash: row.last_idle_text_hash,
    lastOutcome: row.last_outcome as DecisionKind | null,
    lastReason: row.last_reason,
    lastDetail: row.last_detail,
    lastScheduledAt: row.last_scheduled_at,
    updatedAt: row.updated_at,
  };
}

function mapDecision(row: DecisionRow): DecisionRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    threadTitle: row.thread_title,
    providerId: row.provider_id,
    source: row.source as TriggerSource,
    kind: row.kind as DecisionKind,
    reason: row.reason,
    detail: row.detail,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    scheduledFor: row.scheduled_for,
    createdAt: row.created_at,
  };
}

export class AutoContinueStorage {
  private readonly db: ReturnType<BbPluginApi["storage"]["database"]>;

  constructor(bb: BbPluginApi) {
    this.db = bb.storage.database();
    bb.storage.migrate(this.db, [
      `CREATE TABLE IF NOT EXISTS thread_state (
        thread_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'default',
        consecutive_error_attempts INTEGER NOT NULL DEFAULT 0,
        consecutive_idle_nudges INTEGER NOT NULL DEFAULT 0,
        last_request_id TEXT,
        last_idle_text_hash TEXT,
        last_outcome TEXT,
        last_reason TEXT,
        last_detail TEXT,
        last_scheduled_at INTEGER,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        thread_title TEXT,
        provider_id TEXT,
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL,
        detail TEXT,
        attempt INTEGER,
        max_attempts INTEGER,
        scheduled_for INTEGER,
        created_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_decisions_created_at ON decisions (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_decisions_thread_id ON decisions (thread_id, created_at DESC)`,
    ]);
  }

  getThreadState(threadId: string): ThreadAutoContinueState | null {
    const row = this.db
      .prepare(`SELECT * FROM thread_state WHERE thread_id = ?`)
      .get(threadId) as ThreadStateRow | undefined;
    return row ? mapThreadState(row) : null;
  }

  getThreadModes(threadIds: readonly string[]): Record<string, ThreadMode> {
    const result: Record<string, ThreadMode> = {};
    for (const id of threadIds) {
      result[id] = "default";
    }
    if (threadIds.length === 0) return result;
    const placeholders = threadIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT thread_id, mode FROM thread_state WHERE thread_id IN (${placeholders})`,
      )
      .all(...threadIds) as Array<{ thread_id: string; mode: string }>;
    for (const row of rows) {
      if (
        row.mode === "all" ||
        row.mode === "errors-only" ||
        row.mode === "off" ||
        row.mode === "default"
      ) {
        result[row.thread_id] = row.mode;
      }
    }
    return result;
  }

  upsertThreadState(
    threadId: string,
    patch: UpsertThreadStatePatch,
    nowMs: number = Date.now(),
  ): ThreadAutoContinueState {
    const current = this.getThreadState(threadId);
    const next: ThreadAutoContinueState = {
      threadId,
      mode: patch.mode ?? current?.mode ?? "default",
      consecutiveErrorAttempts:
        patch.consecutiveErrorAttempts ?? current?.consecutiveErrorAttempts ?? 0,
      consecutiveIdleNudges:
        patch.consecutiveIdleNudges ?? current?.consecutiveIdleNudges ?? 0,
      lastRequestId:
        patch.lastRequestId !== undefined
          ? patch.lastRequestId
          : (current?.lastRequestId ?? null),
      lastIdleTextHash:
        patch.lastIdleTextHash !== undefined
          ? patch.lastIdleTextHash
          : (current?.lastIdleTextHash ?? null),
      lastOutcome:
        patch.lastOutcome !== undefined
          ? patch.lastOutcome
          : (current?.lastOutcome ?? null),
      lastReason:
        patch.lastReason !== undefined
          ? patch.lastReason
          : (current?.lastReason ?? null),
      lastDetail:
        patch.lastDetail !== undefined
          ? patch.lastDetail
          : (current?.lastDetail ?? null),
      lastScheduledAt:
        patch.lastScheduledAt !== undefined
          ? patch.lastScheduledAt
          : (current?.lastScheduledAt ?? null),
      updatedAt: nowMs,
    };

    this.db
      .prepare(
        `INSERT INTO thread_state (
          thread_id, mode, consecutive_error_attempts, consecutive_idle_nudges,
          last_request_id, last_idle_text_hash, last_outcome, last_reason,
          last_detail, last_scheduled_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          mode = excluded.mode,
          consecutive_error_attempts = excluded.consecutive_error_attempts,
          consecutive_idle_nudges = excluded.consecutive_idle_nudges,
          last_request_id = excluded.last_request_id,
          last_idle_text_hash = excluded.last_idle_text_hash,
          last_outcome = excluded.last_outcome,
          last_reason = excluded.last_reason,
          last_detail = excluded.last_detail,
          last_scheduled_at = excluded.last_scheduled_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        next.threadId,
        next.mode,
        next.consecutiveErrorAttempts,
        next.consecutiveIdleNudges,
        next.lastRequestId,
        next.lastIdleTextHash,
        next.lastOutcome,
        next.lastReason,
        next.lastDetail,
        next.lastScheduledAt,
        next.updatedAt,
      );

    return next;
  }

  resetThreadCounters(
    threadId: string,
    nowMs: number = Date.now(),
  ): ThreadAutoContinueState {
    return this.upsertThreadState(
      threadId,
      {
        consecutiveErrorAttempts: 0,
        consecutiveIdleNudges: 0,
        lastIdleTextHash: null,
        lastOutcome: null,
        lastReason: null,
        lastDetail: null,
        lastScheduledAt: null,
      },
      nowMs,
    );
  }

  deleteThreadState(threadId: string): void {
    this.db
      .prepare(`DELETE FROM thread_state WHERE thread_id = ?`)
      .run(threadId);
  }

  listExhaustedThreads(limit: number = 25): ThreadAutoContinueState[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM thread_state
         WHERE last_outcome = 'exhausted'
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(limit) as ThreadStateRow[];
    return rows.map(mapThreadState);
  }

  recordDecision(input: RecordDecisionInput): DecisionRecord {
    const createdAt = input.createdAt ?? Date.now();
    const result = this.db
      .prepare(
        `INSERT INTO decisions (
          thread_id, thread_title, provider_id, source, kind, reason,
          detail, attempt, max_attempts, scheduled_for, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.threadId,
        input.threadTitle,
        input.providerId,
        input.source,
        input.kind,
        input.reason,
        input.detail,
        input.attempt,
        input.maxAttempts,
        input.scheduledFor,
        createdAt,
      );

    this.pruneDecisions();

    return {
      id: Number(result.lastInsertRowid),
      threadId: input.threadId,
      threadTitle: input.threadTitle,
      providerId: input.providerId,
      source: input.source,
      kind: input.kind,
      reason: input.reason,
      detail: input.detail,
      attempt: input.attempt,
      maxAttempts: input.maxAttempts,
      scheduledFor: input.scheduledFor,
      createdAt,
    };
  }

  listDecisions(options?: {
    threadId?: string;
    limit?: number;
  }): DecisionRecord[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 40));
    if (options?.threadId) {
      const rows = this.db
        .prepare(
          `SELECT * FROM decisions WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(options.threadId, limit) as DecisionRow[];
      return rows.map(mapDecision);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM decisions ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as DecisionRow[];
    return rows.map(mapDecision);
  }

  getStats24h(nowMs: number = Date.now()): {
    totalRetries24h: number;
    totalNudges24h: number;
    totalSkipped24h: number;
    totalExhausted24h: number;
  } {
    const since = nowMs - 24 * 60 * 60_000;
    const rows = this.db
      .prepare(
        `SELECT kind, COUNT(*) AS cnt FROM decisions WHERE created_at >= ? GROUP BY kind`,
      )
      .all(since) as Array<{ kind: string; cnt: number }>;

    let totalRetries24h = 0;
    let totalNudges24h = 0;
    let totalSkipped24h = 0;
    let totalExhausted24h = 0;

    for (const row of rows) {
      if (row.kind === "scheduled-retry" || row.kind === "manual-push") {
        totalRetries24h += row.cnt;
      } else if (row.kind === "scheduled-nudge") {
        totalNudges24h += row.cnt;
      } else if (row.kind === "skipped") {
        totalSkipped24h += row.cnt;
      } else if (row.kind === "exhausted") {
        totalExhausted24h += row.cnt;
      }
    }

    return {
      totalRetries24h,
      totalNudges24h,
      totalSkipped24h,
      totalExhausted24h,
    };
  }

  private pruneDecisions(): void {
    this.db
      .prepare(
        `DELETE FROM decisions
         WHERE id NOT IN (
           SELECT id FROM decisions ORDER BY created_at DESC, id DESC LIMIT ?
         )`,
      )
      .run(MAX_DECISION_ROWS);
  }
}
