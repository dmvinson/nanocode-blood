// Zero-dependency TypeScript/Node/Bun/Browser SDK over freestanding Blood nanocode.wasm
// and nanocode_resume.wasm. Uses ONLY standard Web Platform APIs and erasable TS syntax.

export * from "./Contracts.ts";

import type {
  BoardCommand,
  BoardReply,
  Command,
  Completion,
  DriveEnvelope,
  EngineConfig,
  GateRecord,
  HostOp,
  HostToolResult,
  ResumeSummary,
  TurnReport,
  Usage,
  VfsCommand,
  VfsReply,
  WireProvider,
} from "./Contracts.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface WasmExports {
  memory: WebAssembly.Memory;
  blood_alloc(size: number, align: number): number;
  blood_free(ptr: number, size: number): void;
  nc_open(cfgPtr: number, cfgLen: number): bigint;
  nc_close(handle: bigint): number;
  nc_command(
    handle: bigint,
    ptr: number,
    len: number,
    outPtr: number,
    outLen: number,
    needPtr: number,
  ): number;
  nc_complete(
    handle: bigint,
    ptr: number,
    len: number,
    outPtr: number,
    outLen: number,
    needPtr: number,
  ): number;
  nc_poll(handle: bigint, outPtr: number, outLen: number, needPtr: number): number;
  nc_snapshot(handle: bigint, outPtr: number, outLen: number, needPtr: number): number;
  nc_restore(ptr: number, len: number): bigint;
  nc_drive(
    sPtr: number,
    sLen: number,
    iPtr: number,
    iLen: number,
    oPtr: number,
    oLen: number,
    nPtr: number,
  ): number;
  nc_board?: (
    sPtr: number,
    sLen: number,
    iPtr: number,
    iLen: number,
    oPtr: number,
    oLen: number,
    nPtr: number,
  ) => number;
  nc_vfs?: (
    sPtr: number,
    sLen: number,
    iPtr: number,
    iLen: number,
    oPtr: number,
    oLen: number,
    nPtr: number,
  ) => number;
  nc_liquid?: (
    sPtr: number,
    sLen: number,
    iPtr: number,
    iLen: number,
    oPtr: number,
    oLen: number,
    nPtr: number,
  ) => number;
  nc_resume_inspect?: (
    statePtr: number,
    stateLen: number,
    outPtr: number,
    outLen: number,
    needPtr: number,
  ) => number;
}

export interface ResumeWasmExports {
  memory: WebAssembly.Memory;
  blood_alloc(size: number, align: number): number;
  blood_free(ptr: number, size: number): void;
  nc_resume_inspect(
    statePtr: number,
    stateLen: number,
    outPtr: number,
    outLen: number,
    needPtr: number,
  ): number;
}

export class NanocodeWasmError extends Error {
  readonly rc: number;
  readonly call: string;

  constructor(call: string, rc: number, detail?: string) {
    super(detail ? `nanocode wasm ${call} failed (rc=${rc}): ${detail}` : `nanocode wasm ${call} failed (rc=${rc})`);
    this.name = "NanocodeWasmError";
    this.rc = rc;
    this.call = call;
  }
}

function toWasmModule(input: Uint8Array | ArrayBuffer | WebAssembly.Module): WebAssembly.Module {
  if (input instanceof WebAssembly.Module) return input;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return new WebAssembly.Module(bytes as BufferSource);
}

/**
 * Decodes the stateless Blood wire response format:
 *   [u32 stateLen][stateBytes][u32 jsonLen][jsonBytes]
 */
export function decodeLengthPrefixedPair(buf: Uint8Array): { state: Uint8Array; jsonBytes: Uint8Array } {
  if (buf.byteLength < 8) {
    throw new Error(`nanocode wire buffer too short: ${buf.byteLength} bytes`);
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const sLen = dv.getUint32(0, true);
  if (4 + sLen + 4 > buf.byteLength) {
    throw new Error(`nanocode wire stateLen out of bounds: ${sLen} (buf=${buf.byteLength})`);
  }
  const state = buf.slice(4, 4 + sLen);
  const jLen = dv.getUint32(4 + sLen, true);
  if (8 + sLen + jLen > buf.byteLength) {
    throw new Error(`nanocode wire jsonLen out of bounds: ${jLen} (buf=${buf.byteLength})`);
  }
  const jsonBytes = buf.subarray(8 + sLen, 8 + sLen + jLen);
  return { state, jsonBytes };
}

export function decodeDriveWire(buf: Uint8Array): { state: Uint8Array; ops: HostOp[] } {
  const { state, jsonBytes } = decodeLengthPrefixedPair(buf);
  const ops = JSON.parse(dec.decode(jsonBytes)) as HostOp[];
  return { state, ops };
}

class WasmBufferPool {
  readonly mem: WebAssembly.Memory;
  private readonly alloc: (size: number, align: number) => number;
  private readonly free: (ptr: number, size: number) => void;
  private inCap: number;
  private inPtr: number;
  private inBusy = false;
  private outCap: number;
  private outPtr: number;
  private needPtr: number;
  private cachedBuf: ArrayBuffer | null = null;
  private cachedU8: Uint8Array | null = null;
  private cachedDv: DataView | null = null;
  private disposed = false;

  constructor(
    mem: WebAssembly.Memory,
    alloc: (size: number, align: number) => number,
    free: (ptr: number, size: number) => void,
    initialOutCap = 131072,
    initialInCap = 65536,
  ) {
    this.mem = mem;
    this.alloc = alloc;
    this.free = free;
    this.inCap = initialInCap;
    this.inPtr = this.alloc(this.inCap, 16);
    this.outCap = initialOutCap;
    this.outPtr = this.alloc(this.outCap, 16);
    this.needPtr = this.alloc(8, 8);
  }

  private assertAlive(): void {
    if (this.disposed) {
      throw new Error("NanocodeWasm instance has been disposed");
    }
  }

  private views(): { u8: Uint8Array; dv: DataView } {
    const buf = this.mem.buffer;
    if (buf !== this.cachedBuf) {
      this.cachedBuf = buf;
      this.cachedU8 = new Uint8Array(buf);
      this.cachedDv = new DataView(buf);
    }
    return { u8: this.cachedU8!, dv: this.cachedDv! };
  }

  private runOut(
    callName: string,
    fn: (outPtr: number, outCap: number, needPtr: number) => number,
  ): number {
    this.assertAlive();
    let rc = fn(this.outPtr, this.outCap, this.needPtr);
    let needed = Number(this.views().dv.getBigUint64(this.needPtr, true));
    if (rc === -1) {
      this.free(this.outPtr, this.outCap);
      this.outCap = Math.max(needed, this.outCap * 2);
      this.outPtr = this.alloc(this.outCap, 16);
      rc = fn(this.outPtr, this.outCap, this.needPtr);
      needed = Number(this.views().dv.getBigUint64(this.needPtr, true));
    }
    if (rc !== 0) {
      throw new NanocodeWasmError(callName, rc);
    }
    return needed;
  }

  callOut(
    callName: string,
    fn: (outPtr: number, outCap: number, needPtr: number) => number,
  ): Uint8Array {
    const needed = this.runOut(callName, fn);
    return this.views().u8.slice(this.outPtr, this.outPtr + needed);
  }

  callOutText(
    callName: string,
    fn: (outPtr: number, outCap: number, needPtr: number) => number,
  ): string {
    const needed = this.runOut(callName, fn);
    return dec.decode(this.views().u8.subarray(this.outPtr, this.outPtr + needed));
  }

  withStr<T>(text: string, fn: (ptr: number, len: number) => T): T {
    this.assertAlive();
    const maxBytes = text.length * 3;
    if (!this.inBusy && maxBytes <= this.inCap) {
      this.inBusy = true;
      try {
        const dst = this.views().u8.subarray(this.inPtr, this.inPtr + this.inCap);
        const { written } = enc.encodeInto(text, dst);
        return fn(this.inPtr, written);
      } finally {
        this.inBusy = false;
      }
    }
    return this.withBytes(enc.encode(text), fn);
  }

  withBytes<T>(bytes: Uint8Array, fn: (ptr: number, len: number) => T): T {
    this.assertAlive();
    const len = bytes.byteLength;
    if (len === 0) return fn(0, 0);
    if (!this.inBusy && len <= this.inCap) {
      this.inBusy = true;
      try {
        this.views().u8.set(bytes, this.inPtr);
        return fn(this.inPtr, len);
      } finally {
        this.inBusy = false;
      }
    }
    const ptr = this.alloc(len, 16);
    try {
      this.views().u8.set(bytes, ptr);
      return fn(ptr, len);
    } finally {
      this.free(ptr, len);
    }
  }

  memoryBytes(): number {
    return this.mem.buffer.byteLength;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.free(this.inPtr, this.inCap);
    this.free(this.outPtr, this.outCap);
    this.free(this.needPtr, 8);
  }
}

export class NanocodeWasm {
  readonly ex: WasmExports;
  private readonly pool: WasmBufferPool;

  constructor(wasmInput: Uint8Array | ArrayBuffer | WebAssembly.Module) {
    const mod = toWasmModule(wasmInput);
    const inst = new WebAssembly.Instance(mod, {});
    this.ex = inst.exports as unknown as WasmExports;
    this.pool = new WasmBufferPool(
      this.ex.memory,
      (s, a) => this.ex.blood_alloc(s, a),
      (p, s) => this.ex.blood_free(p, s),
    );
  }

  memoryBytes(): number {
    return this.pool.memoryBytes();
  }

  dispose(): void {
    this.pool.dispose();
  }

  // --- Handle ABI ---

  open(config: Partial<EngineConfig> | Record<string, unknown>): bigint {
    return this.pool.withStr(JSON.stringify(config), (p, l) => this.ex.nc_open(p, l));
  }

  close(handle: bigint): number {
    return this.ex.nc_close(handle);
  }

  command(handle: bigint, cmd: Command | Record<string, unknown>): HostOp[] {
    const json = this.pool.withStr(JSON.stringify(cmd), (p, l) =>
      this.pool.callOutText("nc_command", (op, ol, np) => this.ex.nc_command(handle, p, l, op, ol, np)),
    );
    return JSON.parse(json) as HostOp[];
  }

  complete(handle: bigint, comp: Completion | Record<string, unknown>): HostOp[] {
    const json = this.pool.withStr(JSON.stringify(comp), (p, l) =>
      this.pool.callOutText("nc_complete", (op, ol, np) => this.ex.nc_complete(handle, p, l, op, ol, np)),
    );
    return JSON.parse(json) as HostOp[];
  }

  poll(handle: bigint): HostOp[] {
    const json = this.pool.callOutText("nc_poll", (op, ol, np) => this.ex.nc_poll(handle, op, ol, np));
    return JSON.parse(json) as HostOp[];
  }

  snapshot(handle: bigint): Uint8Array {
    return this.pool.callOut("nc_snapshot", (op, ol, np) => this.ex.nc_snapshot(handle, op, ol, np));
  }

  restore(cpBytes: Uint8Array): bigint {
    return this.pool.withBytes(cpBytes, (p, l) => this.ex.nc_restore(p, l));
  }

  // --- Stateless Drive ABI ---

  drive(
    state: Uint8Array,
    envelope: DriveEnvelope | Record<string, unknown>,
  ): { state: Uint8Array; ops: HostOp[] } {
    const raw = this.pool.withBytes(state, (sp, sl) =>
      this.pool.withBytes(enc.encode(JSON.stringify(envelope)), (ip, il) =>
        this.pool.callOut("nc_drive", (op, ol, np) =>
          this.ex.nc_drive(sp, sl, ip, il, op, ol, np),
        ),
      ),
    );
    return decodeDriveWire(raw);
  }

  // --- Board & VFS ABIs ---

  board(
    state: Uint8Array,
    command: BoardCommand | Record<string, unknown>,
  ): { state: Uint8Array; reply: BoardReply } {
    const fn = this.ex.nc_board;
    if (typeof fn !== "function") {
      throw new Error("nc_board export is not present in this nanocode.wasm module");
    }
    const raw = this.pool.withBytes(state, (sp, sl) =>
      this.pool.withBytes(enc.encode(JSON.stringify(command)), (ip, il) =>
        this.pool.callOut("nc_board", (op, ol, np) => fn(sp, sl, ip, il, op, ol, np)),
      ),
    );
    const { state: nextState, jsonBytes } = decodeLengthPrefixedPair(raw);
    return { state: nextState, reply: JSON.parse(dec.decode(jsonBytes)) as BoardReply };
  }

  vfs(
    state: Uint8Array,
    command: VfsCommand | Record<string, unknown>,
  ): { state: Uint8Array; reply: VfsReply } {
    const fn = this.ex.nc_vfs;
    if (typeof fn !== "function") {
      throw new Error("nc_vfs export is not present in this nanocode.wasm module");
    }
    const raw = this.pool.withBytes(state, (sp, sl) =>
      this.pool.withBytes(enc.encode(JSON.stringify(command)), (ip, il) =>
        this.pool.callOut("nc_vfs", (op, ol, np) => fn(sp, sl, ip, il, op, ol, np)),
      ),
    );
    const { state: nextState, jsonBytes } = decodeLengthPrefixedPair(raw);
    return { state: nextState, reply: JSON.parse(dec.decode(jsonBytes)) as VfsReply };
  }

  liquid(
    state: Uint8Array,
    cmd: Record<string, unknown>,
  ): { state: Uint8Array; reply: Record<string, unknown> } {
    const fn = this.ex.nc_liquid;
    if (typeof fn !== "function") {
      throw new Error("nc_liquid export is not present in this nanocode.wasm module");
    }
    const raw = this.pool.withBytes(state, (sp, sl) =>
      this.pool.withBytes(enc.encode(JSON.stringify(cmd)), (ip, il) =>
        this.pool.callOut("nc_liquid", (op, ol, np) => fn(sp, sl, ip, il, op, ol, np)),
      ),
    );
    const { state: nextState, jsonBytes } = decodeLengthPrefixedPair(raw);
    return { state: nextState, reply: JSON.parse(dec.decode(jsonBytes)) as Record<string, unknown> };
  }

  resumeInspect(state: Uint8Array): ResumeSummary {
    const fn = this.ex.nc_resume_inspect;
    if (typeof fn !== "function") {
      throw new Error("nc_resume_inspect export is not present in this nanocode.wasm module");
    }
    const raw = this.pool.withBytes(state, (sp, sl) =>
      this.pool.callOut("nc_resume_inspect", (op, ol, np) => fn(sp, sl, op, ol, np)),
    );
    return JSON.parse(dec.decode(raw)) as ResumeSummary;
  }
}

export class NanocodeResumeWasm {
  readonly ex: ResumeWasmExports;
  private readonly pool: WasmBufferPool;

  constructor(wasmInput: Uint8Array | ArrayBuffer | WebAssembly.Module) {
    const mod = toWasmModule(wasmInput);
    const inst = new WebAssembly.Instance(mod, {});
    this.ex = inst.exports as unknown as ResumeWasmExports;
    if (typeof this.ex.nc_resume_inspect !== "function") {
      throw new Error("WASM module does not export nc_resume_inspect");
    }
    this.pool = new WasmBufferPool(
      this.ex.memory,
      (s, a) => this.ex.blood_alloc(s, a),
      (p, s) => this.ex.blood_free(p, s),
      16384,
    );
  }

  inspect(state: Uint8Array): ResumeSummary {
    const raw = this.pool.withBytes(state, (sp, sl) =>
      this.pool.callOut("nc_resume_inspect", (op, ol, np) =>
        this.ex.nc_resume_inspect(sp, sl, op, ol, np),
      ),
    );
    return JSON.parse(dec.decode(raw)) as ResumeSummary;
  }

  memoryBytes(): number {
    return this.pool.memoryBytes();
  }

  dispose(): void {
    this.pool.dispose();
  }
}

export interface HostLoopHttpResult {
  status: number;
  body: string;
  retryAfterMs?: number;
  error?: string;
}

export interface HostLoopOptions {
  turnId?: string;
  promptId?: string;
  provider?: WireProvider;
  model?: string;
  epoch?: number;
  initialOps: HostOp[];
  drive: (envelope: DriveEnvelope) => HostOp[] | Promise<HostOp[]>;
  onPersist?: (records: GateRecord[], op: HostOp) => void | Promise<void>;
  onAlarm?: (op: HostOp) => void | Promise<void>;
  onEmit?: (op: HostOp) => void | Promise<void>;
  onSubagent?: (op: HostOp) => void | Promise<void>;
  executeHttp?: (op: HostOp) => Promise<HostLoopHttpResult>;
  executeTool?: (op: HostOp) => Promise<HostToolResult>;
  sleep?: (delayMs: number) => Promise<void>;
  now?: () => number;
  maxWaitMs?: number;
  maxIterations?: number;
  signal?: AbortSignal;
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.round(secs * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

async function defaultExecuteHttp(op: HostOp, signal?: AbortSignal): Promise<HostLoopHttpResult> {
  const headers = new Headers();
  for (const h of op.headers ?? []) {
    headers.set(h.name, h.value);
  }
  try {
    const resp = await fetch(op.url, {
      method: op.method || "POST",
      headers,
      body: op.method === "GET" || op.method === "HEAD" ? undefined : op.body,
      signal,
    });
    const body = await resp.text();
    return {
      status: resp.status,
      body,
      retryAfterMs: parseRetryAfterMs(resp.headers.get("retry-after")),
    };
  } catch (err) {
    return {
      status: 0,
      body: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function zeroUsage(): Usage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  };
}

/**
 * Pure Web Platform host driver loop over HostOp batches emitted by NanocodeWasm.
 * Enforces persist-before-effects ordering, parallel tool execution, retry waits,
 * and structured TurnReport assembly.
 */
export async function runHostLoop(options: HostLoopOptions): Promise<TurnReport> {
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const maxWaitMs = options.maxWaitMs ?? 10_000;
  const maxIterations = options.maxIterations ?? 256;
  const startedAt = now();

  const turnId =
    options.turnId ??
    (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `turn-${startedAt}`);

  let ops: HostOp[] = options.initialOps;
  let reply = "";
  let status: TurnReport["status"] = "completed";
  let errorMsg: string | undefined;
  let steps = 0;
  let headSeq: number | undefined;
  let usage: Usage = zeroUsage();
  const toolCalls: NonNullable<TurnReport["tool_calls"]> = [];
  let sawDone = false;
  let iterations = 0;

  while (ops.length > 0) {
    if (options.signal?.aborted) {
      status = "cancelled";
      errorMsg = "aborted";
      break;
    }
    iterations++;
    if (iterations > maxIterations) {
      status = "failed";
      errorMsg = `host loop exceeded maxIterations (${maxIterations})`;
      break;
    }

    // 1. Commit persist ops BEFORE executing any external HTTP or tool effects.
    for (const op of ops) {
      if (op.kind === "persist") {
        const records = op.records ?? [];
        for (const rec of records) {
          if (typeof rec.seq === "number" && (headSeq === undefined || rec.seq > headSeq)) {
            headSeq = rec.seq;
          }
        }
        if (options.onPersist) {
          await options.onPersist(records, op);
        }
      }
    }

    const nextOps: HostOp[] = [];
    const pendingTools: HostOp[] = [];

    // 2. Process alarms, events, subagents, HTTP, waits, done, and collect parallel tools.
    for (const op of ops) {
      if (op.kind === "persist") {
        continue;
      } else if (op.kind === "alarm") {
        if (options.onAlarm) await options.onAlarm(op);
      } else if (op.kind === "emit") {
        if (op.usage) usage = op.usage;
        if (op.event_type === "turn.yielded") status = "yielded";
        if (op.event_type === "turn.cancelled") status = "cancelled";
        if (op.event_type === "prompt.queued") status = "queued";
        if (options.onEmit) await options.onEmit(op);
      } else if (
        op.kind === "spawn_subagent" ||
        op.kind === "subagent_message" ||
        op.kind === "close_subagent"
      ) {
        if (options.onSubagent) await options.onSubagent(op);
      } else if (op.kind === "http") {
        steps++;
        const res = options.executeHttp
          ? await options.executeHttp(op)
          : await defaultExecuteHttp(op, options.signal);
        const driven = await options.drive({
          mode: "complete",
          completion: {
            kind: "http",
            op_id: op.op_id,
            status: res.status,
            body: res.body,
            retry_after_ms: res.retryAfterMs ?? 0,
            error: res.error ?? "",
            now_ms: now(),
          },
        });
        nextOps.push(...driven);
      } else if (op.kind === "tool") {
        pendingTools.push(op);
      } else if (op.kind === "wait") {
        const clamped = Math.max(0, Math.min(op.delay_ms || 0, maxWaitMs));
        if (clamped > 0) await sleep(clamped);
        const driven = await options.drive({
          mode: "complete",
          completion: {
            kind: "wait",
            op_id: op.op_id,
            now_ms: now(),
          },
        });
        nextOps.push(...driven);
      } else if (op.kind === "done") {
        sawDone = true;
        reply = op.text ?? "";
        if (op.usage) usage = op.usage;
        status = "completed";
      }
    }

    // 3. Execute collected tool calls concurrently and feed completions in order.
    if (pendingTools.length > 0) {
      const settled = await Promise.all(
        pendingTools.map(async (t) => {
          if (!options.executeTool) {
            return {
              op: t,
              res: { body: `tool "${t.tool_name}" not configured on host`, isError: true } as HostToolResult,
            };
          }
          try {
            const res = await options.executeTool(t);
            return { op: t, res };
          } catch (err) {
            return {
              op: t,
              res: {
                body: err instanceof Error ? err.message : String(err),
                isError: true,
              } as HostToolResult,
            };
          }
        }),
      );

      for (const { op, res } of settled) {
        toolCalls.push({
          call_id: op.call_id,
          tool_name: op.tool_name,
          effect_class: res.effect_class ?? op.effect_class,
          is_error: !!res.isError,
        });
        const driven = await options.drive({
          mode: "complete",
          completion: {
            kind: "tool",
            op_id: op.op_id,
            call_id: op.call_id,
            body: res.body,
            is_error: !!res.isError,
            now_ms: now(),
          },
        });
        nextOps.push(...driven);
      }
    }

    ops = nextOps;
  }

  const finishedAt = now();
  return {
    turn_id: turnId,
    prompt_id: options.promptId,
    status: sawDone ? "completed" : status,
    reply,
    error: errorMsg,
    provider: options.provider,
    model: options.model,
    steps,
    usage,
    epoch: options.epoch,
    head_seq: headSeq,
    tool_calls: toolCalls,
    started_at_ms: startedAt,
    finished_at_ms: finishedAt,
    duration_ms: Math.max(0, finishedAt - startedAt),
  };
}
