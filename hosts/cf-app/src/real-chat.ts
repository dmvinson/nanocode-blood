import { Egress, type Plans } from "nanocode-ts/plans";
import type { SqlHost } from "../../ts/Contracts.ts";
import type { NanocodeWasm } from "../../ts/index.ts";
import { memoryCas } from "../../cloudflare/Cas.ts";
import {
  createWasmWorkspaceFs,
  runCodeModeCell,
  runWorkspaceBash,
  type WorkerLoaderLike,
} from "../../cloudflare/LoaderCells.ts";
import {
  VFS_STATE_SLOT,
  VALUE_LIMIT_BYTES,
  readBlobWithSpill,
  writeBlobWithSpill,
  writeGateWithSpill,
} from "../../cloudflare/Sql.ts";
import { createPlanAccount } from "./plans-store.ts";
import type { LiquidPatch, LiquidState, LiquidStore } from "./liquid.ts";

export interface AiBindingLike {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  gateway?(id: string): {
    run(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Response>;
  };
}

export interface RealChatRequest {
  prompt: string;
  model: string;
  provider: "workers-ai" | "codex" | "claude" | "antigravity";
  visitorId: string;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}

interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

function buildSystemPrompt(liquidState: LiquidState): string {
  const lines = [
    "You are nanocode-blood, a Liquid Software Core (like Pi Roam) running inside a Cloudflare Durable Object with a persistent workspace and live self-modifying UI.",
    "Workspace tools: exec (Code Mode JS cell), Read, Write, Edit, Grep, Glob, Bash.",
    "Liquid UI tools: liquid_inspect, liquid_apply, liquid_rollback, liquid_state.",
    "CRITICAL RULE FOR UI REQUESTS: The live UI is NOT in workspace files — NEVER call Glob, Grep, Read, or Bash to search for UI source files! Whenever the user asks to add or change ANY UI element (right sidebar/split pane, Kanban board, left sidebar widget, theme, topbar pill/clock, floating overlay, interactive app/game/dashboard, or custom tool), call liquid_apply IMMEDIATELY on your first step with { shell: { layout_mode: 'split' }, upsert_extensions: [{ id, name, slot, html, css, js }] }. Changes morph the live browser immediately over SSE.",
    "Slots: 'panel' (right split-pane sidebar), 'sidebar' (left sidebar), 'topbar' (compact header pill), 'overlay' (floating corner widget), 'app' (full-canvas view), 'theme' (live CSS overrides).",
    "ChatGPT CSS vars for theme_css: .gpt { --bg, --sidebar, --text, --muted, --faint, --hover, --bubble, --border, --composer, --code, --code-bar, --send, --send-text }.",
    "Inside every widget's JS, window.nc is pre-injected: nc.state.get(key), nc.state.set(key, val), nc.state.watch((kv) => ...), nc.send(prompt) (sends a chat message to you), nc.apply(patch).",
    "In exec, use async JavaScript with tools.Read, tools.Write, tools.Edit, tools.Grep, tools.Glob, tools.Bash, tools.liquid_inspect, tools.liquid_apply, tools.liquid_state, and text(value).",
    "Be concise and ground every claim in actual tool execution.",
  ];

  const activeExts = liquidState.extensions.filter((e) => e.enabled);
  if (liquidState.revision > 0 || activeExts.length > 0) {
    const extSummary = activeExts.map((e) => e.id + "(" + e.slot + ")").join(", ") || "none";
    const kvKeys = Object.keys(liquidState.kv).join(", ") || "none";
    lines.push(
      "Current Liquid state: revision=" +
        liquidState.revision +
        ", layout=" +
        (liquidState.shell.layout_mode ?? "chat") +
        ", active_extensions=[" +
        extSummary +
        "], kv_keys=[" +
        kvKeys +
        "].",
    );
  }

  if (liquidState.errors.length > 0) {
    const recent = liquidState.errors
      .slice(-5)
      .map((e) => "- [" + e.ext_id + "] " + e.message + (e.source ? " (" + e.source + ")" : ""))
      .join("\n");
    lines.push(
      "RECENT BROWSER WIDGET ERRORS (inspect and fix with liquid_apply + clear_errors: true if relevant):\n" + recent,
    );
  }

  return lines.join("\n");
}

const BASE_TOOL_SPECS: ToolSpec[] = [
  {
    name: "exec",
    description:
      "Run async JavaScript in an isolated Code Mode cell with tools.Read, tools.Write, tools.Edit, tools.Grep, tools.Glob, tools.Bash, tools.liquid_*, and text(value).",
    parameters: {
      type: "object",
      properties: { code: { type: "string", description: "Async JavaScript code to run." } },
      required: ["code"],
    },
  },
  {
    name: "Read",
    description: "Read a file from the persistent workspace.",
    parameters: {
      type: "object",
      properties: { file_path: { type: "string" } },
      required: ["file_path"],
    },
  },
  {
    name: "Write",
    description: "Write or overwrite a file in the persistent workspace.",
    parameters: {
      type: "object",
      properties: { file_path: { type: "string" }, content: { type: "string" } },
      required: ["file_path", "content"],
    },
  },
  {
    name: "Edit",
    description: "Replace an exact substring in an existing workspace file.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      required: ["file_path", "old_string", "new_string"],
    },
  },
  {
    name: "Grep",
    description: "Search workspace files for a substring or regex pattern.",
    parameters: {
      type: "object",
      properties: { pattern: { type: "string" }, path: { type: "string" } },
      required: ["pattern"],
    },
  },
  {
    name: "Glob",
    description: "List workspace files matching an optional prefix.",
    parameters: {
      type: "object",
      properties: { prefix: { type: "string" } },
    },
  },
  {
    name: "Bash",
    description: "Run shell commands (ls, cat, grep, wc, find, head, tail, stat, rm, mkdir, echo) in the workspace.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  {
    name: "liquid_inspect",
    description: "Inspect the current Liquid UI state (revision, shell, extensions, KV keys, recent browser errors).",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "liquid_apply",
    description:
      "Atomically morph the live UI: update shell (theme_css, layout_mode: chat|split|app, right_pane_width, title, heading, active_app_id), upsert/remove/toggle extensions in any slot (sidebar, panel, topbar, overlay, app, theme), update KV state, or register a custom server-side tool (tool_name + tool_code).",
    parameters: {
      type: "object",
      properties: {
        shell: {
          type: "object",
          properties: {
            title: { type: "string" },
            heading: { type: "string" },
            theme_css: { type: "string" },
            layout_mode: { type: "string", enum: ["chat", "split", "app"] },
            right_pane_width: { type: "number" },
            sidebar_open: { type: "boolean" },
            active_app_id: { type: "string" },
          },
        },
        upsert_extensions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              description: { type: "string" },
              slot: { type: "string", enum: ["sidebar", "panel", "topbar", "overlay", "app", "theme"] },
              enabled: { type: "boolean" },
              html: { type: "string" },
              css: { type: "string" },
              js: { type: "string" },
              tool_name: { type: "string" },
              tool_description: { type: "string" },
              tool_schema: { type: "object" },
              tool_code: { type: "string" },
            },
            required: ["id"],
          },
        },
        remove_extensions: { type: "array", items: { type: "string" } },
        toggle_extensions: { type: "object" },
        kv_set: { type: "object" },
        kv_delete: { type: "array", items: { type: "string" } },
        clear_errors: { type: "boolean" },
      },
    },
  },
  {
    name: "liquid_rollback",
    description: "Atomically roll back the live UI and extensions to the previous revision (or a specific to_revision).",
    parameters: {
      type: "object",
      properties: {
        to_revision: { type: "number", description: "Optional target revision number (e.g. 0 to reset)." },
      },
    },
  },
  {
    name: "liquid_state",
    description: "Read or mutate shared reactive KV state synced two-way with live browser widgets (window.nc.state).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set", "delete", "list"] },
        key: { type: "string" },
        value: {},
        entries: { type: "object" },
      },
      required: ["action"],
    },
  },
];

const EXTERNAL_TOOLS = new Set(["exec", "Write", "Edit", "Bash", "liquid_apply", "liquid_rollback"]);

function buildToolSpecs(liquid: LiquidStore): ToolSpec[] {
  const dyn = liquid.getDynamicTools();
  if (dyn.length === 0) return BASE_TOOL_SPECS;
  const seen = new Set(BASE_TOOL_SPECS.map((t) => t.name));
  const extra: ToolSpec[] = [];
  for (const d of dyn) {
    if (seen.has(d.name)) continue;
    seen.add(d.name);
    extra.push({ name: d.name, description: d.description, parameters: d.parameters });
  }
  return [...BASE_TOOL_SPECS, ...extra];
}

interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface ModelStepResult {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
}

type SseEmit = (event: string, data: unknown) => void;

type ConvMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; call_id: string; name: string; content: string; is_error?: boolean };

function normalizePath(p: string): string {
  return String(p || "").replace(/^\/+/, "").trim();
}

async function executeRealTool(
  tool: ToolCall,
  ctx: {
    wasm: NanocodeWasm;
    sql: SqlHost;
    liquid: LiquidStore;
    emit: SseEmit;
    loader?: WorkerLoaderLike;
    sessionId: string;
    epoch: number;
    seqRef: { seq: number };
  },
): Promise<{ output: string; isError: boolean; gatesCommitted: number }> {
  let gatesCommitted = 0;

  const dynTool = ctx.liquid.getDynamicTools().find((d) => d.name === tool.name);

  if (EXTERNAL_TOOLS.has(tool.name) || dynTool) {
    ctx.seqRef.seq++;
    writeGateWithSpill(ctx.sql, {
      seq: ctx.seqRef.seq,
      turnId: Date.now(),
      kind: "Effect",
      effectClass: "External",
      key: "effect:" + tool.id,
      payload: JSON.stringify({ call_id: tool.id, tool: tool.name, args: tool.args }),
      expectedEpoch: ctx.epoch,
      valueLimit: VALUE_LIMIT_BYTES,
    });
    gatesCommitted++;
  }

  const cas = memoryCas();
  let vfsState = readBlobWithSpill(ctx.sql, VFS_STATE_SLOT);
  const vfsFs = createWasmWorkspaceFs({
    vfs: (s, cmd) => ctx.wasm.vfs(s, cmd),
    getState: () => vfsState,
    setState: (next) => {
      vfsState = next;
      writeBlobWithSpill(ctx.sql, VFS_STATE_SLOT, next, { valueLimit: VALUE_LIMIT_BYTES });
    },
    cas,
  });

  const runDirect = async (name: string, args: Record<string, unknown>): Promise<string> => {
    if (name === "liquid_inspect") {
      const st = ctx.liquid.getState();
      return JSON.stringify(
        {
          revision: st.revision,
          shell: st.shell,
          extensions: st.extensions.map((e) => ({
            id: e.id,
            name: e.name,
            slot: e.slot,
            enabled: e.enabled,
            version: e.version,
            tool_name: e.tool_name,
          })),
          kv_keys: Object.keys(st.kv),
          errors: st.errors,
        },
        null,
        2,
      );
    }
    if (name === "liquid_apply") {
      const next = ctx.liquid.apply(args as unknown as LiquidPatch);
      ctx.emit("liquid", next);
      return JSON.stringify({
        ok: true,
        revision: next.revision,
        layout_mode: next.shell.layout_mode ?? "chat",
        extensions: next.extensions.map((e) => ({ id: e.id, slot: e.slot, enabled: e.enabled, version: e.version })),
      });
    }
    if (name === "liquid_rollback") {
      const toRev = typeof args.to_revision === "number" ? args.to_revision : undefined;
      const res = ctx.liquid.rollback(toRev);
      if (!res.ok) throw new Error(res.error || "Rollback failed");
      ctx.emit("liquid", res.state);
      return JSON.stringify({ ok: true, revision: res.state.revision, rolled_back_to: res.rolled_back_to });
    }
    if (name === "liquid_state") {
      const res = ctx.liquid.kvOp(
        args as {
          action?: "get" | "set" | "delete" | "list";
          key?: string;
          value?: unknown;
          entries?: Record<string, unknown>;
        },
      );
      if (args.action === "set" || args.action === "delete") {
        ctx.emit("liquid", res.state);
      }
      return JSON.stringify({ ok: true, value: res.value, keys: res.keys });
    }
    if (name === "Read") {
      const fp = normalizePath(String(args.file_path ?? args.path ?? ""));
      const r = await vfsFs.read(fp);
      if (!r.ok) throw new Error(r.error || "File not found: " + fp);
      return r.content ?? "";
    }
    if (name === "Write") {
      const fp = normalizePath(String(args.file_path ?? args.path ?? ""));
      const content = String(args.content ?? "");
      const r = await vfsFs.write(fp, content);
      if (!r.ok) throw new Error(r.error || "Write failed: " + fp);
      return "Wrote " + (r.size ?? content.length) + " bytes to " + fp;
    }
    if (name === "Edit") {
      const fp = normalizePath(String(args.file_path ?? args.path ?? ""));
      const oldStr = String(args.old_string ?? "");
      const newStr = String(args.new_string ?? "");
      const cur = await vfsFs.read(fp);
      if (!cur.ok) throw new Error(cur.error || "File not found: " + fp);
      const body = cur.content ?? "";
      if (!body.includes(oldStr)) throw new Error("old_string not found in " + fp);
      const r = await vfsFs.write(fp, body.replace(oldStr, newStr));
      return "Edited " + fp + " (" + (r.size ?? 0) + " bytes)";
    }
    if (name === "Glob") {
      const prefix = normalizePath(String(args.prefix ?? args.pattern ?? ""));
      const r = await vfsFs.list(prefix);
      const entries = (r.entries ?? []).map((e) => (typeof e === "string" ? e : e.path));
      return entries.length ? entries.join("\n") : "(workspace is empty)";
    }
    if (name === "Grep") {
      const pat = String(args.pattern ?? "");
      const p = args.path ? " " + normalizePath(String(args.path)) : "";
      const out = await runWorkspaceBash("grep -n " + JSON.stringify(pat) + p, vfsFs, cas);
      return out.stdout.trim() || "(no matches)";
    }
    if (name === "Bash") {
      const cmd = String(args.command ?? "");
      const out = await runWorkspaceBash(cmd, vfsFs, cas);
      return [out.stdout, out.stderr ? "STDERR: " + out.stderr : ""].filter(Boolean).join("\n").trim() || "(exit " + out.exit_code + ")";
    }
    throw new Error("Unknown tool: " + name);
  };

  try {
    if (tool.name === "exec" || dynTool) {
      const code = dynTool
        ? "const args = " + JSON.stringify(tool.args ?? {}) + ";\n" + dynTool.code
        : String(tool.args.code ?? "");
      const cellRes = await runCodeModeCell({
        cellId: tool.id,
        code,
        loader: ctx.loader,
        allowInProcessFallback: !ctx.loader,
        fs: vfsFs,
        cas,
        timeoutMs: 15_000,
        onToolCall: async (name, args) => {
          try {
            const body = await runDirect(name, (args && typeof args === "object" ? args : {}) as Record<string, unknown>);
            return { body, is_error: false };
          } catch (e) {
            return { body: e instanceof Error ? e.message : String(e), is_error: true };
          }
        },
        onBash: (cmd) => runWorkspaceBash(cmd, vfsFs, cas),
      });
      const txt = [cellRes.output.text, cellRes.returnValue !== undefined ? JSON.stringify(cellRes.returnValue) : ""]
        .filter(Boolean)
        .join("\n")
        .trim();
      if (!cellRes.ok) {
        return {
          output: (txt ? txt + "\n" : "") + "Error: " + (cellRes.error || "cell failed"),
          isError: true,
          gatesCommitted,
        };
      }
      return { output: txt || "(ok, no output)", isError: false, gatesCommitted };
    }

    return { output: await runDirect(tool.name, tool.args), isError: false, gatesCommitted };
  } catch (err) {
    return {
      output: "Error: " + (err instanceof Error ? err.message : String(err)),
      isError: true,
      gatesCommitted,
    };
  }
}

async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        let event = "message";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length > 0) yield { event, data: dataLines.join("\n") };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function safeParseJson(str: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(str);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { raw: str };
  }
}

async function streamWorkersAi(
  ai: AiBindingLike,
  model: string,
  systemPrompt: string,
  toolSpecs: ToolSpec[],
  messages: ConvMessage[],
  emit: SseEmit,
  stepIdx: number,
): Promise<ModelStepResult> {
  const openAiMsgs: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
  for (const m of messages) {
    if (m.role === "user") {
      openAiMsgs.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      openAiMsgs.push({
        role: "assistant",
        content: m.content || null,
        ...(m.toolCalls && m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: JSON.stringify(tc.args) },
              })),
            }
          : {}),
      });
    } else if (m.role === "tool") {
      openAiMsgs.push({ role: "tool", tool_call_id: m.call_id, content: m.content });
    }
  }

  const tools = toolSpecs.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));

  const raw = await ai.run(
    model,
    { messages: openAiMsgs, tools, stream: true, max_tokens: 4096 },
    { returnRawResponse: true },
  );

  let text = "";
  let reasoning = "";
  const tcAccum = new Map<number, { id: string; name: string; args: string }>();

  const handleChunk = (parsed: Record<string, unknown>) => {
    const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
    const msg = (choices?.[0]?.delta ?? choices?.[0]?.message ?? parsed) as Record<string, unknown>;
    const rDelta =
      typeof msg.reasoning_content === "string"
        ? msg.reasoning_content
        : typeof msg.reasoning === "string"
          ? msg.reasoning
          : "";
    if (rDelta) {
      reasoning += rDelta;
      emit("reasoning", { item: "r:" + stepIdx, delta: rDelta });
    }
    const tDelta =
      typeof msg.content === "string"
        ? msg.content
        : typeof parsed.response === "string"
          ? parsed.response
          : "";
    if (tDelta) {
      text += tDelta;
      emit("text", { item: "a:" + stepIdx, delta: tDelta });
    }
    const dCalls = (msg.tool_calls ?? parsed.tool_calls) as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(dCalls)) {
      for (let i = 0; i < dCalls.length; i++) {
        const c = dCalls[i]!;
        const idx = typeof c.index === "number" ? c.index : i;
        const cur = tcAccum.get(idx) ?? {
          id: typeof c.id === "string" ? c.id : "call_" + stepIdx + "_" + idx,
          name: "",
          args: "",
        };
        if (typeof c.id === "string" && c.id) cur.id = c.id;
        const fn = c.function as Record<string, unknown> | undefined;
        if (fn) {
          if (typeof fn.name === "string") cur.name += fn.name;
          if (typeof fn.arguments === "string") cur.args += fn.arguments;
          else if (fn.arguments && typeof fn.arguments === "object") cur.args = JSON.stringify(fn.arguments);
        } else if (typeof c.name === "string") {
          cur.name = c.name;
          if (c.arguments !== undefined) {
            cur.args = typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments);
          }
        }
        tcAccum.set(idx, cur);
      }
    }
  };

  if (raw instanceof Response) {
    if (!raw.ok) {
      const errTxt = await raw.text();
      throw new Error("Workers AI (" + model + ") HTTP " + raw.status + ": " + errTxt.slice(0, 400));
    }
    const ctype = raw.headers.get("content-type") || "";
    if (raw.body && ctype.includes("event-stream")) {
      for await (const ev of iterateSseEvents(raw.body)) {
        if (ev.data === "[DONE]") break;
        try {
          handleChunk(JSON.parse(ev.data) as Record<string, unknown>);
        } catch {}
      }
    } else {
      const obj = (await raw.json()) as Record<string, unknown>;
      handleChunk((obj.result as Record<string, unknown> | undefined) ?? obj);
    }
  } else if (raw && typeof (raw as ReadableStream).getReader === "function") {
    for await (const ev of iterateSseEvents(raw as ReadableStream<Uint8Array>)) {
      if (ev.data === "[DONE]") break;
      try {
        handleChunk(JSON.parse(ev.data) as Record<string, unknown>);
      } catch {}
    }
  } else if (raw && typeof raw === "object") {
    handleChunk(raw as Record<string, unknown>);
  }

  const toolCalls: ToolCall[] = [];
  for (const [, v] of [...tcAccum.entries()].sort((a, b) => a[0] - b[0])) {
    if (v.name) toolCalls.push({ id: v.id, name: v.name, args: safeParseJson(v.args) });
  }
  return { text, reasoning, toolCalls };
}

async function streamCodexPlan(
  account: Plans.Account,
  model: string,
  systemPrompt: string,
  toolSpecs: ToolSpec[],
  messages: ConvMessage[],
  emit: SseEmit,
  stepIdx: number,
): Promise<ModelStepResult> {
  const input: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "user") {
      input.push({ type: "message", role: "user", content: [{ type: "input_text", text: m.content }] });
    } else if (m.role === "assistant") {
      if (m.content) {
        input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: m.content }] });
      }
      for (const tc of m.toolCalls ?? []) {
        input.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.args) });
      }
    } else if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.call_id, output: m.content });
    }
  }

  const resp = await Egress.send(account, {
    provider: "codex",
    endpoint: Egress.codexResponses,
    method: "POST",
    headers: [
      ["content-type", "application/json"],
      ["accept", "text/event-stream"],
    ],
    body: new TextEncoder().encode(
      JSON.stringify({
        model,
        instructions: systemPrompt,
        input,
        tools: toolSpecs.map((t) => ({
          type: "function",
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
        stream: true,
        store: false,
      }),
    ),
  });

  if (!resp.ok || !resp.body) {
    throw new Error("ChatGPT Codex HTTP " + resp.status + ": " + (await resp.text().catch(() => "")).slice(0, 400));
  }

  let text = "";
  let reasoning = "";
  const toolCalls: ToolCall[] = [];
  const partialArgs = new Map<string, { id: string; name: string; args: string }>();

  for await (const ev of iterateSseEvents(resp.body)) {
    if (ev.data === "[DONE]") break;
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(d.type ?? ev.event);
    if (type === "response.output_text.delta" && typeof d.delta === "string") {
      text += d.delta;
      emit("text", { item: "a:" + stepIdx, delta: d.delta });
    } else if (
      (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") &&
      typeof d.delta === "string"
    ) {
      reasoning += d.delta;
      emit("reasoning", { item: "r:" + stepIdx, delta: d.delta });
    } else if (type === "response.output_item.added") {
      const item = d.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call") {
        const key = String(item.id ?? item.call_id ?? "");
        partialArgs.set(key, {
          id: String(item.call_id ?? item.id ?? "call_" + stepIdx),
          name: String(item.name ?? ""),
          args: "",
        });
      }
    } else if (type === "response.function_call_arguments.delta" && typeof d.delta === "string") {
      const cur = partialArgs.get(String(d.item_id ?? ""));
      if (cur) cur.args += d.delta;
    } else if (type === "response.output_item.done") {
      const item = d.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call") {
        const key = String(item.id ?? item.call_id ?? "");
        const prev = partialArgs.get(key);
        const argsStr = typeof item.arguments === "string" ? item.arguments : (prev?.args ?? "{}");
        toolCalls.push({
          id: String(item.call_id ?? prev?.id ?? "call_" + stepIdx),
          name: String(item.name ?? prev?.name ?? ""),
          args: safeParseJson(argsStr),
        });
        partialArgs.delete(key);
      }
    } else if (type === "error" || type === "response.failed") {
      throw new Error("ChatGPT Codex stream error: " + JSON.stringify(d).slice(0, 300));
    }
  }
  return { text, reasoning, toolCalls };
}

async function streamClaudePlan(
  account: Plans.Account,
  model: string,
  systemPrompt: string,
  toolSpecs: ToolSpec[],
  messages: ConvMessage[],
  emit: SseEmit,
  stepIdx: number,
): Promise<ModelStepResult> {
  const anthMsgs: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "user") {
      anthMsgs.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args });
      }
      if (blocks.length > 0) anthMsgs.push({ role: "assistant", content: blocks });
    } else if (m.role === "tool") {
      const prev = anthMsgs[anthMsgs.length - 1];
      const tr = {
        type: "tool_result",
        tool_use_id: m.call_id,
        content: m.content,
        ...(m.is_error ? { is_error: true } : {}),
      };
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as Array<Record<string, unknown>>).push(tr);
      } else {
        anthMsgs.push({ role: "user", content: [tr] });
      }
    }
  }

  const resp = await Egress.send(account, {
    provider: "claude",
    endpoint: "https://api.anthropic.com/v1/messages?beta=true",
    method: "POST",
    headers: [
      ["content-type", "application/json"],
      ["accept", "text/event-stream"],
      ["anthropic-version", "2023-06-01"],
      ["anthropic-beta", "claude-code-20250219,oauth-2025-04-20"],
    ],
    body: new TextEncoder().encode(
      JSON.stringify({
        model,
        max_tokens: 4096,
        system: [
          { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
          { type: "text", text: systemPrompt },
        ],
        messages: anthMsgs,
        tools: toolSpecs.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
        stream: true,
      }),
    ),
  });

  if (!resp.ok || !resp.body) {
    throw new Error("Claude HTTP " + resp.status + ": " + (await resp.text().catch(() => "")).slice(0, 400));
  }

  let text = "";
  let reasoning = "";
  const toolCalls: ToolCall[] = [];
  const activeTools = new Map<number, { id: string; name: string; json: string }>();

  for await (const ev of iterateSseEvents(resp.body)) {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(d.type ?? ev.event);
    if (type === "content_block_start") {
      const idx = Number(d.index ?? 0);
      const cb = d.content_block as Record<string, unknown> | undefined;
      if (cb?.type === "tool_use") {
        activeTools.set(idx, { id: String(cb.id ?? "tc_" + idx), name: String(cb.name ?? ""), json: "" });
      }
    } else if (type === "content_block_delta") {
      const idx = Number(d.index ?? 0);
      const delta = d.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        text += delta.text;
        emit("text", { item: "a:" + stepIdx, delta: delta.text });
      } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
        reasoning += delta.thinking;
        emit("reasoning", { item: "r:" + stepIdx, delta: delta.thinking });
      } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const cur = activeTools.get(idx);
        if (cur) cur.json += delta.partial_json;
      }
    } else if (type === "content_block_stop") {
      const idx = Number(d.index ?? 0);
      const cur = activeTools.get(idx);
      if (cur) {
        toolCalls.push({ id: cur.id, name: cur.name, args: safeParseJson(cur.json || "{}") });
        activeTools.delete(idx);
      }
    } else if (type === "error") {
      throw new Error("Claude stream error: " + JSON.stringify(d).slice(0, 300));
    }
  }
  return { text, reasoning, toolCalls };
}

async function streamAntigravityPlan(
  account: Plans.Account,
  model: string,
  systemPrompt: string,
  toolSpecs: ToolSpec[],
  messages: ConvMessage[],
  emit: SseEmit,
  stepIdx: number,
): Promise<ModelStepResult> {
  const contents: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
    } else if (m.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        parts.push({ functionCall: { id: tc.id, name: tc.name, args: tc.args } });
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      contents.push({
        role: "user",
        parts: [{ functionResponse: { id: m.call_id, name: m.name, response: { output: m.content } } }],
      });
    }
  }

  const resp = await Egress.send(account, {
    provider: "antigravity",
    endpoint: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    method: "POST",
    headers: [
      ["content-type", "application/json"],
      ["accept", "text/event-stream"],
    ],
    body: new TextEncoder().encode(
      JSON.stringify({
        model,
        request: {
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          tools: [
            {
              functionDeclarations: toolSpecs.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ],
        },
      }),
    ),
  });

  if (!resp.ok || !resp.body) {
    throw new Error("Antigravity HTTP " + resp.status + ": " + (await resp.text().catch(() => "")).slice(0, 400));
  }

  let text = "";
  let reasoning = "";
  const toolCalls: ToolCall[] = [];
  let tcSeq = 0;

  for await (const ev of iterateSseEvents(resp.body)) {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const inner = (d.response as Record<string, unknown> | undefined) ?? d;
    const candidates = inner.candidates as Array<Record<string, unknown>> | undefined;
    const parts = (candidates?.[0]?.content as Record<string, unknown> | undefined)?.parts as
      | Array<Record<string, unknown>>
      | undefined;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (part.thought && typeof part.text === "string") {
        reasoning += part.text;
        emit("reasoning", { item: "r:" + stepIdx, delta: part.text });
      } else if (typeof part.text === "string" && part.text) {
        text += part.text;
        emit("text", { item: "a:" + stepIdx, delta: part.text });
      } else if (part.functionCall && typeof part.functionCall === "object") {
        const fc = part.functionCall as Record<string, unknown>;
        toolCalls.push({
          id: String(fc.id ?? "ag_" + stepIdx + "_" + ++tcSeq),
          name: String(fc.name ?? ""),
          args: (fc.args && typeof fc.args === "object" ? fc.args : {}) as Record<string, unknown>,
        });
      }
    }
  }
  return { text, reasoning, toolCalls };
}

export function runRealChatStream(opts: {
  sessionId: string;
  req: RealChatRequest;
  wasm: NanocodeWasm;
  sql: SqlHost;
  liquid: LiquidStore;
  epoch: number;
  ai?: AiBindingLike;
  loader?: WorkerLoaderLike;
  planAccount?: Plans.Account;
}): Response {
  const enc = new TextEncoder();
  const { sessionId, req, wasm, sql, liquid, epoch, ai, loader } = opts;
  const planAccount = opts.planAccount ?? createPlanAccount(sql, req.visitorId);

  const stream = new ReadableStream({
    async start(controller) {
      const emit: SseEmit = (event, data) => {
        controller.enqueue(enc.encode("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n"));
      };

      const seqRef = { seq: Date.now() };
      let totalGates = 0;

      try {
        if (req.provider === "codex" || req.provider === "claude" || req.provider === "antigravity") {
          const signedIn = await planAccount.signedIn(req.provider);
          if (!signedIn) {
            emit("auth_required", { provider: req.provider });
            emit("text", {
              item: "a:0",
              delta:
                "Sign in with your **" +
                (req.provider === "codex" ? "ChatGPT" : req.provider === "claude" ? "Claude" : "Antigravity") +
                " plan** to use " +
                req.model +
                ", or select **DeepSeek V4.1 Flash (Workers AI)**.",
            });
            emit("turn", { status: "completed" });
            return;
          }
        } else if (!ai) {
          throw new Error(
            "Cloudflare Workers AI binding (env.AI) is not available locally. Deploy to Cloudflare or sign in with ChatGPT, Claude, or Antigravity.",
          );
        }

        const conv: ConvMessage[] = [
          ...(req.history ?? []).slice(-16).map((h) => ({ role: h.role, content: h.content })),
          { role: "user", content: req.prompt },
        ];

        for (let step = 0; step < 8; step++) {
          const systemPrompt = buildSystemPrompt(liquid.getState());
          const toolSpecs = buildToolSpecs(liquid);
          let result: ModelStepResult;
          if (req.provider === "workers-ai") {
            result = await streamWorkersAi(ai!, req.model, systemPrompt, toolSpecs, conv, emit, step);
          } else if (req.provider === "codex") {
            result = await streamCodexPlan(planAccount, req.model, systemPrompt, toolSpecs, conv, emit, step);
          } else if (req.provider === "claude") {
            result = await streamClaudePlan(planAccount, req.model, systemPrompt, toolSpecs, conv, emit, step);
          } else {
            result = await streamAntigravityPlan(planAccount, req.model, systemPrompt, toolSpecs, conv, emit, step);
          }

          conv.push({
            role: "assistant",
            content: result.text,
            ...(result.toolCalls.length > 0 ? { toolCalls: result.toolCalls } : {}),
          });

          if (result.toolCalls.length === 0) break;

          for (const tc of result.toolCalls) {
            emit("tool_start", { call_id: tc.id, name: tc.name, args: tc.args });
            const t0 = performance.now();
            const res = await executeRealTool(tc, { wasm, sql, liquid, emit, loader, sessionId, epoch, seqRef });
            const durNs = Math.max(1000, Math.round((performance.now() - t0) * 1e6));
            totalGates += res.gatesCommitted;
            emit("tool_end", {
              call_id: tc.id,
              name: tc.name,
              is_error: res.isError,
              result: res.output,
              duration_ns: durNs,
            });
            conv.push({ role: "tool", call_id: tc.id, name: tc.name, content: res.output, is_error: res.isError });
          }
        }

        seqRef.seq++;
        writeGateWithSpill(sql, {
          seq: seqRef.seq,
          turnId: Date.now(),
          kind: "Reply",
          effectClass: "None",
          key: "reply:" + sessionId + ":" + seqRef.seq,
          payload: JSON.stringify({ model: req.model, provider: req.provider }),
          expectedEpoch: epoch,
          valueLimit: VALUE_LIMIT_BYTES,
        });
        totalGates++;
        emit("turn", { status: "completed", gates: totalGates, epoch });
      } catch (err) {
        emit("text", {
          item: "a:err",
          delta: "\n\n**Error:** " + (err instanceof Error ? err.message : String(err)),
        });
        emit("turn", { status: "failed" });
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
