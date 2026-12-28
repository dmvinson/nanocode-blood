// Thin Cloudflare Workers Durable Object host over freestanding Blood nanocode.wasm
// and optional nanocode_resume.wasm. Composes Sql, Cas, Lease, LoaderCells, and NanocodeWasm.
// - GET /turn/:id: 0-WASM stored TurnReport readback from mws_report
// - GET /status: lightweight Resume WASM inspection + root/lease metadata
// - POST /turn: epoch-fenced MWS turn execution with pending queue & idempotent report replay
// - POST /board & POST /vfs: pure sans-IO Board DAG & Workspace VFS endpoints
// - alarm(): queued turn draining & crash recovery (never replays uncertain External tools)

import { DurableObject } from "cloudflare:workers";

import type {
  BlobStore,
  BoardCommand,
  BoardReply,
  EffectClass,
  EngineConfig,
  HostOp,
  HostTool,
  HostToolResult,
  Provider,
  ResumeSummary,
  SqlHost,
  SqlValue,
  ToolDef,
  TurnReport,
  VfsCommand,
  VfsReply,
} from "../ts/Contracts.ts";
import { defaultBaseUrl, resolveWireProvider } from "../ts/Contracts.ts";
import {
  NanocodeResumeWasm,
  NanocodeWasm,
  decodeDriveWire,
  runHostLoop,
} from "../ts/index.ts";
import type { R2BucketLike } from "./Cas.ts";
import { memoryCas, r2Cas } from "./Cas.ts";
import type { PendingTurn } from "./Lease.ts";
import {
  assertFence,
  begin,
  drainPendingTurn,
  enqueuePendingTurn,
  markDeleted,
  readLeaseRow,
  release,
  validateHandExecute,
} from "./Lease.ts";
import type { WorkerLoaderLike, WorkspaceFsLike } from "./LoaderCells.ts";
import {
  createMemoryWorkspaceFs,
  createWasmWorkspaceFs,
  runCodeModeCell,
} from "./LoaderCells.ts";
import {
  BOARD_STATE_SLOT,
  ROOT_STATE_SLOT,
  VFS_STATE_SLOT,
  VALUE_LIMIT_BYTES,
  initMwsSchema,
  listGateMeta,
  readBlobWithSpill,
  readReport,
  readRoot,
  storeReport,
  writeBlobWithSpill,
  writeGateWithSpill,
} from "./Sql.ts";

export { decodeDriveWire };
export type { HostOp, TurnReport, BoardCommand, BoardReply, VfsCommand, VfsReply };

export interface NanocodeEnv {
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  NANOCODE_PROVIDER?: Provider;
  NANOCODE_MODEL?: string;
  NANOCODE_BASE_URL?: string;
  NANOCODE_SYSTEM_PROMPT?: string;
  NANOCODE_CAS_PREFIX?: string;
  CAS_BUCKET?: R2BucketLike;
  LOADER?: WorkerLoaderLike;
}

export interface TurnRequestBody {
  text: string;
  id?: string;
  turn_id?: string;
  prompt_id?: string;
  provider?: Provider;
  model?: string;
  base_url?: string;
  system_prompt?: string;
  code_mode?: boolean;
  tools?: ToolDef[];
  reuse_epoch?: number;
  ttl_ms?: number;
  metadata?: Record<string, unknown>;
}

export abstract class NanocodeDO<E extends NanocodeEnv = NanocodeEnv> extends DurableObject<E> {
  protected readonly sql: SqlHost;
  protected readonly cas: BlobStore;
  protected readonly cellKv: Map<string, unknown>;
  private readonly wasmModule: WebAssembly.Module;
  private readonly resumeWasmModule: WebAssembly.Module | undefined;
  private wasmInstance: NanocodeWasm | null;
  private resumeWasmInstance: NanocodeResumeWasm | null;
  private stateCache: Uint8Array | null;
  private boardStateCache: Uint8Array | null;
  private vfsStateCache: Uint8Array | null;

  constructor(
    ctx: DurableObjectState,
    env: E,
    wasmModule: WebAssembly.Module,
    resumeWasmModule?: WebAssembly.Module,
  ) {
    super(ctx, env);
    this.wasmModule = wasmModule;
    this.resumeWasmModule = resumeWasmModule;
    this.wasmInstance = null;
    this.resumeWasmInstance = null;
    this.stateCache = null;
    this.boardStateCache = null;
    this.vfsStateCache = null;
    this.cellKv = new Map<string, unknown>();

    this.sql = {
      exec: <T extends Record<string, SqlValue> = Record<string, SqlValue>>(
        query: string,
        ...bindings: SqlValue[]
      ) => this.ctx.storage.sql.exec<T>(query, ...bindings),
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
    };

    this.cas = env.CAS_BUCKET
      ? r2Cas(env.CAS_BUCKET, { prefix: env.NANOCODE_CAS_PREFIX })
      : memoryCas({ prefix: env.NANOCODE_CAS_PREFIX });

    initMwsSchema(this.sql);
  }

  /** Lazily instantiates the full engine WASM only when a turn, board, vfs, or recovery needs it. */
  protected getWasm(): NanocodeWasm {
    if (!this.wasmInstance) {
      this.wasmInstance = new NanocodeWasm(this.wasmModule);
    }
    return this.wasmInstance;
  }

  /** Lazily instantiates the compact resume WASM for GET /status and lightweight inspection. */
  protected getResumeWasm(): NanocodeResumeWasm | null {
    if (!this.resumeWasmModule) return null;
    if (!this.resumeWasmInstance) {
      this.resumeWasmInstance = new NanocodeResumeWasm(this.resumeWasmModule);
    }
    return this.resumeWasmInstance;
  }

  /** Override in subclasses to provide host tools to non-Code-Mode and Code-Mode turns. */
  protected getHostTools(): HostTool[] {
    return [];
  }

  /** Override in subclasses to handle custom non-Code-Mode tools. */
  protected async runTool(
    name: string,
    inputJson: string,
    _isCodeMode: boolean,
    _op?: HostOp,
  ): Promise<HostToolResult> {
    const tool = this.getHostTools().find((t) => t.name === name);
    if (tool && typeof tool.execute === "function") {
      let parsed: unknown = inputJson;
      try {
        parsed = inputJson ? JSON.parse(inputJson) : {};
      } catch {
        parsed = inputJson;
      }
      return tool.execute(parsed, { callId: _op?.call_id ?? crypto.randomUUID() });
    }
    return { body: `tool "${name}" not configured on host`, isError: true };
  }

  private loadEngineState(): Uint8Array {
    if (this.stateCache) return this.stateCache;
    this.stateCache = readBlobWithSpill(this.sql, ROOT_STATE_SLOT);
    return this.stateCache;
  }

  private loadBoardState(): Uint8Array {
    if (this.boardStateCache) return this.boardStateCache;
    this.boardStateCache = readBlobWithSpill(this.sql, BOARD_STATE_SLOT);
    return this.boardStateCache;
  }

  private loadVfsState(): Uint8Array {
    if (this.vfsStateCache) return this.vfsStateCache;
    this.vfsStateCache = readBlobWithSpill(this.sql, VFS_STATE_SLOT);
    return this.vfsStateCache;
  }

  private createWorkspaceFs(): WorkspaceFsLike {
    const wasm = this.getWasm();
    if (typeof wasm.ex.nc_vfs === "function") {
      return createWasmWorkspaceFs({
        vfs: (state, cmd) => wasm.vfs(state, cmd),
        getState: () => this.loadVfsState(),
        setState: (next) => {
          this.vfsStateCache = next;
          writeBlobWithSpill(this.sql, VFS_STATE_SLOT, next);
        },
        cas: this.cas,
      });
    }
    return createMemoryWorkspaceFs(this.cas);
  }

  private buildEngineConfig(req: Partial<TurnRequestBody> = {}): Partial<EngineConfig> {
    const rawProvider = req.provider ?? this.env.NANOCODE_PROVIDER ?? "Anthropic";
    const model = req.model ?? this.env.NANOCODE_MODEL ?? "claude-opus-4-6";
    const provider = resolveWireProvider(rawProvider, model);
    const baseUrl = req.base_url ?? this.env.NANOCODE_BASE_URL ?? defaultBaseUrl(provider);
    const hostToolDefs: ToolDef[] =
      req.tools ??
      this.getHostTools().map((t) => ({
        name: t.name,
        description: t.description,
        input_schema_json:
          t.input_schema_json ??
          (t.input_schema ? JSON.stringify(t.input_schema) : '{"type":"object","properties":{}}'),
        effect_class: t.effect_class,
      }));
    return {
      provider,
      model,
      base_url: baseUrl,
      system_prompt: req.system_prompt ?? this.env.NANOCODE_SYSTEM_PROMPT ?? "",
      tools: hostToolDefs,
      code_mode: req.code_mode ?? !!this.env.LOADER,
    };
  }

  // Hot WASM Engine handle held only while a turn is active (0 per-step repack, 0 idle heap).
  private activeHandle: bigint | null = null;

  private ensureHotHandle(config?: Partial<EngineConfig>): bigint {
    if (this.activeHandle !== null) return this.activeHandle;
    const wasm = this.getWasm();
    const saved = this.loadEngineState();
    this.activeHandle = saved.byteLength > 0 ? wasm.restore(saved) : wasm.open(config ?? this.buildEngineConfig());
    return this.activeHandle;
  }

  private releaseHotHandle(): void {
    if (this.activeHandle !== null) {
      this.getWasm().close(this.activeHandle);
      this.activeHandle = null;
    }
  }

  private snapshotHotHandle(): Uint8Array {
    if (this.activeHandle !== null) {
      this.stateCache = this.getWasm().snapshot(this.activeHandle);
    }
    return this.loadEngineState();
  }

  private driveStateful(envelope: Record<string, unknown>): HostOp[] {
    const wasm = this.getWasm();
    const h = this.ensureHotHandle(envelope.config as Partial<EngineConfig> | undefined);
    if (envelope.mode === "command" && envelope.command) {
      return wasm.command(h, envelope.command as Record<string, unknown>);
    }
    if (envelope.mode === "complete" && envelope.completion) {
      return wasm.complete(h, envelope.completion as Record<string, unknown>);
    }
    return wasm.poll(h);
  }

  private async executeProviderHttp(op: HostOp) {
    const headers = new Headers();
    for (const h of op.headers ?? []) {
      headers.set(h.name, h.value);
    }
    let url = op.url;
    if (url.includes("/messages") && this.env.ANTHROPIC_API_KEY && !headers.has("x-api-key")) {
      headers.set("x-api-key", this.env.ANTHROPIC_API_KEY);
    } else if (
      (url.includes("/responses") || url.includes("/chat/completions")) &&
      this.env.OPENAI_API_KEY &&
      !headers.has("authorization")
    ) {
      headers.set("authorization", `Bearer ${this.env.OPENAI_API_KEY}`);
    } else if (url.includes("generativelanguage.googleapis.com") && this.env.GEMINI_API_KEY) {
      if (!headers.has("x-goog-api-key")) {
        headers.set("x-goog-api-key", this.env.GEMINI_API_KEY);
      }
    } else if (this.env.ANTHROPIC_API_KEY && !headers.has("x-api-key") && !headers.has("authorization")) {
      headers.set("x-api-key", this.env.ANTHROPIC_API_KEY);
    } else if (this.env.OPENAI_API_KEY && !headers.has("authorization")) {
      headers.set("authorization", `Bearer ${this.env.OPENAI_API_KEY}`);
    }

    try {
      const resp = await fetch(url, {
        method: op.method || "POST",
        headers,
        body: op.method === "GET" || op.method === "HEAD" ? undefined : op.body,
      });
      const body = await resp.text();
      const retryHeader = resp.headers.get("retry-after");
      const retryAfterMs = retryHeader && Number.isFinite(Number(retryHeader))
        ? Math.round(Number(retryHeader) * 1000)
        : undefined;
      return { status: resp.status, body, retryAfterMs };
    } catch (err) {
      return {
        status: 0,
        body: "",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async runFencedLoop(params: {
    turnId: string;
    promptId?: string;
    epoch: number;
    holder: string;
    provider?: EngineConfig["provider"];
    model?: string;
    initialOps: HostOp[];
  }): Promise<TurnReport> {
    const { turnId, promptId, epoch, holder, provider, model, initialOps } = params;

    const report = await runHostLoop({
      turnId,
      promptId,
      provider,
      model,
      epoch,
      initialOps,
      drive: (env) => this.driveStateful(env as unknown as Record<string, unknown>),
      onPersist: (records) => {
        for (const r of records) {
          writeGateWithSpill(this.sql, {
            seq: r.seq,
            turnId: r.turn_id,
            kind: r.kind,
            effectClass: r.effect_class,
            key: r.key,
            payload: r.payload_json,
            expectedEpoch: epoch,
            valueLimit: VALUE_LIMIT_BYTES,
          });
        }
        writeBlobWithSpill(this.sql, ROOT_STATE_SLOT, this.snapshotHotHandle(), {
          expectedEpoch: epoch,
          valueLimit: VALUE_LIMIT_BYTES,
        });
      },
      onAlarm: async (op) => {
        if (op.clear_alarm) {
          await this.ctx.storage.deleteAlarm();
        } else if (op.alarm_ms > 0) {
          await this.ctx.storage.setAlarm(op.alarm_ms);
        }
      },
      executeHttp: (op) => this.executeProviderHttp(op),
      executeTool: async (op) => {
        const effectClass: EffectClass = op.effect_class ?? (op.is_code_mode ? "External" : "None");
        const verdict = validateHandExecute(this.sql, {
          epoch,
          holder,
          turn_id: turnId,
          call_id: op.call_id,
          tool_name: op.tool_name,
          effect_class: effectClass,
        });
        if (!verdict.ok) {
          return {
            body: `tool execution refused (${verdict.code}): ${verdict.reason}`,
            isError: true,
            effect_class: effectClass,
          };
        }

        if (op.is_code_mode) {
          let code = op.tool_input;
          try {
            const parsed = JSON.parse(op.tool_input) as { code?: string };
            if (typeof parsed.code === "string") code = parsed.code;
          } catch {
            // Treat raw tool_input as source text when not wrapped in JSON.
          }
          const cellRes = await runCodeModeCell({
            code,
            loader: this.env.LOADER,
            tools: this.getHostTools(),
            fs: this.createWorkspaceFs(),
            cas: this.cas,
            kv: this.cellKv,
            turnId,
            epoch,
            checkFence: () => assertFence(this.sql, epoch, holder),
            onToolCall: async (name, args) =>
              this.runTool(name, typeof args === "string" ? args : JSON.stringify(args ?? {}), false),
          });
          if (!cellRes.ok) {
            return {
              body: cellRes.error ?? "code mode cell failed",
              isError: true,
              effect_class: effectClass,
            };
          }
          const parts: string[] = [];
          if (cellRes.output.text) parts.push(cellRes.output.text);
          if (cellRes.returnValue !== undefined && cellRes.returnValue !== null) {
            parts.push(
              typeof cellRes.returnValue === "string"
                ? cellRes.returnValue
                : JSON.stringify(cellRes.returnValue),
            );
          }
          return { body: parts.join("\n") || "ok", isError: false, effect_class: effectClass };
        }

        return this.runTool(op.tool_name, op.tool_input, false, op);
      },
    });

    // Always persist final engine snapshot under epoch fence before storing TurnReport.
    writeBlobWithSpill(this.sql, ROOT_STATE_SLOT, this.loadEngineState(), {
      expectedEpoch: epoch,
      valueLimit: VALUE_LIMIT_BYTES,
    });
    storeReport(this.sql, report);
    return report;
  }

  /** Direct programmatic prompt helper compatible with the previous nanocode-do.ts API. */
  async prompt(text: string, id = crypto.randomUUID()): Promise<string> {
    const res = await this.handleTurn({ text, id });
    if (res.status === 200) {
      const data = (await res.json()) as { reply?: string };
      return data.reply ?? "";
    }
    throw new Error(`prompt failed with status ${res.status}: ${await res.text()}`);
  }

  private async handleTurn(body: TurnRequestBody): Promise<Response> {
    const turnId = body.turn_id ?? body.id ?? crypto.randomUUID();
    const promptId = body.prompt_id ?? body.id ?? turnId;
    const holder = `turn:${turnId}`;

    const lease = begin(this.sql, {
      holder,
      turnId,
      promptId,
      ttlMs: body.ttl_ms,
      reuse_epoch: body.reuse_epoch,
    });

    // Zero-WASM idempotent readback if this turn already completed.
    if (
      lease.stored_report &&
      (lease.stored_report.status === "completed" || lease.stored_report.status === "failed")
    ) {
      if (lease.status === "leased" && !lease.reused) {
        release(this.sql, { epoch: lease.epoch, holder });
      }
      return Response.json({
        reply: lease.stored_report.reply,
        report: lease.stored_report,
        cached: true,
      });
    }

    if (lease.status === "deleted") {
      return Response.json(
        { error: "thread deleted", status: "deleted", epoch: lease.epoch },
        { status: 410 },
      );
    }

    if (lease.status === "busy") {
      if (lease.crash_loop) {
        return Response.json(
          {
            error: "thread quarantined due to crash loop",
            status: "busy",
            reason: "crash_loop",
            crash_loop: true,
            crash_count: lease.crash_count,
            epoch: lease.epoch,
          },
          { status: 503 },
        );
      }
      const queued: PendingTurn = {
        turn_id: turnId,
        prompt_id: promptId,
        text: body.text,
        enqueued_at_ms: Date.now(),
        metadata: body.metadata,
      };
      const enq = enqueuePendingTurn(this.sql, queued);
      const existingAlarm = await this.ctx.storage.getAlarm();
      if (existingAlarm === null) {
        await this.ctx.storage.setAlarm(Math.max(Date.now() + 250, lease.expires_at_ms + 50));
      }
      return Response.json(
        {
          status: "queued",
          turn_id: turnId,
          prompt_id: promptId,
          position: enq.position,
          epoch: lease.epoch,
        },
        { status: 202 },
      );
    }

    try {
      const config = this.buildEngineConfig(body);
      const initialOps = this.driveStateful({
        mode: "command",
        config,
        command: { kind: "prompt", id: promptId, text: body.text, now_ms: Date.now() },
      });
      const report = await this.runFencedLoop({
        turnId,
        promptId,
        epoch: lease.epoch,
        holder,
        provider: config.provider,
        model: config.model,
        initialOps,
      });
      release(this.sql, { epoch: lease.epoch, holder, clearCrashCount: true });

      const after = readLeaseRow(this.sql);
      if (after.pending_turns.length > 0) {
        await this.ctx.storage.setAlarm(Date.now() + 10);
      }
      return Response.json({ reply: report.reply, report });
    } catch (err) {
      release(this.sql, { epoch: lease.epoch, holder });
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({ error: message, turn_id: turnId }, { status: 500 });
    }
  }

  private handleGetTurn(id: string): Response {
    // Strictly 0-WASM readback directly from mws_report.
    const report = readReport(this.sql, id);
    if (!report) {
      return Response.json({ error: "turn report not found", turn_id: id }, { status: 404 });
    }
    return Response.json(report);
  }

  private handleGetStatus(): Response {
    const head = readRoot(this.sql);
    const lease = readLeaseRow(this.sql);
    let resume: ResumeSummary | null = null;
    const resumeWasm = this.getResumeWasm();
    if (resumeWasm) {
      const stateBytes = this.loadEngineState();
      if (stateBytes.byteLength > 0) {
        resume = resumeWasm.inspect(stateBytes);
      }
    }
    return Response.json({
      ok: true,
      head,
      lease: {
        epoch: lease.epoch,
        holder: lease.holder,
        active_turn_id: lease.active_turn_id,
        lease_expires_ms: lease.lease_expires_ms,
        crash_count: lease.crash_count,
        deleted: lease.deleted,
        pending_turns_count: lease.pending_turns.length,
      },
      resume,
    });
  }

  private handleBoard(cmd: BoardCommand): Response {
    const wasm = this.getWasm();
    const { state, reply } = wasm.board(this.loadBoardState(), cmd);
    this.boardStateCache = state;
    writeBlobWithSpill(this.sql, BOARD_STATE_SLOT, state);
    return Response.json(reply);
  }

  private handleVfs(cmd: VfsCommand): Response {
    const wasm = this.getWasm();
    const { state, reply } = wasm.vfs(this.loadVfsState(), cmd);
    this.vfsStateCache = state;
    writeBlobWithSpill(this.sql, VFS_STATE_SLOT, state);
    return Response.json(reply);
  }

  override async alarm(): Promise<void> {
    const holder = `alarm:${crypto.randomUUID()}`;
    const lease = begin(this.sql, { holder });

    if (lease.status === "deleted") {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (lease.status === "busy") {
      if (!lease.crash_loop) {
        await this.ctx.storage.setAlarm(Math.max(Date.now() + 250, lease.expires_at_ms + 50));
      }
      return;
    }

    try {
      const stateBytes = this.loadEngineState();
      let needsRecovery = lease.recovered_from_crash && stateBytes.byteLength > 0;
      if (!needsRecovery && stateBytes.byteLength > 0) {
        const resumeWasm = this.getResumeWasm();
        if (resumeWasm) {
          const summary = resumeWasm.inspect(stateBytes);
          needsRecovery = summary.phase !== "Idle";
        } else {
          needsRecovery = true;
        }
      }

      if (needsRecovery) {
        const recoveryOps = this.driveStateful({
          mode: "command",
          command: { kind: "alarm", now_ms: Date.now() },
        });
        if (recoveryOps.length > 0) {
          const config = this.buildEngineConfig();
          await this.runFencedLoop({
            turnId: `recovery-${lease.epoch}`,
            epoch: lease.epoch,
            holder,
            provider: config.provider,
            model: config.model,
            initialOps: recoveryOps,
          });
        }
      }

      // Drain one queued turn per alarm tick and reschedule if more remain.
      const drained = drainPendingTurn(this.sql);
      if (drained.turn) {
        const turn = drained.turn;
        begin(this.sql, {
          holder,
          turnId: turn.turn_id,
          promptId: turn.prompt_id ?? turn.turn_id,
          reuse_epoch: lease.epoch,
        });
        const config = this.buildEngineConfig();
        const ops = this.driveStateful({
          mode: "command",
          config,
          command: {
            kind: "prompt",
            id: turn.prompt_id ?? turn.turn_id,
            text: turn.text,
            now_ms: Date.now(),
          },
        });
        await this.runFencedLoop({
          turnId: turn.turn_id,
          promptId: turn.prompt_id ?? turn.turn_id,
          epoch: lease.epoch,
          holder,
          provider: config.provider,
          model: config.model,
          initialOps: ops,
        });
      }

      release(this.sql, { epoch: lease.epoch, holder, clearCrashCount: true });
      if (drained.remaining.length > 0) {
        await this.ctx.storage.setAlarm(Date.now() + 10);
      }
    } catch (err) {
      release(this.sql, { epoch: lease.epoch, holder });
      throw err;
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "POST" && (path === "/turn" || path === "/")) {
      const body = (await request.json()) as TurnRequestBody;
      return this.handleTurn(body);
    }

    if (request.method === "GET" && path.startsWith("/turn/")) {
      const id = decodeURIComponent(path.slice("/turn/".length));
      return this.handleGetTurn(id);
    }

    if (request.method === "GET" && path === "/status") {
      return this.handleGetStatus();
    }

    if (request.method === "POST" && path === "/board") {
      const cmd = (await request.json()) as BoardCommand;
      return this.handleBoard(cmd);
    }

    if (request.method === "POST" && path === "/vfs") {
      const cmd = (await request.json()) as VfsCommand;
      return this.handleVfs(cmd);
    }

    if (request.method === "DELETE" && path === "/") {
      const res = markDeleted(this.sql);
      await this.ctx.storage.deleteAlarm();
      return Response.json({ ok: true, deleted: true, epoch: res.epoch });
    }

    if (request.method === "GET" && (path === "/gates" || path === "/")) {
      const gates = listGateMeta(this.sql);
      return Response.json({ gates });
    }

    return Response.json({ error: "not found", path }, { status: 404 });
  }
}
