// Minimum-Write-Set (MWS) SQLite schema, 2 MiB spill splitting/reassembly,
// epoch-fenced transactions, and zero-WASM TurnReport readbacks.
// Zero cloudflare:workers imports; erasable TS syntax (Node 24 native compatible).

import type {
  EffectClass,
  Head,
  SqlCursor,
  SqlHost,
  SqlValue,
  TurnReport,
} from "../ts/Contracts.ts";

/** Cloudflare Durable Object SQLite single-value limit (2 MiB). */
export const VALUE_LIMIT_BYTES = 2_097_152;

/** Reserved negative mws_spill gate_seq slots for binary WASM state blobs. */
export const ROOT_STATE_SLOT = -1;
export const BOARD_STATE_SLOT = -2;
export const VFS_STATE_SLOT = -3;

const enc = new TextEncoder();
const dec = new TextDecoder();

export const MWS_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS mws_root (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    epoch INTEGER NOT NULL DEFAULT 0,
    head_seq INTEGER NOT NULL DEFAULT 0,
    turn_id INTEGER NOT NULL DEFAULT 0,
    compacted_through_seq INTEGER NOT NULL DEFAULT 0,
    checkpoint_digest TEXT NOT NULL DEFAULT '',
    template_hash TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS mws_gate (
    seq INTEGER PRIMARY KEY,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    effect_class TEXT NOT NULL DEFAULT 'None',
    gate_key TEXT NOT NULL DEFAULT '',
    epoch INTEGER NOT NULL DEFAULT 0,
    payload BLOB NOT NULL,
    byte_length INTEGER NOT NULL DEFAULT 0,
    spill_chunks INTEGER NOT NULL DEFAULT 0,
    digest TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS mws_spill (
    gate_seq INTEGER NOT NULL,
    chunk_index INTEGER NOT NULL,
    chunk BLOB NOT NULL,
    PRIMARY KEY (gate_seq, chunk_index)
  )`,
  `CREATE TABLE IF NOT EXISTS mws_template (
    hash TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS mws_report (
    turn_id TEXT PRIMARY KEY,
    prompt_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    report_json TEXT NOT NULL,
    epoch INTEGER NOT NULL DEFAULT 0,
    head_seq INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS mws_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    epoch INTEGER NOT NULL DEFAULT 0,
    holder TEXT NOT NULL DEFAULT '',
    lease_expires_ms INTEGER NOT NULL DEFAULT 0,
    active_turn_id TEXT NOT NULL DEFAULT '',
    crash_count INTEGER NOT NULL DEFAULT 0,
    last_crash_ms INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    pending_turns_json TEXT NOT NULL DEFAULT '[]',
    updated_at_ms INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mws_gate_turn ON mws_gate (turn_id, seq)`,
  `CREATE INDEX IF NOT EXISTS idx_mws_gate_key ON mws_gate (gate_key)`,
  `CREATE INDEX IF NOT EXISTS idx_mws_report_prompt ON mws_report (prompt_id)`,
];

export const MWS_SCHEMA_DDL = MWS_DDL_STATEMENTS.join(";\n") + ";";

export class EpochFenceError extends Error {
  readonly expectedEpoch: number;
  readonly currentEpoch: number;
  readonly reason: string;

  constructor(reason: string, expectedEpoch: number, currentEpoch: number) {
    super(`epoch fence failed (${reason}): expected=${expectedEpoch}, current=${currentEpoch}`);
    this.name = "EpochFenceError";
    this.reason = reason;
    this.expectedEpoch = expectedEpoch;
    this.currentEpoch = currentEpoch;
  }
}

export function initMwsSchema(sql: SqlHost): void {
  for (const stmt of MWS_DDL_STATEMENTS) {
    sql.exec(stmt);
  }
}

export function runInTransactionSync<T>(sql: SqlHost, fn: () => T): T {
  if (typeof sql.transactionSync === "function") {
    return sql.transactionSync(fn);
  }
  return fn();
}

/**
 * Reads rows from a SqlCursor using raw() tuple iteration when available,
 * falling back to toArray() or iterator protocol when raw() is absent.
 */
export function cursorToRaw(cursor: SqlCursor<Record<string, SqlValue>>): SqlValue[][] {
  if (typeof cursor.raw === "function") {
    const out: SqlValue[][] = [];
    for (const row of cursor.raw()) {
      out.push(Array.isArray(row) ? row : Array.from(row));
    }
    return out;
  }
  if (typeof cursor.toArray === "function") {
    const objs = cursor.toArray();
    const cols = cursor.columnNames;
    return objs.map((obj) => {
      if (cols && cols.length > 0) {
        return cols.map((c) => (obj[c] === undefined ? null : obj[c]));
      }
      return Object.values(obj);
    });
  }
  if (typeof cursor[Symbol.iterator] === "function") {
    const out: SqlValue[][] = [];
    const cols = cursor.columnNames;
    for (const obj of cursor as unknown as Iterable<Record<string, SqlValue>>) {
      if (cols && cols.length > 0) {
        out.push(cols.map((c) => (obj[c] === undefined ? null : obj[c])));
      } else {
        out.push(Object.values(obj));
      }
    }
    return out;
  }
  return [];
}

export function queryRaw(sql: SqlHost, query: string, ...bindings: SqlValue[]): SqlValue[][] {
  const cursor = sql.exec(query, ...bindings);
  return cursorToRaw(cursor);
}

export function queryObjects<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
  sql: SqlHost,
  query: string,
  ...bindings: SqlValue[]
): T[] {
  const cursor = sql.exec<T>(query, ...bindings);
  if (typeof cursor.raw === "function" && Array.isArray(cursor.columnNames) && cursor.columnNames.length > 0) {
    const cols = cursor.columnNames;
    const out: T[] = [];
    for (const tuple of cursor.raw()) {
      const obj: Record<string, SqlValue> = {};
      for (let i = 0; i < cols.length; i++) {
        obj[cols[i]!] = tuple[i] === undefined ? null : tuple[i]!;
      }
      out.push(obj as T);
    }
    return out;
  }
  if (typeof cursor.toArray === "function") {
    return cursor.toArray();
  }
  if (typeof cursor[Symbol.iterator] === "function") {
    return Array.from(cursor as unknown as Iterable<T>);
  }
  return [];
}

export function toBytes(value: SqlValue): Uint8Array {
  if (value === null || value === undefined) return new Uint8Array(0);
  if (value instanceof Uint8Array) return value.slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value).slice();
  if (ArrayBuffer.isView(value)) {
    const v = value as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
  }
  if (typeof value === "string") return enc.encode(value);
  return enc.encode(String(value));
}

function toNum(value: SqlValue, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function toStr(value: SqlValue, fallback = ""): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return fallback;
  return String(value);
}

/**
 * Checks that the live epoch in mws_lease (falling back to mws_root) equals
 * expectedEpoch and the thread has not been deleted.
 */
export function assertEpochFenceTx(sql: SqlHost, expectedEpoch: number): void {
  const leaseRows = queryRaw(sql, "SELECT epoch, deleted FROM mws_lease WHERE id = 1");
  if (leaseRows.length > 0) {
    const curEpoch = toNum(leaseRows[0]![0] ?? 0);
    const deleted = toNum(leaseRows[0]![1] ?? 0);
    if (deleted !== 0) {
      throw new EpochFenceError("deleted", expectedEpoch, curEpoch);
    }
    if (curEpoch !== expectedEpoch) {
      throw new EpochFenceError("stale_epoch", expectedEpoch, curEpoch);
    }
    return;
  }
  const rootRows = queryRaw(sql, "SELECT epoch, deleted FROM mws_root WHERE id = 1");
  if (rootRows.length > 0) {
    const curEpoch = toNum(rootRows[0]![0] ?? 0);
    const deleted = toNum(rootRows[0]![1] ?? 0);
    if (deleted !== 0) {
      throw new EpochFenceError("deleted", expectedEpoch, curEpoch);
    }
    if (curEpoch !== expectedEpoch) {
      throw new EpochFenceError("stale_epoch", expectedEpoch, curEpoch);
    }
    return;
  }
  if (expectedEpoch !== 0) {
    throw new EpochFenceError("uninitialized_epoch", expectedEpoch, 0);
  }
}

export interface WriteGateWithSpillOptions {
  seq: number;
  turnId: string | number;
  kind: string;
  effectClass?: EffectClass;
  key?: string;
  digest?: string;
  createdAtMs?: number;
  payload: Uint8Array | string;
  expectedEpoch?: number;
  valueLimit?: number;
  updateRoot?: boolean;
}

export interface WriteGateWithSpillResult {
  seq: number;
  byteLength: number;
  spillChunks: number;
  spilled: boolean;
}

/**
 * Writes a gate row atomically inside transactionSync with an epoch fence check.
 * Payloads strictly larger than valueLimit (default VALUE_LIMIT_BYTES = 2 MiB)
 * are automatically split into contiguous mws_spill chunks.
 */
export function writeGateWithSpill(
  sql: SqlHost,
  options: WriteGateWithSpillOptions,
): WriteGateWithSpillResult {
  const valueLimit = options.valueLimit ?? VALUE_LIMIT_BYTES;
  if (!Number.isInteger(valueLimit) || valueLimit <= 0) {
    throw new Error(`valueLimit must be a positive integer, got ${valueLimit}`);
  }
  const bytes =
    typeof options.payload === "string"
      ? enc.encode(options.payload)
      : options.payload instanceof Uint8Array
        ? options.payload
        : new Uint8Array(options.payload);
  const nowMs = options.createdAtMs ?? Date.now();
  const effectClass: EffectClass = options.effectClass ?? "None";
  const gateKey = options.key ?? "";
  const digest = options.digest ?? "";
  const turnIdStr = String(options.turnId);

  return runInTransactionSync(sql, () => {
    if (options.expectedEpoch !== undefined) {
      assertEpochFenceTx(sql, options.expectedEpoch);
    }
    const epoch = options.expectedEpoch ?? 0;

    sql.exec("DELETE FROM mws_spill WHERE gate_seq = ?", options.seq);

    let spillChunks = 0;
    if (bytes.byteLength <= valueLimit) {
      // Slice to guarantee an isolated underlying ArrayBuffer for strict SQLite bindings.
      const inlineBytes = bytes.slice();
      sql.exec(
        `INSERT OR REPLACE INTO mws_gate
          (seq, turn_id, kind, effect_class, gate_key, epoch, payload, byte_length, spill_chunks, digest, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        options.seq,
        turnIdStr,
        options.kind,
        effectClass,
        gateKey,
        epoch,
        inlineBytes,
        bytes.byteLength,
        digest,
        nowMs,
      );
    } else {
      spillChunks = Math.ceil(bytes.byteLength / valueLimit);
      sql.exec(
        `INSERT OR REPLACE INTO mws_gate
          (seq, turn_id, kind, effect_class, gate_key, epoch, payload, byte_length, spill_chunks, digest, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        options.seq,
        turnIdStr,
        options.kind,
        effectClass,
        gateKey,
        epoch,
        new Uint8Array(0),
        bytes.byteLength,
        spillChunks,
        digest,
        nowMs,
      );
      for (let idx = 0; idx < spillChunks; idx++) {
        const start = idx * valueLimit;
        const end = Math.min(start + valueLimit, bytes.byteLength);
        const chunk = bytes.slice(start, end);
        sql.exec(
          "INSERT INTO mws_spill (gate_seq, chunk_index, chunk) VALUES (?, ?, ?)",
          options.seq,
          idx,
          chunk,
        );
      }
    }

    if (options.updateRoot !== false) {
      const rootRows = queryRaw(sql, "SELECT head_seq, turn_id FROM mws_root WHERE id = 1");
      const numericTurn = Number.isFinite(Number(options.turnId)) ? Number(options.turnId) : 0;
      if (rootRows.length === 0) {
        sql.exec(
          `INSERT INTO mws_root
            (id, epoch, head_seq, turn_id, compacted_through_seq, checkpoint_digest, template_hash, deleted, updated_at_ms)
           VALUES (1, ?, ?, ?, 0, '', '', 0, ?)`,
          epoch,
          options.seq,
          numericTurn,
          nowMs,
        );
      } else {
        const prevSeq = toNum(rootRows[0]![0] ?? 0);
        const prevTurn = toNum(rootRows[0]![1] ?? 0);
        sql.exec(
          "UPDATE mws_root SET head_seq = ?, turn_id = ?, updated_at_ms = ? WHERE id = 1",
          Math.max(prevSeq, options.seq),
          Math.max(prevTurn, numericTurn),
          nowMs,
        );
      }
    }

    return {
      seq: options.seq,
      byteLength: bytes.byteLength,
      spillChunks,
      spilled: spillChunks > 0,
    };
  });
}

export interface StoredGate {
  seq: number;
  turn_id: string;
  kind: string;
  effect_class: EffectClass;
  key: string;
  epoch: number;
  byteLength: number;
  spillChunks: number;
  digest: string;
  created_at_ms: number;
  payload: Uint8Array;
  text: () => string;
}

/**
 * Reads a gate row and performs byte-exact reassembly across mws_spill chunks
 * when spill_chunks > 0.
 */
export function readGateWithSpill(sql: SqlHost, seq: number): StoredGate | null {
  const rows = queryRaw(
    sql,
    `SELECT seq, turn_id, kind, effect_class, gate_key, epoch, payload, byte_length, spill_chunks, digest, created_at_ms
     FROM mws_gate WHERE seq = ?`,
    seq,
  );
  if (rows.length === 0) return null;
  const r = rows[0]!;
  const byteLength = toNum(r[7] ?? 0);
  const spillChunks = toNum(r[8] ?? 0);

  let payload: Uint8Array;
  if (spillChunks === 0) {
    payload = toBytes(r[6] ?? null);
  } else {
    const chunkRows = queryRaw(
      sql,
      "SELECT chunk_index, chunk FROM mws_spill WHERE gate_seq = ? ORDER BY chunk_index ASC",
      seq,
    );
    if (chunkRows.length !== spillChunks) {
      throw new Error(
        `mws_spill corrupt for gate_seq=${seq}: expected ${spillChunks} chunks, found ${chunkRows.length}`,
      );
    }
    const assembled = new Uint8Array(byteLength);
    let offset = 0;
    for (let i = 0; i < chunkRows.length; i++) {
      const idx = toNum(chunkRows[i]![0] ?? -1, -1);
      if (idx !== i) {
        throw new Error(
          `mws_spill chunk_index gap for gate_seq=${seq}: expected ${i}, got ${idx}`,
        );
      }
      const chunkBytes = toBytes(chunkRows[i]![1] ?? null);
      if (offset + chunkBytes.byteLength > byteLength) {
        throw new Error(
          `mws_spill overflow for gate_seq=${seq}: assembled exceeds ${byteLength} bytes`,
        );
      }
      assembled.set(chunkBytes, offset);
      offset += chunkBytes.byteLength;
    }
    if (offset !== byteLength) {
      throw new Error(
        `mws_spill truncated for gate_seq=${seq}: expected ${byteLength} bytes, got ${offset}`,
      );
    }
    payload = assembled;
  }

  return {
    seq: toNum(r[0] ?? seq),
    turn_id: toStr(r[1] ?? ""),
    kind: toStr(r[2] ?? ""),
    effect_class: toStr(r[3] ?? "None") as EffectClass,
    key: toStr(r[4] ?? ""),
    epoch: toNum(r[5] ?? 0),
    byteLength,
    spillChunks,
    digest: toStr(r[9] ?? ""),
    created_at_ms: toNum(r[10] ?? 0),
    payload,
    text: () => dec.decode(payload),
  };
}

/**
 * Stores an arbitrary binary blob (e.g., WASM checkpoint, board state, VFS state)
 * in mws_spill using a negative slot key, auto-chunking above valueLimit.
 */
export function writeBlobWithSpill(
  sql: SqlHost,
  slotSeq: number,
  bytes: Uint8Array,
  options?: { expectedEpoch?: number; valueLimit?: number },
): { byteLength: number; spillChunks: number } {
  if (slotSeq >= 0) {
    throw new Error(`writeBlobWithSpill requires negative slotSeq, got ${slotSeq}`);
  }
  const valueLimit = options?.valueLimit ?? VALUE_LIMIT_BYTES;
  return runInTransactionSync(sql, () => {
    if (options?.expectedEpoch !== undefined) {
      assertEpochFenceTx(sql, options.expectedEpoch);
    }
    sql.exec("DELETE FROM mws_spill WHERE gate_seq = ?", slotSeq);
    if (bytes.byteLength === 0) {
      return { byteLength: 0, spillChunks: 0 };
    }
    const spillChunks = Math.ceil(bytes.byteLength / valueLimit);
    for (let idx = 0; idx < spillChunks; idx++) {
      const start = idx * valueLimit;
      const end = Math.min(start + valueLimit, bytes.byteLength);
      sql.exec(
        "INSERT INTO mws_spill (gate_seq, chunk_index, chunk) VALUES (?, ?, ?)",
        slotSeq,
        idx,
        bytes.slice(start, end),
      );
    }
    return { byteLength: bytes.byteLength, spillChunks };
  });
}

export function readBlobWithSpill(sql: SqlHost, slotSeq: number): Uint8Array {
  const rows = queryRaw(
    sql,
    "SELECT chunk_index, chunk FROM mws_spill WHERE gate_seq = ? ORDER BY chunk_index ASC",
    slotSeq,
  );
  if (rows.length === 0) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let i = 0; i < rows.length; i++) {
    const idx = toNum(rows[i]![0] ?? -1, -1);
    if (idx !== i) {
      throw new Error(`mws_spill blob gap for slot=${slotSeq}: expected ${i}, got ${idx}`);
    }
    const b = toBytes(rows[i]![1] ?? null);
    chunks.push(b);
    total += b.byteLength;
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export function readRoot(sql: SqlHost): Head | null {
  const rows = queryRaw(
    sql,
    `SELECT epoch, head_seq, turn_id, compacted_through_seq, checkpoint_digest, template_hash, deleted, updated_at_ms
     FROM mws_root WHERE id = 1`,
  );
  if (rows.length === 0) return null;
  const r = rows[0]!;
  return {
    epoch: toNum(r[0] ?? 0),
    head_seq: toNum(r[1] ?? 0),
    turn_id: toNum(r[2] ?? 0),
    compacted_through_seq: toNum(r[3] ?? 0),
    checkpoint_digest: toStr(r[4] ?? ""),
    template_hash: toStr(r[5] ?? ""),
    deleted: toNum(r[6] ?? 0) !== 0,
    updated_at_ms: toNum(r[7] ?? 0),
  };
}

export function writeRoot(
  sql: SqlHost,
  patch: Partial<Head> & { expectedEpoch?: number },
): Head {
  return runInTransactionSync(sql, () => {
    if (patch.expectedEpoch !== undefined) {
      assertEpochFenceTx(sql, patch.expectedEpoch);
    }
    const existing = readRoot(sql);
    const next: Head = {
      epoch: patch.epoch ?? existing?.epoch ?? 0,
      head_seq: patch.head_seq ?? existing?.head_seq ?? 0,
      turn_id: patch.turn_id ?? existing?.turn_id ?? 0,
      compacted_through_seq: patch.compacted_through_seq ?? existing?.compacted_through_seq ?? 0,
      checkpoint_digest: patch.checkpoint_digest ?? existing?.checkpoint_digest ?? "",
      template_hash: patch.template_hash ?? existing?.template_hash ?? "",
      deleted: patch.deleted ?? existing?.deleted ?? false,
      updated_at_ms: patch.updated_at_ms ?? Date.now(),
    };
    sql.exec(
      `INSERT OR REPLACE INTO mws_root
        (id, epoch, head_seq, turn_id, compacted_through_seq, checkpoint_digest, template_hash, deleted, updated_at_ms)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      next.epoch,
      next.head_seq,
      next.turn_id,
      next.compacted_through_seq ?? 0,
      next.checkpoint_digest ?? "",
      next.template_hash ?? "",
      next.deleted ? 1 : 0,
      next.updated_at_ms,
    );
    return next;
  });
}

export function storeTemplate(
  sql: SqlHost,
  hash: string,
  content: string,
  nowMs = Date.now(),
): void {
  sql.exec(
    "INSERT OR IGNORE INTO mws_template (hash, content, created_at_ms) VALUES (?, ?, ?)",
    hash,
    content,
    nowMs,
  );
}

export function readTemplate(sql: SqlHost, hash: string): string | null {
  const rows = queryRaw(sql, "SELECT content FROM mws_template WHERE hash = ?", hash);
  if (rows.length === 0) return null;
  return toStr(rows[0]![0] ?? "");
}

/**
 * Persists a TurnReport for zero-WASM GET /turn/:id readbacks.
 */
export function storeReport(sql: SqlHost, report: TurnReport): void {
  const nowMs = Date.now();
  const createdMs = report.started_at_ms || nowMs;
  const updatedMs = report.finished_at_ms || nowMs;
  sql.exec(
    `INSERT OR REPLACE INTO mws_report
      (turn_id, prompt_id, status, report_json, epoch, head_seq, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    report.turn_id,
    report.prompt_id ?? "",
    report.status,
    JSON.stringify(report),
    report.epoch ?? 0,
    report.head_seq ?? 0,
    createdMs,
    updatedMs,
  );
}

/**
 * Reads a stored TurnReport directly from SQLite with zero WASM invocation.
 * Matches by turn_id first, then prompt_id.
 */
export function readReport(sql: SqlHost, id: string): TurnReport | null {
  if (!id) return null;
  const rows = queryRaw(
    sql,
    "SELECT report_json FROM mws_report WHERE turn_id = ? OR prompt_id = ? ORDER BY updated_at_ms DESC LIMIT 1",
    id,
    id,
  );
  if (rows.length === 0) return null;
  const raw = toStr(rows[0]![0] ?? "");
  if (!raw) return null;
  return JSON.parse(raw) as TurnReport;
}

export function listReports(sql: SqlHost, limit = 50): TurnReport[] {
  const rows = queryRaw(
    sql,
    "SELECT report_json FROM mws_report ORDER BY updated_at_ms DESC LIMIT ?",
    limit,
  );
  return rows.map((r) => JSON.parse(toStr(r[0] ?? "{}")) as TurnReport);
}

export function listGateMeta(
  sql: SqlHost,
  limit = 200,
): Array<{ seq: number; turn_id: string; kind: string; effect_class: string; key: string; byte_length: number; spill_chunks: number }> {
  const rows = queryRaw(
    sql,
    `SELECT seq, turn_id, kind, effect_class, gate_key, byte_length, spill_chunks
     FROM mws_gate ORDER BY seq ASC LIMIT ?`,
    limit,
  );
  return rows.map((r) => ({
    seq: toNum(r[0] ?? 0),
    turn_id: toStr(r[1] ?? ""),
    kind: toStr(r[2] ?? ""),
    effect_class: toStr(r[3] ?? "None"),
    key: toStr(r[4] ?? ""),
    byte_length: toNum(r[5] ?? 0),
    spill_chunks: toNum(r[6] ?? 0),
  }));
}
