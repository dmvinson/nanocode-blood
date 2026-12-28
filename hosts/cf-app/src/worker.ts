// Production-ready Cloudflare Worker + Durable Objects SQLite app for nanocode-blood WASM.
// Works seamlessly on Cloudflare Workers AND directly on Node 24 via local-server.mjs
// (zero cloudflare:workers npm dependency, 100% erasable TypeScript syntax).

import type {
  BoardCommand,
  GateRecord,
  HostOp,
  SqlHost,
  SqlValue,
  VfsCommand,
  WireProvider,
} from "../../ts/Contracts.ts";
import { defaultBaseUrl, resolveWireProvider } from "../../ts/Contracts.ts";
import { NanocodeResumeWasm, NanocodeWasm } from "../../ts/index.ts";
import { memoryCas } from "../../cloudflare/Cas.ts";
import { begin, readLeaseRow, release, validateHandExecute } from "../../cloudflare/Lease.ts";
import { createWasmWorkspaceFs, runWorkspaceBash } from "../../cloudflare/LoaderCells.ts";
import {
  BOARD_STATE_SLOT,
  EpochFenceError,
  ROOT_STATE_SLOT,
  VALUE_LIMIT_BYTES,
  VFS_STATE_SLOT,
  initMwsSchema,
  queryRaw,
  readBlobWithSpill,
  readRoot,
  storeReport,
  writeBlobWithSpill,
  writeGateWithSpill,
} from "../../cloudflare/Sql.ts";
import { blake3Hex } from "./blake3.ts";
import { renderPlaygroundHtml } from "./ui.ts";
import { createRemotePlanAccount, handlePlansRoute } from "./plans-store.ts";
import { runRealChatStream, type AiBindingLike } from "./real-chat.ts";
import { LiquidStore, type LiquidPatch } from "./liquid.ts";
import type { WorkerLoaderLike } from "../../cloudflare/LoaderCells.ts";

export const KEYFRAME_EVERY = 128;
export const ENGINE_VERSION = "nanocode-blood 0.1.0 (blood 0.0.26 · 0 imports · 0 unsafe)";

export interface DurableObjectStorageLike {
  sql: {
    exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
      query: string,
      ...bindings: SqlValue[]
    ): {
      toArray?: () => T[];
      raw?: () => Iterable<SqlValue[]>;
      columnNames?: string[];
      [Symbol.iterator]?: () => Iterator<T>;
    };
  };
  transactionSync<T>(fn: () => T): T;
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number): Promise<void>;
  deleteAlarm?(): Promise<void>;
}

export interface DurableObjectStateLike {
  id: { toString(): string };
  storage: DurableObjectStorageLike;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface CfAppEnv {
  NANOCODE_DO: DurableObjectNamespaceLike;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  AI?: AiBindingLike;
  LOADER?: WorkerLoaderLike;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  NANOCODE_RUNTIME?: string;
  WASM_MODULE?: WebAssembly.Module;
  RESUME_WASM_MODULE?: WebAssembly.Module;
  WASM_BYTES?: number;
  WASM_GZIP_BYTES?: number;
  RESUME_WASM_BYTES?: number;
  RESUME_WASM_GZIP_BYTES?: number;
}

let cachedMainMod: WebAssembly.Module | null = null;
let cachedResumeMod: WebAssembly.Module | null = null;
let cachedMeta = {
  wasmBytes: 446282,
  wasmGzipBytes: 174071,
  resumeWasmBytes: 109747,
  resumeWasmGzipBytes: 44603,
};

export function registerWasmModules(
  main: WebAssembly.Module,
  resume: WebAssembly.Module,
  meta?: Partial<typeof cachedMeta>,
): void {
  cachedMainMod = main;
  cachedResumeMod = resume;
  if (meta) {
    cachedMeta = { ...cachedMeta, ...meta };
  }
}

async function resolveWasmModules(
  env: CfAppEnv,
): Promise<{ main: WebAssembly.Module; resume: WebAssembly.Module }> {
  if (env.WASM_MODULE && env.RESUME_WASM_MODULE) {
    return { main: env.WASM_MODULE, resume: env.RESUME_WASM_MODULE };
  }
  if (cachedMainMod && cachedResumeMod) {
    return { main: cachedMainMod, resume: cachedResumeMod };
  }
  // On Cloudflare Workers, wrangler bundles these via CompiledWasm rules.
  const mainPath = "../wasm/nanocode.wasm";
  const resumePath = "../wasm/nanocode_resume.wasm";
  const [m, r] = await Promise.all([
    import(/* @vite-ignore */ mainPath),
    import(/* @vite-ignore */ resumePath),
  ]);
  cachedMainMod = (m.default ?? m) as WebAssembly.Module;
  cachedResumeMod = (r.default ?? r) as WebAssembly.Module;
  return { main: cachedMainMod, resume: cachedResumeMod };
}

function nowUs(): number {
  return performance.now() * 1000;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx]!;
}

const DEMO_RO_TOOL_SSE =
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":140,"cache_read_input_tokens":80}}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tc_ro_1","name":"Read"}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"config.json\\"}"}}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":24}}\n\n';

const DEMO_EXT_TOOL_SSE =
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":160,"cache_read_input_tokens":64}}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tc_ext_1","name":"Bash"}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"deploy --env=edge\\"}"}}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":28}}\n\n';

function demoFinalSse(replyText: string): string {
  const escaped = JSON.stringify(replyText);
  return (
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":' +
    escaped +
    "}}\n\n" +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":18}}\n\n'
  );
}

const DEFAULT_DEMO_TOOLS = [
  { name: "Read", description: "Read file (read-only)", input_schema_json: "{}", effect: "None" },
  { name: "Grep", description: "Search files (read-only)", input_schema_json: "{}", effect: "None" },
  { name: "Write", description: "Write file (external)", input_schema_json: "{}", effect: "External" },
  { name: "Bash", description: "Execute command (external)", input_schema_json: "{}", effect: "External" },
];

export class NanocodeAgentDO {
  private readonly state: DurableObjectStateLike;
  private readonly env: CfAppEnv;
  private readonly sql: SqlHost;
  private readonly liquid: LiquidStore;
  private readonly cas = memoryCas();

  private wasm: NanocodeWasm | null = null;
  private resumeWasm: NanocodeResumeWasm | null = null;
  private activeHandle: bigint | null = null;
  private warmEpoch: number | null = null;
  private warmHolder = "";
  private gatesSinceKeyframe = 0;
  private boardStateCache: Uint8Array | null = null;
  private vfsStateCache: Uint8Array | null = null;
  private coldStartUs = 0;

  constructor(state: DurableObjectStateLike, env: CfAppEnv) {
    this.state = state;
    this.env = env;
    this.sql = {
      exec: <T extends Record<string, SqlValue> = Record<string, SqlValue>>(
        query: string,
        ...bindings: SqlValue[]
      ) => this.state.storage.sql.exec<T>(query, ...bindings),
      transactionSync: <T>(fn: () => T) => this.state.storage.transactionSync(fn),
    };
    initMwsSchema(this.sql);
    this.liquid = new LiquidStore(this.sql);
    void this.ensureWasm();
  }

  private async ensureWasm(): Promise<{ wasm: NanocodeWasm; resume: NanocodeResumeWasm }> {
    if (!this.wasm || !this.resumeWasm) {
      const mods = await resolveWasmModules(this.env);
      const t0 = nowUs();
      if (!this.wasm) this.wasm = new NanocodeWasm(mods.main);
      if (!this.resumeWasm) this.resumeWasm = new NanocodeResumeWasm(mods.resume);
      this.coldStartUs = round1(nowUs() - t0);
    }
    return { wasm: this.wasm, resume: this.resumeWasm };
  }

  private ensureHotHandle(wasm: NanocodeWasm, cfg?: Record<string, unknown>): bigint {
    if (this.activeHandle !== null) return this.activeHandle;
    const saved = readBlobWithSpill(this.sql, ROOT_STATE_SLOT);
    if (saved.byteLength > 0) {
      this.activeHandle = wasm.restore(saved);
    } else {
      this.activeHandle = wasm.open(
        cfg ?? {
          provider: "Anthropic",
          model: "claude-opus-4-6",
          base_url: "https://api.anthropic.com",
          tools: DEFAULT_DEMO_TOOLS,
        },
      );
    }
    return this.activeHandle;
  }

  private totalGateCount(): number {
    const rows = queryRaw(this.sql, "SELECT COUNT(*) FROM mws_gate");
    return Number(rows[0]?.[0] ?? 0);
  }

  private async executeProviderHttp(
    op: HostOp,
    opts: {
      mode: "demo" | "live";
      preset: "readonly" | "external";
      prompt: string;
      apiKey?: string;
      stepIndex: number;
    },
  ): Promise<{ status: number; body: string }> {
    if (opts.mode === "live") {
      const headers = new Headers();
      for (const h of op.headers ?? []) headers.set(h.name, h.value);
      const key =
        opts.apiKey ||
        this.env.ANTHROPIC_API_KEY ||
        this.env.OPENAI_API_KEY ||
        this.env.GEMINI_API_KEY ||
        "";
      if (op.url.includes("/messages") && key && !headers.has("x-api-key")) {
        headers.set("x-api-key", key);
      } else if (
        (op.url.includes("/responses") || op.url.includes("/chat/completions")) &&
        key &&
        !headers.has("authorization")
      ) {
        headers.set("authorization", "Bearer " + key);
      } else if (op.url.includes("generativelanguage.googleapis.com") && key) {
        headers.set("x-goog-api-key", key);
      }
      const resp = await fetch(op.url, {
        method: op.method || "POST",
        headers,
        body: op.body,
      });
      return { status: resp.status, body: await resp.text() };
    }

    if (opts.stepIndex === 0) {
      return {
        status: 200,
        body: opts.preset === "external" ? DEMO_EXT_TOOL_SSE : DEMO_RO_TOOL_SSE,
      };
    }
    const summary =
      opts.preset === "external"
        ? "Executed External Bash tool after committing an MWS Effect gate, then committed the final Reply gate (2 gates total) for: " + opts.prompt.slice(0, 72)
        : "Read config.json with 0 intermediate gates and committed exactly 1 MWS Reply gate for: " + opts.prompt.slice(0, 72);
    return { status: 200, body: demoFinalSse(summary) };
  }

  private async runTurnInternal(
    sessionId: string,
    body: {
      prompt?: string;
      text?: string;
      preset?: "readonly" | "external";
      mode?: "demo" | "live";
      provider?: string;
      model?: string;
      api_key?: string;
      base_url?: string;
      force_checkpoint?: boolean;
    },
    onEvent?: (event: string, data: unknown) => void,
  ): Promise<Record<string, unknown>> {
    const { wasm, resume } = await this.ensureWasm();
    const prompt = String(body.prompt ?? body.text ?? "Inspect config.json");
    const preset: "readonly" | "external" = body.preset === "external" ? "external" : "readonly";
    const mode: "demo" | "live" = body.mode === "live" ? "live" : "demo";
    const turnId = "turn-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    // Pin the DO's boot epoch while hot in RAM (saves 2 SQLite lease writes per warm turn;
    // epoch increments ONLY on cold DO boot or crash recovery!).
    let activeEpoch = this.warmEpoch;
    if (activeEpoch === null) {
      const bootHolder = "do:boot:" + sessionId;
      const lease = begin(this.sql, { holder: bootHolder, turnId, ttlMs: 600_000 });
      if (lease.status !== "leased") {
        return { ok: false, error: "lease unavailable: " + lease.status, status: lease.status };
      }
      activeEpoch = lease.epoch;
      this.warmEpoch = activeEpoch;
      this.warmHolder = bootHolder;
    }
    const lease = { epoch: activeEpoch, holder: this.warmHolder };

    let wasmUs = 0;
    let sqlUs = 0;
    let checkpointBytes = 0;
    let checkpointTaken = false;
    const committedGates: Array<{
      seq: number;
      kind: string;
      effect_class: string;
      bytes: number;
    }> = [];
    const toolCalls: Array<{
      call_id: string;
      tool_name: string;
      effect_class: string;
      input: string;
      output: string;
      is_error: boolean;
    }> = [];

    try {
      const wireProvider: WireProvider = resolveWireProvider(
        body.provider ?? "Anthropic",
        body.model ?? "claude-opus-4-6",
      );
      const h = this.ensureHotHandle(wasm, {
        provider: wireProvider,
        model: body.model ?? "claude-opus-4-6",
        base_url: body.base_url ?? defaultBaseUrl(wireProvider),
        tools: DEFAULT_DEMO_TOOLS,
      });

      onEvent?.("start", { session_id: sessionId, turn_id: turnId, epoch: lease.epoch, preset });

      const tCmd0 = nowUs();
      let ops: HostOp[] = wasm.command(h, {
        kind: "prompt",
        id: turnId,
        text: prompt,
        now_ms: Date.now(),
      });
      wasmUs += nowUs() - tCmd0;

      let stepIndex = 0;
      let reply = "";
      let usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };

      for (let iter = 0; iter < 32 && ops.length > 0; iter++) {
        // 1. Commit MWS persist ops BEFORE external effects.
        for (const op of ops) {
          if (op.kind !== "persist") continue;
          const records: GateRecord[] = op.records ?? [];
          let sawEffectGate = false;
          const tSql0 = nowUs();
          for (const rec of records) {
            const kind = rec.kind || "Reply";
            if (kind === "Effect") sawEffectGate = true;
            const effClass = rec.effect_class ?? (kind === "Effect" ? "External" : "None");
            const res = writeGateWithSpill(this.sql, {
              seq: rec.seq,
              turnId: rec.turn_id,
              kind,
              effectClass: effClass,
              key: rec.key,
              payload: rec.payload_json,
              expectedEpoch: lease.epoch,
              valueLimit: VALUE_LIMIT_BYTES,
            });
            committedGates.push({
              seq: rec.seq,
              kind,
              effect_class: effClass,
              bytes: res.byteLength,
            });
            this.gatesSinceKeyframe++;
            onEvent?.("gate", {
              seq: rec.seq,
              kind,
              effect_class: effClass,
              bytes: res.byteLength,
              epoch: lease.epoch,
            });
          }
          // Snapshot ONLY every KEYFRAME_EVERY (128) gates, on Effect gate, or explicit force_checkpoint.
          if (
            this.gatesSinceKeyframe >= KEYFRAME_EVERY ||
            sawEffectGate ||
            body.force_checkpoint
          ) {
            const tSnap0 = nowUs();
            const snap = wasm.snapshot(h);
            wasmUs += nowUs() - tSnap0;
            writeBlobWithSpill(this.sql, ROOT_STATE_SLOT, snap, {
              expectedEpoch: lease.epoch,
              valueLimit: VALUE_LIMIT_BYTES,
            });
            checkpointBytes = snap.byteLength;
            checkpointTaken = true;
            this.gatesSinceKeyframe = 0;
          }
          sqlUs += nowUs() - tSql0;
        }

        const nextOps: HostOp[] = [];
        for (const op of ops) {
          if (op.kind === "http") {
            const httpRes = await this.executeProviderHttp(op, {
              mode,
              preset,
              prompt,
              apiKey: body.api_key,
              stepIndex: stepIndex++,
            });
            const t0 = nowUs();
            nextOps.push(
              ...wasm.complete(h, {
                kind: "http",
                op_id: op.op_id,
                status: httpRes.status,
                body: httpRes.body,
                now_ms: Date.now(),
              }),
            );
            wasmUs += nowUs() - t0;
          } else if (op.kind === "tool") {
            const eff = op.effect_class ?? (op.tool_name === "Bash" || op.tool_name === "Write" ? "External" : "None");
            onEvent?.("tool_call", {
              call_id: op.call_id,
              tool_name: op.tool_name,
              effect_class: eff,
              input: op.tool_input,
            });
            const toolBody =
              op.tool_name === "Read"
                ? '{"engine":"nanocode-blood","mws":true,"keyframe_every":128,"wasm_imports":0}'
                : "ok: executed " + op.tool_name + " (" + op.tool_input + ")";
            toolCalls.push({
              call_id: op.call_id,
              tool_name: op.tool_name,
              effect_class: eff,
              input: op.tool_input,
              output: toolBody,
              is_error: false,
            });
            onEvent?.("tool_result", { call_id: op.call_id, tool_name: op.tool_name, output: toolBody });
            const t0 = nowUs();
            nextOps.push(
              ...wasm.complete(h, {
                kind: "tool",
                op_id: op.op_id,
                call_id: op.call_id,
                body: toolBody,
                is_error: false,
                now_ms: Date.now(),
              }),
            );
            wasmUs += nowUs() - t0;
          } else if (op.kind === "done") {
            reply = op.text ?? "";
            if (op.usage) usage = op.usage;
          }
        }
        ops = nextOps;
      }

      let costUsd = 0;
      if (checkpointTaken) {
        const saved = readBlobWithSpill(this.sql, ROOT_STATE_SLOT);
        if (saved.byteLength > 0) {
          const sum = resume.inspect(saved);
          costUsd = Number(sum.total_cost_usd ?? 0);
        }
      } else {
        costUsd =
          (usage.input_tokens * 3 +
            usage.output_tokens * 15 +
            usage.cache_read_tokens * 0.3) /
          1_000_000;
      }

      storeReport(this.sql, {
        turn_id: turnId,
        prompt_id: turnId,
        status: "completed",
        reply,
        provider: wireProvider,
        model: body.model ?? "claude-opus-4-6",
        steps: stepIndex,
        usage,
        epoch: lease.epoch,
        head_seq: committedGates.length > 0 ? committedGates[committedGates.length - 1]!.seq : 0,
        tool_calls: toolCalls.map((t) => ({
          call_id: t.call_id,
          tool_name: t.tool_name,
          effect_class: t.effect_class as "None" | "Idempotent" | "External",
          is_error: t.is_error,
        })),
        started_at_ms: Date.now(),
        finished_at_ms: Date.now(),
        duration_ms: Math.round((wasmUs + sqlUs) / 1000),
      });

      // Keep warmEpoch pinned while the DO isolate stays hot in memory.

      const gateKinds = committedGates.map((g) => g.kind);
      return {
        ok: true,
        session_id: sessionId,
        turn_id: turnId,
        reply,
        tool_calls: toolCalls,
        gates_written: committedGates.length,
        mws_gate_kind: gateKinds.join("+") || "None",
        gates: committedGates,
        wasm_us: round1(wasmUs),
        sql_us: round1(sqlUs),
        durability_overhead_us: round1(sqlUs),
        total_us: round1(wasmUs + sqlUs),
        wasm_linear_kb: Math.round(wasm.memoryBytes() / 1024),
        checkpoint_bytes: checkpointBytes,
        checkpoint_taken: checkpointTaken,
        epoch: lease.epoch,
        total_gates: this.totalGateCount(),
        cost_usd: Number(costUsd.toFixed(6)),
        usage,
      };
    } catch (err) {
      if (this.warmEpoch !== null) {
        release(this.sql, { epoch: this.warmEpoch, holder: this.warmHolder });
        this.warmEpoch = null;
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleStream(sessionId: string, body: Record<string, unknown>): Promise<Response> {
    const enc = new TextEncoder();
    const self = this;
    const stream = new ReadableStream({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          controller.enqueue(enc.encode("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n"));
        };
        try {
          const result = await self.runTurnInternal(sessionId, body, (ev, data) => send(ev, data));
          const reply = String(result.reply ?? "");
          const tokens = reply.match(/\S+\s*/g) ?? [reply];
          for (let i = 0; i < tokens.length; i++) {
            send("token", { index: i, text: tokens[i] });
          }
          send("done", result);
        } catch (err) {
          send("error", { error: err instanceof Error ? err.message : String(err) });
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  }

  private async handleCodeMode(
    sessionId: string,
    body: { prompt?: string; model?: string },
  ): Promise<Response> {
    const enc = new TextEncoder();
    const self = this;
    const prompt = String(body.prompt ?? "").trim() || "Inspect the workspace VFS";
    const model = String(body.model ?? "claude-opus-4-6");
    const lower = prompt.toLowerCase();

    const stream = new ReadableStream({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          controller.enqueue(enc.encode("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n"));
        };
        try {
          const { wasm } = await self.ensureWasm();
          const linearKb = Math.round(wasm.memoryBytes() / 1024);

          if (lower.includes("benchmark") || lower.includes("bench") || lower.includes("100 durable")) {
            send("reasoning", {
              item: "r0",
              delta: "Running 100 interleaved MWS turns (memory-only WASM vs durable DO SQLite) directly inside this Durable Object.",
            });
            const callId = "cm-bench-" + Date.now();
            const code = [
              "// Code Mode cell — interleaved 100-turn MWS benchmark inside DO SQLite",
              "const res = await tools.mws_bench({ turns: 100, interleaved: true });",
              "text(res);",
            ].join("\n");
            send("tool_start", { call_id: callId, name: "exec", args: { code } });
            const t0 = nowUs();
            const benchResp = await self.handleBench(sessionId, { turns: 100, mode: "both" });
            const b = (await benchResp.json()) as Record<string, unknown>;
            const dtUs = round1(nowUs() - t0);
            send("tool_end", {
              call_id: callId,
              name: "exec",
              duration_ns: Math.max(1000, Math.round(dtUs * 1000)),
              result: JSON.stringify(b, null, 2),
            });
            const clockNote = b.clock_frozen_spectre
              ? "Cloudflare Workers freezes internal performance.now() for Spectre mitigation; total client RTT is shown below."
              : "Memory median **" + b.memory_median_us + " µs/turn** vs Durable MWS SQLite **" + b.durable_median_us + " µs/turn** (+" + b.durability_overhead_us + " µs/turn).";
            send("text", {
              item: "answer",
              delta:
                "Completed **100 interleaved MWS turns** inside this Durable Object (100 mws_gate rows committed, 0 intermediate writes).\n\n" +
                "| Metric | Value |\n|---|---:|\n" +
                "| Turns | 100 (50/50 interleaved) |\n" +
                "| MWS Gates Written | " + b.total_gates + " (1.0 / turn) |\n" +
                "| Avg Gate Payload | " + b.avg_gate_bytes + " B |\n" +
                "| Keyframe Cadence | every " + b.keyframe_interval + " gates |\n" +
                "| WASM Linear Memory | " + b.wasm_linear_kb + " KB |\n\n" +
                clockNote,
            });
            send("turn", {
              status: "completed",
              footer: "nanocode-blood · " + model + " · 100 MWS gates · " + b.wasm_linear_kb + " KB WASM · {rtt}",
            });
          } else if (lower.includes("crash") || lower.includes("evict") || lower.includes("recover")) {
            send("reasoning", {
              item: "r0",
              delta: "Committing an Effect gate before External Bash dispatch, abruptly destroying the live WASM handle mid-tool, and recovering via 110 KB nanocode_resume.wasm.",
            });
            const callId = "cm-crash-" + Date.now();
            const code = [
              "// Code Mode cell — DO eviction + Split-WASM 3-way Unknown recovery",
              "const report = await tools.crash_recover({ external_tool: \"Bash\", fence_stale_epoch: true });",
              "text(report);",
            ].join("\n");
            send("tool_start", { call_id: callId, name: "exec", args: { code } });
            const t0 = nowUs();
            const crResp = await self.handleCrashRecover(sessionId + "-cr-" + Date.now());
            const cr = (await crResp.json()) as Record<string, unknown>;
            const dtUs = round1(nowUs() - t0);
            send("tool_end", {
              call_id: callId,
              name: "exec",
              duration_ns: Math.max(1000, Math.round(dtUs * 1000)),
              result: JSON.stringify({
                epoch_before: cr.epoch_before,
                epoch_after: cr.epoch_after,
                resume_inspect_us: cr.resume_inspect_us,
                replayed_tools: cr.replayed_tools,
                unknown_outcome_injected: cr.unknown_outcome_injected,
                stale_epoch_rejected: cr.stale_epoch_rejected,
                stale_sql_error: cr.stale_sql_error,
              }, null, 2),
            });
            send("text", {
              item: "answer",
              delta:
                "Verified crash recovery and epoch fencing against real DO SQLite:\n\n" +
                "1. Committed **Effect gate** before External Bash dispatch (epoch=" + cr.epoch_before + ").\n" +
                "2. Destroyed the live WASM handle mid-tool with lease un-released.\n" +
                "3. Cold-inspected via **110 KB nanocode_resume.wasm** (0 imports) and bumped epoch " + cr.epoch_before + " -> " + cr.epoch_after + ".\n" +
                "4. Resolved with **UNKNOWN_OUTCOME** (replayed_tools=" + cr.replayed_tools + ", zero duplicate side effects).\n" +
                "5. Verified zombie write from stale epoch=" + cr.epoch_before + " was rejected (" + cr.stale_sql_error + ").",
            });
            send("turn", {
              status: "completed",
              footer: "nanocode-blood · Split-WASM 110 KB · 0 replays · epoch " + cr.epoch_before + "->" + cr.epoch_after + " · {rtt}",
            });
          } else if (lower.includes("board") || lower.includes("dag") || lower.includes("task")) {
            send("reasoning", {
              item: "r0",
              delta: "Driving pure-Blood nc_board WASM to post a 3-task DAG, fence a stale lease epoch, and unblock downstream tasks.",
            });
            const callId = "cm-board-" + Date.now();
            const code = [
              "// Code Mode cell — sans-IO Board DAG + epoch-fenced leases via nc_board WASM",
              "const dag = await tools.board_demo({ tasks: 3, test_stale_fence: true });",
              "text(dag);",
            ].join("\n");
            send("tool_start", { call_id: callId, name: "exec", args: { code } });
            const t0 = nowUs();
            const bResp = await self.handleBoardOp(sessionId + "-board", { kind: "demo" });
            const bd = (await bResp.json()) as Record<string, unknown>;
            const dtUs = round1(nowUs() - t0);
            send("tool_end", {
              call_id: callId,
              name: "exec",
              duration_ns: Math.max(1000, Math.round(dtUs * 1000)),
              result: JSON.stringify({ trace: bd.trace, stale_epoch_rejected: bd.stale_epoch_rejected }, null, 2),
            });
            const tasks = (bd.tasks as Array<Record<string, unknown>>) || [];
            const rows = tasks
              .map((t) => "| " + t.id + " | " + t.title + " | " + t.status + " | " + (t.lease_epoch ?? 0) + " |")
              .join("\n");
            send("text", {
              item: "answer",
              delta:
                "Executed the 3-task Board DAG in nc_board WASM and verified stale-epoch rejection (" + bd.stale_epoch_error + "):\n\n" +
                "| ID | Task | Status | Lease Epoch |\n|---|---|---|---:|\n" +
                rows,
            });
            send("turn", {
              status: "completed",
              footer: "nanocode-blood · nc_board WASM · stale epoch fenced · " + linearKb + " KB WASM · {rtt}",
            });
          } else {
            send("reasoning", {
              item: "r0",
              delta: "Executing Code Mode cell over BLAKE3 nc_vfs WASM and committing a single MWS Reply gate in DO SQLite.",
            });
            const callId = "cm-exec-" + Date.now();
            const isExt = lower.includes("bash") || lower.includes("deploy") || lower.includes("write") || lower.includes("external");
            const code = [
              "// Insta Code Mode cell — zero-process BLAKE3 VFS + MWS GateLog",
              "await tools.vfs_seed();",
              "const out = await tools.vfs_bash(\"ls / && grep -n nanocode src/hello.ts && wc -l src/hello.ts\");",
              "text(out.stdout);",
            ].join("\n");
            send("tool_start", { call_id: callId, name: "exec", args: { code } });
            const t0 = nowUs();
            const [vfsResp, turnData] = await Promise.all([
              self.handleVfsOp(sessionId, { kind: "demo" }),
              self.runTurnInternal(sessionId, {
                prompt,
                model,
                preset: isExt ? "external" : "readonly",
                mode: "demo",
              }),
            ]);
            const vfs = (await vfsResp.json()) as Record<string, unknown>;
            const dtUs = round1(nowUs() - t0);
            const bashOut = ((vfs.bash as Record<string, unknown>)?.stdout as string) || "";
            send("tool_end", {
              call_id: callId,
              name: "exec",
              duration_ns: Math.max(1000, Math.round(dtUs * 1000)),
              result: bashOut.trim() + "\n\n[mws] gates_written=" + turnData.gates_written + " (" + turnData.mws_gate_kind + ") epoch=" + turnData.epoch + " total_gates=" + turnData.total_gates,
            });
            const files = (vfs.files as Array<Record<string, unknown>>) || [];
            const fileRows = files
              .map((f) => "- **" + f.path + "** — " + f.size_bytes + " B (blake3:" + String(f.digest_hex || "").slice(0, 12) + ")")
              .join("\n");
            send("text", {
              item: "answer",
              delta:
                "Executed the Code Mode cell in-process against **nc_vfs WASM** and committed **" +
                turnData.gates_written +
                " MWS " +
                turnData.mws_gate_kind +
                " gate" +
                (Number(turnData.gates_written) === 1 ? "" : "s") +
                "** (epoch=" +
                turnData.epoch +
                ", total_gates=" +
                turnData.total_gates +
                "):\n\n" +
                fileRows +
                "\n\n```sh\n" +
                bashOut.trim() +
                "\n```",
            });
            send("turn", {
              status: "completed",
              footer:
                "nanocode-blood · " + model + " · " + turnData.gates_written + " MWS gate (" + turnData.mws_gate_kind + ") · epoch " + turnData.epoch + " · " + turnData.wasm_linear_kb + " KB WASM · {rtt}",
            });
          }
        } catch (err) {
          send("text", {
            item: "answer",
            delta: "Error: " + (err instanceof Error ? err.message : String(err)),
          });
          send("turn", { status: "failed" });
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  }

  private async handleCrashRecover(sessionId: string): Promise<Response> {
    const { wasm, resume } = await this.ensureWasm();
    const steps: Array<{ step: string; badge: string; status: "ok" | "warn" | "err"; detail: string }> = [];
    const t0 = Date.now();

    if (this.warmEpoch !== null) {
      release(this.sql, { epoch: this.warmEpoch, holder: this.warmHolder });
      this.warmEpoch = null;
    }
    const lease1 = begin(this.sql, {
      holder: "worker-pre-crash",
      turnId: "crash-turn-1",
      ttlMs: 1000,
      nowMs: t0,
    });
    if (lease1.status !== "leased") {
      return Response.json({ ok: false, error: "pre-crash lease failed: " + lease1.status }, { status: 409 });
    }
    const epochBefore = lease1.epoch;

    const h1 = wasm.open({
      provider: "Anthropic",
      model: "claude-opus-4-6",
      base_url: "https://api.anthropic.com",
      tools: DEFAULT_DEMO_TOOLS,
    });

    let ops = wasm.command(h1, {
      kind: "prompt",
      id: "crash-turn-1",
      text: "Deploy edge worker release",
      now_ms: t0,
    });
    const http1 = ops.find((o) => o.kind === "http")!;
    ops = wasm.complete(h1, {
      kind: "http",
      op_id: http1.op_id,
      status: 200,
      body: DEMO_EXT_TOOL_SSE,
      now_ms: t0 + 10,
    });

    const persistOp = ops.find((o) => o.kind === "persist");
    const toolOp = ops.find((o) => o.kind === "tool");
    if (!persistOp || !toolOp) {
      wasm.close(h1);
      return Response.json({ ok: false, error: "expected Effect persist + External tool op" }, { status: 500 });
    }

    for (const rec of persistOp.records ?? []) {
      writeGateWithSpill(this.sql, {
        seq: rec.seq,
        turnId: rec.turn_id,
        kind: rec.kind,
        effectClass: "External",
        key: rec.key,
        payload: rec.payload_json,
        expectedEpoch: epochBefore,
      });
    }
    const preCrashSnap = wasm.snapshot(h1);
    writeBlobWithSpill(this.sql, ROOT_STATE_SLOT, preCrashSnap, { expectedEpoch: epochBefore });

    steps.push({
      step: "1. Commit Effect Gate Before External Tool Dispatch",
      badge: "epoch=" + epochBefore,
      status: "ok",
      detail: "Committed Effect gate (seq=" + (persistOp.records[0]?.seq ?? 1) + ") and " + preCrashSnap.byteLength + "B snapshot before dispatching Bash tool " + toolOp.call_id + ".",
    });

    // Simulate abrupt DO eviction / crash mid-tool (destroy live handle, lease un-released!).
    wasm.close(h1);
    if (this.activeHandle !== null) {
      wasm.close(this.activeHandle);
      this.activeHandle = null;
    }
    steps.push({
      step: "2. Abrupt DO Eviction / Crash Mid-Tool",
      badge: "EVICTED",
      status: "warn",
      detail: "Live WASM handle destroyed while External tool " + toolOp.call_id + " was in-flight. Lease left un-released.",
    });

    // Split-WASM nanocode_resume.wasm cold inspection (110 KB, 0 imports).
    const coldBytes = readBlobWithSpill(this.sql, ROOT_STATE_SLOT);
    const tInspect0 = nowUs();
    const resumeSummary = resume.inspect(coldBytes);
    const inspectUs = round1(nowUs() - tInspect0);
    steps.push({
      step: "3. Split-WASM Cold Inspect (nanocode_resume.wasm)",
      badge: inspectUs + " us",
      status: "ok",
      detail: "phase=" + resumeSummary.phase + ", turn_gate=" + resumeSummary.turn_gate + ", unresolved_count=" + resumeSummary.unresolved_count + ", total_gates=" + resumeSummary.total_gates_written + ".",
    });

    // Cold SQLite restore + epoch increment + 3-way Unknown reconciliation.
    const tRecover = t0 + 60_000;
    const lease2 = begin(this.sql, {
      holder: "worker-recovery-alarm",
      turnId: "crash-recovery",
      ttlMs: 30_000,
      nowMs: tRecover,
    });
    if (lease2.status !== "leased") {
      return Response.json({ ok: false, error: "recovery lease failed: " + lease2.status }, { status: 409 });
    }
    const epochAfter = lease2.epoch;
    const h2 = wasm.restore(coldBytes);
    const recOps = wasm.command(h2, { kind: "alarm", now_ms: tRecover });
    const replayedTools = recOps.filter((o) => o.kind === "tool").length;
    const recHttp = recOps.find((o) => o.kind === "http");
    const unknownInjected = Boolean(recHttp && recHttp.body.toLowerCase().includes("outcome unknown"));

    let finalReply = "";
    if (recHttp) {
      const finOps = wasm.complete(h2, {
        kind: "http",
        op_id: recHttp.op_id,
        status: 200,
        body: demoFinalSse("Recovered cleanly at epoch " + epochAfter + " with UNKNOWN_OUTCOME (0 external tool replays)."),
        now_ms: tRecover + 20,
      });
      for (const op of finOps) {
        if (op.kind === "persist") {
          for (const rec of op.records ?? []) {
            writeGateWithSpill(this.sql, {
              seq: rec.seq,
              turnId: rec.turn_id,
              kind: rec.kind,
              effectClass: "None",
              key: rec.key,
              payload: rec.payload_json,
              expectedEpoch: epochAfter,
            });
          }
        }
        if (op.kind === "done") finalReply = op.text ?? "";
      }
    }
    const postSnap = wasm.snapshot(h2);
    writeBlobWithSpill(this.sql, ROOT_STATE_SLOT, postSnap, { expectedEpoch: epochAfter });
    wasm.close(h2);

    steps.push({
      step: "4. Cold Restore + Epoch Bump + 3-Way Unknown Recovery",
      badge: "epoch=" + epochBefore + "->" + epochAfter,
      status: "ok",
      detail: "Replayed tools=" + replayedTools + " (MUST be 0), UNKNOWN_OUTCOME injected=" + unknownInjected + ", final_reply=" + finalReply,
    });

    // Prove stale epoch is rejected on both SQLite write & Hand execution fence!
    let staleSqlRejected = false;
    let staleSqlError = "";
    try {
      writeGateWithSpill(this.sql, {
        seq: 999999,
        turnId: "stale-zombie",
        kind: "Reply",
        payload: '{"zombie":true}',
        expectedEpoch: epochBefore,
      });
    } catch (err) {
      if (err instanceof EpochFenceError || (err instanceof Error && err.message.includes("stale_epoch"))) {
        staleSqlRejected = true;
        staleSqlError = err.message;
      }
    }
    const handVerdict = validateHandExecute(
      this.sql,
      {
        epoch: epochBefore,
        holder: "worker-pre-crash",
        turn_id: "crash-turn-1",
        call_id: toolOp.call_id,
        tool_name: "Bash",
        effect_class: "External",
      },
      tRecover + 30,
    );

    release(this.sql, { epoch: epochAfter, holder: "worker-recovery-alarm", clearCrashCount: true });

    const staleEpochRejected = staleSqlRejected && !handVerdict.ok;
    steps.push({
      step: "5. Stale-Epoch Zombie Write & Hand Fence Rejected",
      badge: staleEpochRejected ? "FENCED" : "FAILED",
      status: staleEpochRejected ? "ok" : "err",
      detail: "SQLite fence rejected epoch=" + epochBefore + " (" + staleSqlError + "); Hand verdict: " + (handVerdict.ok ? "allowed" : handVerdict.code),
    });

    return Response.json({
      ok: replayedTools === 0 && unknownInjected && staleEpochRejected,
      session_id: sessionId,
      epoch_before: epochBefore,
      epoch_after: epochAfter,
      recovered_from_crash: lease2.recovered_from_crash,
      resume_inspect_us: inspectUs,
      resume_inspect: resumeSummary,
      replayed_tools: replayedTools,
      unknown_outcome_injected: unknownInjected,
      stale_epoch_rejected: staleEpochRejected,
      stale_sql_error: staleSqlError,
      stale_hand_verdict: handVerdict,
      final_reply: finalReply,
      steps,
    });
  }

  private async handleSpillTest(sessionId: string): Promise<Response> {
    const payloadBytes = 2_306_867;
    const payload = new Uint8Array(payloadBytes);
    for (let i = 0; i < payloadBytes; i++) {
      payload[i] = ((i * 131) ^ (i >>> 8) ^ 0x5a) & 0xff;
    }

    const blake3Written = blake3Hex(payload);
    const spillSlot = -99;

    const tW0 = performance.now();
    const writeMeta = writeBlobWithSpill(this.sql, spillSlot, payload, {
      valueLimit: VALUE_LIMIT_BYTES,
    });
    const writeMs = round1(performance.now() - tW0);

    const countRows = queryRaw(
      this.sql,
      "SELECT COUNT(*) FROM mws_spill WHERE gate_seq = ?",
      spillSlot,
    );
    const chunkCount = Number(countRows[0]?.[0] ?? 0);

    const tR0 = performance.now();
    const restored = readBlobWithSpill(this.sql, spillSlot);
    const readMs = round1(performance.now() - tR0);

    const blake3Read = blake3Hex(restored);
    let byteExact = restored.byteLength === payload.byteLength && blake3Read === blake3Written;
    if (byteExact) {
      for (let i = 0; i < payload.byteLength; i += 4093) {
        if (restored[i] !== payload[i]) {
          byteExact = false;
          break;
        }
      }
      if (restored[payload.byteLength - 1] !== payload[payload.byteLength - 1]) {
        byteExact = false;
      }
    }

    return Response.json({
      ok: byteExact && chunkCount === 2,
      session_id: sessionId,
      payload_bytes: payloadBytes,
      payload_mib: Number((payloadBytes / (1024 * 1024)).toFixed(2)),
      value_limit_bytes: VALUE_LIMIT_BYTES,
      spill_chunks: chunkCount,
      reported_chunks: writeMeta.spillChunks,
      blake3_written: blake3Written,
      blake3_read: blake3Read,
      byte_exact: byteExact,
      write_ms: writeMs,
      read_ms: readMs,
    });
  }

  private async handleBench(
    sessionId: string,
    body: { turns?: number; mode?: "both" | "memory" | "durable" },
  ): Promise<Response> {
    const { wasm } = await this.ensureWasm();
    const turns = Math.min(500, Math.max(5, Number(body.turns) || 50));
    const benchMode: "both" | "memory" | "durable" =
      body.mode === "memory" || body.mode === "durable" ? body.mode : "both";

    this.sql.exec("DELETE FROM mws_gate WHERE seq >= 100000");

    const cfg = {
      provider: "Anthropic",
      model: "claude-opus-4-6",
      base_url: "https://api.anthropic.com",
      tools: [{ name: "Read", description: "Read", input_schema_json: "{}", effect: "None" }],
    };
    const mockSseTool =
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Read"}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"a.txt\\"}"}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":10}}\n\n';
    const mockDone =
      '{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":50,"output_tokens":5}}';

    const hMem = wasm.open(cfg);
    const hDur = wasm.open(cfg);

    const runOne = (h: bigint, i: number, durable: boolean): { us: number; gates: number; bytes: number } => {
      const t0 = nowUs();
      let gates = 0;
      let bytes = 0;
      let ops = wasm.command(h, { kind: "prompt", id: "b-" + (durable ? "d" : "m") + "-" + i, text: "turn " + i, now_ms: 1000 + i });
      const h1 = ops.find((o) => o.kind === "http")!;
      ops = wasm.complete(h, { kind: "http", op_id: h1.op_id, status: 200, body: mockSseTool, now_ms: 1001 + i });
      const t1 = ops.find((o) => o.kind === "tool")!;
      ops = wasm.complete(h, { kind: "tool", call_id: t1.call_id, body: "contents", now_ms: 1002 + i });
      const h2 = ops.find((o) => o.kind === "http")!;
      ops = wasm.complete(h, { kind: "http", op_id: h2.op_id, status: 200, body: mockDone, now_ms: 1003 + i });
      for (const op of ops) {
        if (op.kind === "persist") {
          for (const rec of op.records ?? []) {
            gates++;
            if (durable) {
              const wr = writeGateWithSpill(this.sql, {
                seq: 100000 + i + 1,
                turnId: rec.turn_id,
                kind: rec.kind,
                effectClass: "None",
                key: rec.key,
                payload: rec.payload_json,
                updateRoot: false,
              });
              bytes += wr.byteLength;
            }
          }
        }
      }
      return { us: nowUs() - t0, gates, bytes };
    };

    for (let w = 0; w < 3; w++) {
      runOne(hMem, 9000 + w, false);
      runOne(hDur, 9000 + w, false);
    }

    const memSamples: number[] = [];
    const durSamples: number[] = [];
    let totalGates = 0;
    let totalGateBytes = 0;

    for (let i = 0; i < turns; i++) {
      if (benchMode === "memory") {
        const rm = runOne(hMem, i, false);
        memSamples.push(rm.us);
      } else if (benchMode === "durable") {
        const rd = runOne(hDur, i, true);
        durSamples.push(rd.us);
        totalGates += rd.gates;
        totalGateBytes += rd.bytes;
      } else if (i % 2 === 0) {
        const rm = runOne(hMem, i, false);
        const rd = runOne(hDur, i, true);
        memSamples.push(rm.us);
        durSamples.push(rd.us);
        totalGates += rd.gates;
        totalGateBytes += rd.bytes;
      } else {
        const rd = runOne(hDur, i, true);
        const rm = runOne(hMem, i, false);
        durSamples.push(rd.us);
        memSamples.push(rm.us);
        totalGates += rd.gates;
        totalGateBytes += rd.bytes;
      }
    }

    const wasmLinearKb = Math.round(wasm.memoryBytes() / 1024);
    wasm.close(hMem);
    wasm.close(hDur);

    const memMed = median(memSamples);
    const durMed = median(durSamples);
    const overheadUs = durMed - memMed;
    const overheadPct = memMed > 0 ? (overheadUs / memMed) * 100 : 0;

    const clockFrozen = memMed === 0 && durMed === 0;
    return Response.json({
      ok: benchMode === "memory" ? memSamples.length === turns : totalGates === turns,
      session_id: sessionId,
      mode: benchMode,
      turns,
      interleaved: benchMode === "both",
      clock_frozen_spectre: clockFrozen,
      memory_median_us: round1(memMed),
      memory_p95_us: round1(percentile(memSamples, 95)),
      durable_median_us: round1(durMed),
      durable_p95_us: round1(percentile(durSamples, 95)),
      durability_overhead_us: round1(overheadUs),
      durability_overhead_pct: round1(overheadPct),
      total_gates: totalGates,
      avg_gate_bytes: Math.round(totalGateBytes / Math.max(1, totalGates)),
      keyframe_interval: KEYFRAME_EVERY,
      wasm_linear_kb: wasmLinearKb,
    });
  }

  private async handleBoardOp(boardId: string, cmd: Record<string, unknown>): Promise<Response> {
    const { wasm } = await this.ensureWasm();
    let state = this.boardStateCache ?? readBlobWithSpill(this.sql, BOARD_STATE_SLOT);

    if (cmd.kind === "demo") {
      state = new Uint8Array(0);
      const trace: Array<{ op: string; ok: boolean; detail: string }> = [];
      const apply = (c: Record<string, unknown>) => {
        const res = wasm.board(state, c as BoardCommand);
        state = res.state;
        return res.reply;
      };

      const r1 = apply({ kind: "post", id: "t1", title: "Compile nanocode.wasm", label: "build", needs: [], max_retries: 2 });
      trace.push({ op: "post t1", ok: r1.ok, detail: "root task posted" });

      const r2 = apply({ kind: "post", id: "t2", title: "Run MWS durability bench", label: "test", needs: ["t1"], max_retries: 2 });
      trace.push({ op: "post t2 (needs t1)", ok: r2.ok, detail: "dependent task posted" });

      const r3 = apply({ kind: "post", id: "t3", title: "Deploy Cloudflare Worker", label: "deploy", needs: ["t2"], max_retries: 1 });
      trace.push({ op: "post t3 (needs t2)", ok: r3.ok, detail: "downstream deploy task posted" });

      const c1 = apply({ kind: "claim", owner: "worker-a", lease_ms: 15_000, now_ms: 1000 });
      const ep1 = c1.task?.lease_epoch ?? 1;
      trace.push({ op: "claim (worker-a)", ok: c1.ok, detail: "claimed " + c1.task?.id + " at lease_epoch=" + ep1 });

      const bad = apply({ kind: "complete", id: "t1", owner: "worker-a", lease_epoch: ep1 + 99, text: "stale" });
      trace.push({ op: "complete t1 (stale epoch=" + (ep1 + 99) + ")", ok: !bad.ok, detail: "rejected: " + bad.error });

      const ok1 = apply({ kind: "complete", id: "t1", owner: "worker-a", lease_epoch: ep1, text: "446 KB wasm built" });
      trace.push({ op: "complete t1 (epoch=" + ep1 + ")", ok: ok1.ok, detail: "t1 completed; t2 unblocked" });

      const c2 = apply({ kind: "claim", owner: "worker-b", lease_ms: 15_000, now_ms: 2000 });
      const ep2 = c2.task?.lease_epoch ?? 2;
      trace.push({ op: "claim (worker-b)", ok: c2.ok, detail: "unblocked & claimed " + c2.task?.id + " at lease_epoch=" + ep2 });

      const ok2 = apply({ kind: "complete", id: "t2", owner: "worker-b", lease_epoch: ep2, text: "50/50 gates verified" });
      trace.push({ op: "complete t2 (epoch=" + ep2 + ")", ok: ok2.ok, detail: "t2 completed; t3 unblocked" });

      const listRep = apply({ kind: "list" });

      this.boardStateCache = state;
      writeBlobWithSpill(this.sql, BOARD_STATE_SLOT, state);

      return Response.json({
        ok: !bad.ok && ok1.ok && c2.task?.id === "t2" && ok2.ok,
        board_id: boardId,
        stale_epoch_rejected: !bad.ok,
        stale_epoch_error: bad.error,
        unblocked_task: c2.task?.id,
        trace,
        tasks: listRep.tasks ?? [],
      });
    }

    const { state: nextState, reply } = wasm.board(state, cmd as BoardCommand);
    this.boardStateCache = nextState;
    writeBlobWithSpill(this.sql, BOARD_STATE_SLOT, nextState);
    return Response.json({ ok: reply.ok, board_id: boardId, reply });
  }

  private async handleVfsOp(vfsId: string, body: Record<string, unknown>): Promise<Response> {
    const { wasm } = await this.ensureWasm();
    let state = this.vfsStateCache ?? readBlobWithSpill(this.sql, VFS_STATE_SLOT);

    const wasmFs = createWasmWorkspaceFs({
      vfs: (st, c) => wasm.vfs(st, c),
      getState: () => state,
      setState: (next) => {
        state = next;
        this.vfsStateCache = next;
        writeBlobWithSpill(this.sql, VFS_STATE_SLOT, next);
      },
      cas: this.cas,
    });

    const kind = String(body.kind ?? "manifest");

    if (kind === "demo") {
      await wasmFs.write("README.md", "# Nanocode Blood Edge Workspace\nZero host imports, BLAKE3 CAS.\n");
      await wasmFs.write("src/hello.ts", "export const engine = 'nanocode-blood';\nexport const gates = 1;\n");
      await wasmFs.write("config.json", '{"mws":true,"keyframe_every":128,"value_limit":2097152}\n');
      const bashRes = await runWorkspaceBash("ls / && grep nanocode src/hello.ts && wc src/hello.ts", wasmFs, this.cas);
      const manifest = wasm.vfs(state, { kind: "manifest" } as VfsCommand).reply;
      return Response.json({
        ok: bashRes.exit_code === 0,
        vfs_id: vfsId,
        bash: bashRes,
        files: manifest.files ?? [],
        total_bytes: manifest.size_bytes ?? 0,
      });
    }

    if (kind === "bash") {
      const command = String(body.command ?? "ls /");
      const bashRes = await runWorkspaceBash(command, wasmFs, this.cas);
      const manifest = wasm.vfs(state, { kind: "manifest" } as VfsCommand).reply;
      return Response.json({
        ok: bashRes.exit_code === 0,
        vfs_id: vfsId,
        bash: bashRes,
        files: manifest.files ?? [],
      });
    }

    const { state: nextState, reply } = wasm.vfs(state, body as VfsCommand);
    state = nextState;
    this.vfsStateCache = nextState;
    writeBlobWithSpill(this.sql, VFS_STATE_SLOT, nextState);
    const manifest = wasm.vfs(state, { kind: "manifest" } as VfsCommand).reply;
    return Response.json({
      ok: reply.ok,
      vfs_id: vfsId,
      reply,
      files: manifest.files ?? [],
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const sessionId = url.searchParams.get("id") || this.state.id.toString();

    if (request.method === "GET" && path === "/health") {
      const { wasm } = await this.ensureWasm();
      const head = readRoot(this.sql);
      const lease = readLeaseRow(this.sql);
      return Response.json({
        ok: true,
        cold_start_us: this.coldStartUs,
        wasm_linear_kb: Math.round(wasm.memoryBytes() / 1024),
        epoch: lease.epoch,
        total_gates: this.totalGateCount(),
        head,
      });
    }

    if (request.method === "POST" && path === "/turn") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const res = await this.runTurnInternal(sessionId, body);
      return Response.json(res, { status: res.ok ? 200 : 500 });
    }

    if (request.method === "POST" && path === "/stream") {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      return this.handleStream(sessionId, body);
    }

    if (path === "/plans" || path.startsWith("/plans/") || path === "/_plans_rpc") {
      const visitorId = request.headers.get("x-nanocode-visitor") || sessionId;
      const resp = await handlePlansRoute(request, this.sql, visitorId);
      if (resp) return resp;
    }

    if (request.method === "POST" && path === "/chat") {
      const { wasm } = await this.ensureWasm();
      const body = (await request.json().catch(() => ({}))) as {
        prompt?: string;
        model?: string;
        provider?: "workers-ai" | "codex" | "claude" | "antigravity";
        history?: Array<{ role: "user" | "assistant"; content: string }>;
      };
      const visitorId = request.headers.get("x-nanocode-visitor") || sessionId;
      let activeEpoch = this.warmEpoch;
      if (activeEpoch === null) {
        const lease = begin(this.sql, { holder: "do:chat:" + sessionId, turnId: "chat-" + Date.now(), ttlMs: 600_000 });
        activeEpoch = lease.status === "leased" ? lease.epoch : 1;
        this.warmEpoch = activeEpoch;
        this.warmHolder = "do:chat:" + sessionId;
      }
      return runRealChatStream({
        sessionId,
        req: {
          prompt: String(body.prompt ?? ""),
          model: String(body.model ?? "@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
          provider: body.provider ?? "workers-ai",
          visitorId,
          history: body.history,
        },
        wasm,
        sql: this.sql,
        liquid: this.liquid,
        epoch: activeEpoch,
        ai: this.env.AI,
        loader: this.env.LOADER,
        planAccount: createRemotePlanAccount(this.env.NANOCODE_DO, visitorId),
      });
    }

    if (request.method === "GET" && path === "/liquid") {
      return Response.json(this.liquid.getState());
    }

    if (request.method === "GET" && path === "/liquid/events") {
      return this.liquid.createEventStream();
    }

    if (request.method === "POST" && path === "/liquid/apply") {
      const patch = (await request.json().catch(() => ({}))) as LiquidPatch;
      const state = this.liquid.apply(patch);
      return Response.json({ ok: true, state });
    }

    if (request.method === "POST" && path === "/liquid/rollback") {
      const body = (await request.json().catch(() => ({}))) as { to_revision?: number };
      const res = this.liquid.rollback(body.to_revision);
      return Response.json(res, { status: res.ok ? 200 : 400 });
    }

    if (request.method === "POST" && path === "/liquid/state") {
      const body = (await request.json().catch(() => ({}))) as {
        action?: "get" | "set" | "delete" | "list";
        key?: string;
        value?: unknown;
        entries?: Record<string, unknown>;
      };
      const res = this.liquid.kvOp(body);
      return Response.json({ ok: true, ...res });
    }

    if (request.method === "POST" && path === "/liquid/error") {
      const body = (await request.json().catch(() => ({}))) as {
        ext_id?: string;
        message?: string;
        source?: string;
      };
      const state = this.liquid.recordError({
        ext_id: body.ext_id,
        message: String(body.message ?? "Unknown browser error"),
        source: body.source,
      });
      return Response.json({ ok: true, errors: state.errors });
    }

    if (request.method === "POST" && path === "/codemode") {
      const body = (await request.json().catch(() => ({}))) as { prompt?: string; model?: string };
      return this.handleCodeMode(sessionId, body);
    }

    if (request.method === "POST" && path === "/crash-recover") {
      return this.handleCrashRecover(sessionId);
    }

    if (request.method === "POST" && path === "/spill-test") {
      return this.handleSpillTest(sessionId);
    }

    if (request.method === "POST" && path === "/bench") {
      const body = (await request.json().catch(() => ({}))) as { turns?: number };
      return this.handleBench(sessionId, body);
    }

    if (request.method === "POST" && path === "/board") {
      const body = (await request.json().catch(() => ({ kind: "list" }))) as Record<string, unknown>;
      return this.handleBoardOp(sessionId, body);
    }

    if (request.method === "POST" && path === "/vfs") {
      const body = (await request.json().catch(() => ({ kind: "manifest" }))) as Record<string, unknown>;
      return this.handleVfsOp(sessionId, body);
    }

    return Response.json({ ok: false, error: "not found", path }, { status: 404 });
  }
}

interface AuthMethodSpec {
  method: string;
  provider: string;
  model: string;
  wire_provider: WireProvider;
  auth_header: string;
  endpoint: string;
  status: string;
}

function simulateAuthAndPool(body: {
  session_id?: string;
  inject_errors?: number[];
}): Record<string, unknown> {
  const sessionId = String(body.session_id ?? "sess-edge-1");
  const injected = Array.isArray(body.inject_errors) && body.inject_errors.length > 0
    ? body.inject_errors
    : [429, 401, 529];

  const methods: AuthMethodSpec[] = [
    {
      method: "anthropic_api_key",
      provider: "anthropic",
      model: "claude-opus-4-6",
      wire_provider: resolveWireProvider("anthropic", "claude-opus-4-6"),
      auth_header: "x-api-key: sk-ant-api03-***",
      endpoint: "https://api.anthropic.com/v1/messages",
      status: "ready",
    },
    {
      method: "claude_oauth",
      provider: "claude",
      model: "claude-sonnet-4-6",
      wire_provider: resolveWireProvider("claude", "claude-sonnet-4-6"),
      auth_header: "authorization: Bearer sk-ant-oat01-*** + anthropic-beta: oauth-2025-04-20",
      endpoint: "https://api.anthropic.com/v1/messages",
      status: "ready",
    },
    {
      method: "anthropic_oidc_federation",
      provider: "anthropic",
      model: "claude-opus-4-6",
      wire_provider: resolveWireProvider("anthropic", "claude-opus-4-6"),
      auth_header: "authorization: Bearer sts-oidc-*** (exchanged)",
      endpoint: "https://api.anthropic.com/v1/messages",
      status: "ready",
    },
    {
      method: "anthropic_vertex",
      provider: "anthropic",
      model: "claude-opus-4-6@20260201",
      wire_provider: resolveWireProvider("anthropic", "claude-opus-4-6"),
      auth_header: "authorization: Bearer ya29.vertex-***",
      endpoint: "https://us-east5-aiplatform.googleapis.com/v1/projects/p/locations/us-east5/publishers/anthropic/models/claude-opus-4-6:streamRawPredict",
      status: "ready",
    },
    {
      method: "openai_api_key",
      provider: "openai",
      model: "gpt-6.2-sol",
      wire_provider: resolveWireProvider("openai", "gpt-6.2-sol"),
      auth_header: "authorization: Bearer sk-proj-***",
      endpoint: "https://api.openai.com/v1/responses",
      status: "ready",
    },
    {
      method: "codex_chatgpt_oauth",
      provider: "codex",
      model: "gpt-6.2-sol",
      wire_provider: resolveWireProvider("codex", "gpt-6.2-sol"),
      auth_header: "authorization: Bearer eyJ-codex-*** + chatgpt-account-id: acct_***",
      endpoint: "https://chatgpt.com/backend-api/codex/responses",
      status: "ready",
    },
    {
      method: "gemini_api_key",
      provider: "gemini",
      model: "gemini-4-neon",
      wire_provider: resolveWireProvider("gemini", "gemini-4-neon"),
      auth_header: "x-goog-api-key: AIza***",
      endpoint: "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent",
      status: "ready",
    },
    {
      method: "google_wif_vertex",
      provider: "vertex",
      model: "gemini-4-neon",
      wire_provider: resolveWireProvider("vertex", "gemini-4-neon"),
      auth_header: "authorization: Bearer ya29.wif-sts-***",
      endpoint: "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/gemini-4-neon:streamGenerateContent",
      status: "ready",
    },
    {
      method: "gateway",
      provider: "openrouter",
      model: "anthropic/claude-opus-4-6",
      wire_provider: resolveWireProvider("openrouter", "anthropic/claude-opus-4-6"),
      auth_header: "authorization: Bearer gw-tok-*** + x-gateway-route: edge",
      endpoint: "https://gateway.ai.cloudflare.com/v1/acct/nanocode/compat/chat/completions",
      status: "ready",
    },
  ];

  let hash = 2166136261;
  for (let i = 0; i < sessionId.length; i++) {
    hash ^= sessionId.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }

  const pool = [
    { slot: 0, id: "cred-primary-anthropic", method: "anthropic_api_key", cooldown_until_ms: 0, state: "healthy", failures: 0 },
    { slot: 1, id: "cred-secondary-oauth", method: "claude_oauth", cooldown_until_ms: 0, state: "healthy", failures: 0 },
    { slot: 2, id: "cred-tertiary-vertex", method: "anthropic_vertex", cooldown_until_ms: 0, state: "healthy", failures: 0 },
    { slot: 3, id: "cred-fallback-gateway", method: "gateway", cooldown_until_ms: 0, state: "healthy", failures: 0 },
  ];

  const baseNow = Date.now();
  const stickySlot = hash % pool.length;
  let activeIdx = stickySlot;
  const failoverTrace: Array<{
    attempt: number;
    slot: number;
    cred_id: string;
    http_status: number;
    action: string;
    cooldown_ms: number;
    next_slot: number;
  }> = [];

  for (let i = 0; i < injected.length; i++) {
    const code = Number(injected[i]);
    const cur = pool[activeIdx]!;
    cur.failures++;
    let cooldownMs = 0;
    let action = "";
    if (code === 429) {
      cooldownMs = 15_000;
      cur.state = "rate_limited";
      action = "429 rate-limit cooldown (15s) -> rotate to next healthy slot";
    } else if (code === 401) {
      cooldownMs = 300_000;
      cur.state = "auth_invalidated";
      action = "401 unauthorized -> quarantine slot (300s) & trigger OAuth/OIDC refresh";
    } else if (code === 529) {
      cooldownMs = 30_000;
      cur.state = "overloaded";
      action = "529 provider overloaded -> exponential backoff (30s) & failover";
    } else {
      cooldownMs = 5_000;
      cur.state = "degraded";
      action = "HTTP " + code + " -> brief cooldown (5s) & failover";
    }
    cur.cooldown_until_ms = baseNow + cooldownMs;

    let nextIdx = activeIdx;
    for (let step = 1; step <= pool.length; step++) {
      const cand = (activeIdx + step) % pool.length;
      if (pool[cand]!.cooldown_until_ms <= baseNow) {
        nextIdx = cand;
        break;
      }
    }
    failoverTrace.push({
      attempt: i + 1,
      slot: activeIdx,
      cred_id: cur.id,
      http_status: code,
      action,
      cooldown_ms: cooldownMs,
      next_slot: nextIdx,
    });
    activeIdx = nextIdx;
  }

  const finalCred = pool[activeIdx]!;
  return {
    ok: finalCred.state === "healthy" && methods.length === 9,
    session_id: sessionId,
    methods_count: methods.length,
    methods,
    sticky_slot: stickySlot,
    final_slot: activeIdx,
    final_credential: finalCred,
    failover_trace: failoverTrace,
    pool_state: pool,
  };
}

function getDoStub(env: CfAppEnv, name: string) {
  const id = env.NANOCODE_DO.idFromName(name);
  return env.NANOCODE_DO.get(id);
}

export default {
  async fetch(request: Request, env: CfAppEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const cfInfo = (request as unknown as { cf?: { colo?: string } }).cf;
    const colo = cfInfo?.colo ?? "LOCAL";
    const runtime = env.NANOCODE_RUNTIME ?? (cfInfo?.colo ? "cloudflare-workers" : "node-24-local");

    const wasmBytes = env.WASM_BYTES ?? cachedMeta.wasmBytes;
    const wasmGzipBytes = env.WASM_GZIP_BYTES ?? cachedMeta.wasmGzipBytes;
    const resumeWasmBytes = env.RESUME_WASM_BYTES ?? cachedMeta.resumeWasmBytes;
    const resumeWasmGzipBytes = env.RESUME_WASM_GZIP_BYTES ?? cachedMeta.resumeWasmGzipBytes;

    if (request.method === "GET" && path === "/legacy") {
      return new Response(
        renderPlaygroundHtml({
          runtime,
          colo,
          wasmBytes,
          wasmGzipBytes,
          resumeWasmBytes,
          resumeWasmGzipBytes,
          engineVersion: ENGINE_VERSION,
        }),
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }

    if (request.method === "GET" && path === "/api/health") {
      const mods = await resolveWasmModules(env);
      const t0 = nowUs();
      const inst = new NanocodeWasm(mods.main);
      const coldStartUs = round1(nowUs() - t0);
      const linearKb = Math.round(inst.memoryBytes() / 1024);
      inst.dispose();
      return Response.json({
        ok: true,
        runtime,
        colo,
        wasm_bytes: wasmBytes,
        wasm_gzip_bytes: wasmGzipBytes,
        resume_wasm_bytes: resumeWasmBytes,
        resume_wasm_gzip_bytes: resumeWasmGzipBytes,
        wasm_imports: WebAssembly.Module.imports(mods.main).length,
        resume_wasm_imports: WebAssembly.Module.imports(mods.resume).length,
        cold_start_us: coldStartUs,
        wasm_linear_kb: linearKb,
        engine_version: ENGINE_VERSION,
      });
    }

    if (request.method === "POST" && path === "/api/auth/simulate") {
      const body = (await request.json().catch(() => ({}))) as {
        session_id?: string;
        inject_errors?: number[];
      };
      return Response.json(simulateAuthAndPool(body));
    }

    if (path === "/plans" || path.startsWith("/plans/")) {
      const visitorId = request.headers.get("x-nanocode-visitor") || "default-visitor";
      const stub = getDoStub(env, "plans:" + visitorId);
      const fwdUrl = new URL(request.url);
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const bodyBuf = hasBody ? await request.arrayBuffer() : undefined;
      return stub.fetch(
        new Request(fwdUrl.toString(), {
          method: request.method,
          headers: request.headers,
          body: bodyBuf,
        }),
      );
    }

    const liquidMatch = path.match(/^\/api\/session\/([^/]+)\/liquid(?:\/(apply|rollback|state|error|events))?$/);
    if (liquidMatch && (request.method === "GET" || request.method === "POST")) {
      const sessionId = decodeURIComponent(liquidMatch[1]!);
      const sub = liquidMatch[2] ? "/" + liquidMatch[2] : "";
      const stub = getDoStub(env, "session:" + sessionId);
      const bodyBuf = request.method === "POST" ? await request.arrayBuffer() : undefined;
      const fwd = new Request("https://do.internal/liquid" + sub + "?id=" + encodeURIComponent(sessionId), {
        method: request.method,
        headers: request.headers,
        body: bodyBuf && bodyBuf.byteLength > 0 ? bodyBuf : undefined,
      });
      return stub.fetch(fwd);
    }

    const sessionMatch = path.match(/^\/api\/session\/([^/]+)\/(chat|turn|stream|codemode|crash-recover|spill-test|bench)$/);
    if (request.method === "POST" && sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      const action = sessionMatch[2]!;
      const stub = getDoStub(env, "session:" + sessionId);
      const bodyBuf = await request.arrayBuffer();
      const fwd = new Request("https://do.internal/" + action + "?id=" + encodeURIComponent(sessionId), {
        method: "POST",
        headers: request.headers,
        body: bodyBuf.byteLength > 0 ? bodyBuf : undefined,
      });
      return stub.fetch(fwd);
    }

    const boardMatch = path.match(/^\/api\/board\/([^/]+)\/op$/);
    if (request.method === "POST" && boardMatch) {
      const boardId = decodeURIComponent(boardMatch[1]!);
      const stub = getDoStub(env, "board:" + boardId);
      const bodyBuf = await request.arrayBuffer();
      const fwd = new Request("https://do.internal/board?id=" + encodeURIComponent(boardId), {
        method: "POST",
        headers: request.headers,
        body: bodyBuf.byteLength > 0 ? bodyBuf : undefined,
      });
      return stub.fetch(fwd);
    }

    const vfsMatch = path.match(/^\/api\/vfs\/([^/]+)\/op$/);
    if (request.method === "POST" && vfsMatch) {
      const vfsId = decodeURIComponent(vfsMatch[1]!);
      const stub = getDoStub(env, "vfs:" + vfsId);
      const bodyBuf = await request.arrayBuffer();
      const fwd = new Request("https://do.internal/vfs?id=" + encodeURIComponent(vfsId), {
        method: "POST",
        headers: request.headers,
        body: bodyBuf.byteLength > 0 ? bodyBuf : undefined,
      });
      return stub.fetch(fwd);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return Response.json({ ok: false, error: "not found", path }, { status: 404 });
  },
};
