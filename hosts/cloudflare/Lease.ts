// Durable Object Lease & Epoch Fencing protocol.
// Provides: begin (leased | busy | deleted, reuse_epoch, crash_loop guard,
// pending_turns, stored_report), release, fenceCheck, enqueuePendingTurn,
// drainPendingTurn, and validateHandExecute.
// Zero cloudflare:workers imports; erasable TS syntax (Node 24 native compatible).

import type { EffectClass, SqlHost, TurnReport } from "../ts/Contracts.ts";
import { EpochFenceError, queryRaw, readReport, runInTransactionSync } from "./Sql.ts";

export interface PendingTurn {
  turn_id: string;
  prompt_id?: string;
  text: string;
  enqueued_at_ms: number;
  metadata?: Record<string, unknown>;
}

export interface LeaseRow {
  epoch: number;
  holder: string;
  lease_expires_ms: number;
  active_turn_id: string;
  crash_count: number;
  last_crash_ms: number;
  deleted: boolean;
  pending_turns: PendingTurn[];
  updated_at_ms: number;
}

export interface LeaseBeginOptions {
  holder: string;
  turnId?: string;
  promptId?: string;
  ttlMs?: number;
  nowMs?: number;
  /** Re-enter an active lease held by the same holder at this epoch without bumping epoch. */
  reuse_epoch?: number;
  reuseEpoch?: number;
  /** Maximum consecutive unclean crash takeovers within crashWindowMs before quarantine. */
  maxCrashCount?: number;
  crashWindowMs?: number;
}

export type LeaseBeginResult =
  | {
      status: "leased";
      epoch: number;
      holder: string;
      active_turn_id: string;
      expires_at_ms: number;
      reused: boolean;
      recovered_from_crash: boolean;
      crash_count: number;
      crash_loop: false;
      pending_turns: PendingTurn[];
      stored_report: TurnReport | null;
    }
  | {
      status: "busy";
      reason: "held" | "crash_loop";
      epoch: number;
      holder: string;
      active_turn_id: string;
      expires_at_ms: number;
      crash_count: number;
      crash_loop: boolean;
      pending_turns: PendingTurn[];
      stored_report: TurnReport | null;
    }
  | {
      status: "deleted";
      epoch: number;
      pending_turns: PendingTurn[];
      stored_report: TurnReport | null;
    };

export interface LeaseReleaseOptions {
  epoch: number;
  holder?: string;
  clearCrashCount?: boolean;
  nowMs?: number;
}

export interface LeaseReleaseResult {
  released: boolean;
  epoch: number;
}

export interface FenceCheckResult {
  ok: boolean;
  currentEpoch: number;
  deleted: boolean;
  holder: string;
  activeTurnId: string;
  expiresAtMs: number;
  reason?: "deleted" | "stale_epoch" | "holder_mismatch";
}

export interface HandExecuteRequest {
  epoch: number;
  holder?: string;
  turn_id?: string;
  call_id: string;
  tool_name?: string;
  effect_class?: EffectClass;
  nowMs?: number;
}

export type HandExecuteVerdict =
  | {
      ok: true;
      epoch: number;
      holder: string;
      active_turn_id: string;
      effect_class: EffectClass;
    }
  | {
      ok: false;
      code:
        | "deleted"
        | "stale_epoch"
        | "lease_expired"
        | "holder_mismatch"
        | "turn_mismatch"
        | "already_dispatched";
      reason: string;
      current_epoch: number;
    };

const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_MAX_CRASH_COUNT = 3;
const DEFAULT_CRASH_WINDOW_MS = 300_000;

function parsePendingTurns(json: unknown): PendingTurn[] {
  if (typeof json !== "string" || !json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as PendingTurn[]) : [];
  } catch {
    return [];
  }
}

export function readLeaseRow(sql: SqlHost): LeaseRow {
  const rows = queryRaw(
    sql,
    `SELECT epoch, holder, lease_expires_ms, active_turn_id, crash_count, last_crash_ms, deleted, pending_turns_json, updated_at_ms
     FROM mws_lease WHERE id = 1`,
  );
  if (rows.length === 0) {
    return {
      epoch: 0,
      holder: "",
      lease_expires_ms: 0,
      active_turn_id: "",
      crash_count: 0,
      last_crash_ms: 0,
      deleted: false,
      pending_turns: [],
      updated_at_ms: 0,
    };
  }
  const r = rows[0]!;
  return {
    epoch: Number(r[0] ?? 0),
    holder: String(r[1] ?? ""),
    lease_expires_ms: Number(r[2] ?? 0),
    active_turn_id: String(r[3] ?? ""),
    crash_count: Number(r[4] ?? 0),
    last_crash_ms: Number(r[5] ?? 0),
    deleted: Number(r[6] ?? 0) !== 0,
    pending_turns: parsePendingTurns(r[7]),
    updated_at_ms: Number(r[8] ?? 0),
  };
}

function upsertLeaseRow(sql: SqlHost, row: LeaseRow): void {
  sql.exec(
    `INSERT OR REPLACE INTO mws_lease
      (id, epoch, holder, lease_expires_ms, active_turn_id, crash_count, last_crash_ms, deleted, pending_turns_json, updated_at_ms)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.epoch,
    row.holder,
    row.lease_expires_ms,
    row.active_turn_id,
    row.crash_count,
    row.last_crash_ms,
    row.deleted ? 1 : 0,
    JSON.stringify(row.pending_turns),
    row.updated_at_ms,
  );
}

function syncRootEpoch(sql: SqlHost, epoch: number, deleted: boolean, nowMs: number): void {
  const rows = queryRaw(sql, "SELECT id FROM mws_root WHERE id = 1");
  if (rows.length === 0) {
    sql.exec(
      `INSERT INTO mws_root
        (id, epoch, head_seq, turn_id, compacted_through_seq, checkpoint_digest, template_hash, deleted, updated_at_ms)
       VALUES (1, ?, 0, 0, 0, '', '', ?, ?)`,
      epoch,
      deleted ? 1 : 0,
      nowMs,
    );
  } else {
    sql.exec(
      "UPDATE mws_root SET epoch = ?, deleted = ?, updated_at_ms = ? WHERE id = 1",
      epoch,
      deleted ? 1 : 0,
      nowMs,
    );
  }
}

/**
 * Begins or renews an epoch-fenced Durable Object lease inside transactionSync.
 * Enforces deletion tombstone, single-writer exclusion, reuse_epoch renewal,
 * crash-loop quarantine, and attaches pending_turns + stored_report readback.
 */
export function begin(sql: SqlHost, options: LeaseBeginOptions): LeaseBeginResult {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
  const maxCrashCount = options.maxCrashCount ?? DEFAULT_MAX_CRASH_COUNT;
  const crashWindowMs = options.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS;
  const reuseEpoch = options.reuse_epoch ?? options.reuseEpoch;
  const lookupId = options.turnId ?? options.promptId ?? "";

  return runInTransactionSync(sql, () => {
    const row = readLeaseRow(sql);
    const storedReport = lookupId ? readReport(sql, lookupId) : null;

    // 1. Deleted tombstone check (also check mws_root for consistency).
    const rootDel = queryRaw(sql, "SELECT deleted FROM mws_root WHERE id = 1");
    const isDeleted = row.deleted || (rootDel.length > 0 && Number(rootDel[0]![0] ?? 0) !== 0);
    if (isDeleted) {
      return {
        status: "deleted",
        epoch: row.epoch,
        pending_turns: row.pending_turns,
        stored_report: storedReport,
      };
    }

    // 2. Active lease check & reuse_epoch support.
    const isHeld = row.holder !== "" && row.lease_expires_ms > nowMs;
    if (isHeld) {
      if (reuseEpoch !== undefined && row.epoch === reuseEpoch && row.holder === options.holder) {
        const nextExpires = nowMs + ttlMs;
        const activeTurn = options.turnId ?? row.active_turn_id;
        upsertLeaseRow(sql, {
          ...row,
          lease_expires_ms: nextExpires,
          active_turn_id: activeTurn,
          updated_at_ms: nowMs,
        });
        return {
          status: "leased",
          epoch: row.epoch,
          holder: row.holder,
          active_turn_id: activeTurn,
          expires_at_ms: nextExpires,
          reused: true,
          recovered_from_crash: false,
          crash_count: row.crash_count,
          crash_loop: false,
          pending_turns: row.pending_turns,
          stored_report: storedReport,
        };
      }
      return {
        status: "busy",
        reason: "held",
        epoch: row.epoch,
        holder: row.holder,
        active_turn_id: row.active_turn_id,
        expires_at_ms: row.lease_expires_ms,
        crash_count: row.crash_count,
        crash_loop: false,
        pending_turns: row.pending_turns,
        stored_report: storedReport,
      };
    }

    // 3. Detect unclean crash takeover (previous holder's lease expired without release).
    const expiredTakeover = row.holder !== "" && row.lease_expires_ms <= nowMs;
    let crashCount = row.crash_count;
    let lastCrashMs = row.last_crash_ms;
    if (expiredTakeover) {
      const withinWindow = lastCrashMs > 0 && nowMs - lastCrashMs <= crashWindowMs;
      crashCount = withinWindow ? crashCount + 1 : 1;
      lastCrashMs = nowMs;
    } else if (lastCrashMs > 0 && nowMs - lastCrashMs > crashWindowMs) {
      crashCount = 0;
    }

    // 4. Crash-loop guard: quarantine if crash_count reaches threshold within window.
    if (crashCount >= maxCrashCount) {
      upsertLeaseRow(sql, {
        ...row,
        crash_count: crashCount,
        last_crash_ms: lastCrashMs,
        updated_at_ms: nowMs,
      });
      return {
        status: "busy",
        reason: "crash_loop",
        epoch: row.epoch,
        holder: row.holder,
        active_turn_id: row.active_turn_id,
        expires_at_ms: row.lease_expires_ms,
        crash_count: crashCount,
        crash_loop: true,
        pending_turns: row.pending_turns,
        stored_report: storedReport,
      };
    }

    // 5. Grant fresh monotonically fenced epoch lease.
    const nextEpoch = row.epoch + 1;
    const expiresAt = nowMs + ttlMs;
    const activeTurn = options.turnId ?? "";
    upsertLeaseRow(sql, {
      epoch: nextEpoch,
      holder: options.holder,
      lease_expires_ms: expiresAt,
      active_turn_id: activeTurn,
      crash_count: crashCount,
      last_crash_ms: lastCrashMs,
      deleted: false,
      pending_turns: row.pending_turns,
      updated_at_ms: nowMs,
    });
    syncRootEpoch(sql, nextEpoch, false, nowMs);

    return {
      status: "leased",
      epoch: nextEpoch,
      holder: options.holder,
      active_turn_id: activeTurn,
      expires_at_ms: expiresAt,
      reused: false,
      recovered_from_crash: expiredTakeover,
      crash_count: crashCount,
      crash_loop: false,
      pending_turns: row.pending_turns,
      stored_report: storedReport,
    };
  });
}

/**
 * Releases an active lease if and only if the caller's epoch (and optional holder) matches.
 */
export function release(sql: SqlHost, options: LeaseReleaseOptions): LeaseReleaseResult {
  const nowMs = options.nowMs ?? Date.now();
  return runInTransactionSync(sql, () => {
    const row = readLeaseRow(sql);
    if (row.epoch !== options.epoch) {
      return { released: false, epoch: row.epoch };
    }
    if (options.holder !== undefined && row.holder !== options.holder) {
      return { released: false, epoch: row.epoch };
    }
    upsertLeaseRow(sql, {
      ...row,
      holder: "",
      active_turn_id: "",
      lease_expires_ms: 0,
      crash_count: options.clearCrashCount ? 0 : row.crash_count,
      updated_at_ms: nowMs,
    });
    return { released: true, epoch: row.epoch };
  });
}

/**
 * Checks whether expectedEpoch (and optional holder) still holds the valid fence.
 */
export function fenceCheck(
  sql: SqlHost,
  expectedEpoch: number,
  holder?: string,
): FenceCheckResult {
  const row = readLeaseRow(sql);
  if (row.deleted) {
    return {
      ok: false,
      currentEpoch: row.epoch,
      deleted: true,
      holder: row.holder,
      activeTurnId: row.active_turn_id,
      expiresAtMs: row.lease_expires_ms,
      reason: "deleted",
    };
  }
  if (row.epoch !== expectedEpoch) {
    return {
      ok: false,
      currentEpoch: row.epoch,
      deleted: false,
      holder: row.holder,
      activeTurnId: row.active_turn_id,
      expiresAtMs: row.lease_expires_ms,
      reason: "stale_epoch",
    };
  }
  if (holder !== undefined && row.holder !== holder) {
    return {
      ok: false,
      currentEpoch: row.epoch,
      deleted: false,
      holder: row.holder,
      activeTurnId: row.active_turn_id,
      expiresAtMs: row.lease_expires_ms,
      reason: "holder_mismatch",
    };
  }
  return {
    ok: true,
    currentEpoch: row.epoch,
    deleted: false,
    holder: row.holder,
    activeTurnId: row.active_turn_id,
    expiresAtMs: row.lease_expires_ms,
  };
}

export function assertFence(sql: SqlHost, expectedEpoch: number, holder?: string): void {
  const check = fenceCheck(sql, expectedEpoch, holder);
  if (!check.ok) {
    throw new EpochFenceError(check.reason ?? "fence_failed", expectedEpoch, check.currentEpoch);
  }
}

/**
 * Appends a turn to mws_lease.pending_turns_json (idempotent by turn_id / prompt_id).
 */
export function enqueuePendingTurn(
  sql: SqlHost,
  turn: PendingTurn,
): { queued: boolean; position: number; pending_turns: PendingTurn[] } {
  return runInTransactionSync(sql, () => {
    const row = readLeaseRow(sql);
    const existingIdx = row.pending_turns.findIndex(
      (t) => t.turn_id === turn.turn_id || (!!turn.prompt_id && t.prompt_id === turn.prompt_id),
    );
    if (existingIdx !== -1) {
      return { queued: false, position: existingIdx, pending_turns: row.pending_turns };
    }
    const nextTurns = [...row.pending_turns, turn];
    upsertLeaseRow(sql, {
      ...row,
      pending_turns: nextTurns,
      updated_at_ms: Date.now(),
    });
    return { queued: true, position: nextTurns.length - 1, pending_turns: nextTurns };
  });
}

/**
 * Pops the oldest queued turn from mws_lease.pending_turns_json in FIFO order.
 */
export function drainPendingTurn(
  sql: SqlHost,
): { turn: PendingTurn | null; remaining: PendingTurn[] } {
  return runInTransactionSync(sql, () => {
    const row = readLeaseRow(sql);
    if (row.pending_turns.length === 0) {
      return { turn: null, remaining: [] };
    }
    const [head, ...remaining] = row.pending_turns;
    upsertLeaseRow(sql, {
      ...row,
      pending_turns: remaining,
      updated_at_ms: Date.now(),
    });
    return { turn: head!, remaining };
  });
}

/**
 * Marks the thread deleted, bumps the epoch to fence out any in-flight writer,
 * and clears the active lease holder.
 */
export function markDeleted(sql: SqlHost, nowMs = Date.now()): { epoch: number } {
  return runInTransactionSync(sql, () => {
    const row = readLeaseRow(sql);
    const nextEpoch = row.epoch + 1;
    upsertLeaseRow(sql, {
      ...row,
      epoch: nextEpoch,
      holder: "",
      active_turn_id: "",
      lease_expires_ms: 0,
      deleted: true,
      pending_turns: [],
      updated_at_ms: nowMs,
    });
    syncRootEpoch(sql, nextEpoch, true, nowMs);
    return { epoch: nextEpoch };
  });
}

export function resetCrashLoop(sql: SqlHost, nowMs = Date.now()): void {
  runInTransactionSync(sql, () => {
    const row = readLeaseRow(sql);
    upsertLeaseRow(sql, {
      ...row,
      crash_count: 0,
      last_crash_ms: 0,
      updated_at_ms: nowMs,
    });
  });
}

/**
 * Validates whether a Hand or Code Mode worker is authorized to execute a tool call
 * under the current lease fence and Nanocode's non-replay invariant for External effects.
 */
export function validateHandExecute(
  sql: SqlHost,
  req: HandExecuteRequest,
): HandExecuteVerdict {
  const nowMs = req.nowMs ?? Date.now();
  const effectClass: EffectClass = req.effect_class ?? "None";
  const row = readLeaseRow(sql);

  if (row.deleted) {
    return {
      ok: false,
      code: "deleted",
      reason: "thread has been deleted",
      current_epoch: row.epoch,
    };
  }
  if (row.epoch !== req.epoch) {
    return {
      ok: false,
      code: "stale_epoch",
      reason: `stale epoch ${req.epoch} (current ${row.epoch})`,
      current_epoch: row.epoch,
    };
  }
  if (!row.holder || row.lease_expires_ms <= nowMs) {
    return {
      ok: false,
      code: "lease_expired",
      reason: "lease is not actively held or has expired",
      current_epoch: row.epoch,
    };
  }
  if (req.holder !== undefined && row.holder !== req.holder) {
    return {
      ok: false,
      code: "holder_mismatch",
      reason: `holder mismatch: expected "${row.holder}", got "${req.holder}"`,
      current_epoch: row.epoch,
    };
  }
  if (req.turn_id !== undefined && row.active_turn_id !== "" && row.active_turn_id !== req.turn_id) {
    return {
      ok: false,
      code: "turn_mismatch",
      reason: `active turn mismatch: expected "${row.active_turn_id}", got "${req.turn_id}"`,
      current_epoch: row.epoch,
    };
  }

  // Cardinal Nanocode invariant: External effects must NEVER be silently replayed
  // if a prior gate already recorded an outcome or uncertain/at-risk dispatch for call_id.
  if (effectClass === "External" && req.call_id) {
    const prior = queryRaw(
      sql,
      `SELECT seq, kind FROM mws_gate
       WHERE gate_key = ?
         AND kind IN ('ToolResult', 'ToolUncertain', 'AtRisk', 'Effect')
       LIMIT 1`,
      req.call_id,
    );
    if (prior.length > 0) {
      return {
        ok: false,
        code: "already_dispatched",
        reason: `external call_id "${req.call_id}" already recorded in mws_gate (seq=${prior[0]![0]}, kind=${prior[0]![1]})`,
        current_epoch: row.epoch,
      };
    }
  }

  return {
    ok: true,
    epoch: row.epoch,
    holder: row.holder,
    active_turn_id: row.active_turn_id,
    effect_class: effectClass,
  };
}
