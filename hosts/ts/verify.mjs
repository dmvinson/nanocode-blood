import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { NanocodeWasm, NanocodeResumeWasm, resolveWireProvider } from "./index.ts";
import * as CfSql from "../cloudflare/Sql.ts";
import * as CfCas from "../cloudflare/Cas.ts";
import * as CfLease from "../cloudflare/Lease.ts";
import * as CfLoader from "../cloudflare/LoaderCells.ts";

const wasmBytes = fs.readFileSync(new URL("../../dist/nanocode.wasm", import.meta.url));
const resumeBytes = fs.readFileSync(new URL("../../dist/nanocode_resume.wasm", import.meta.url));

const mainMod = new WebAssembly.Module(wasmBytes);
const resumeMod = new WebAssembly.Module(resumeBytes);

assert.equal(WebAssembly.Module.imports(mainMod).length, 0, "nanocode.wasm must have 0 imports");
assert.equal(WebAssembly.Module.imports(resumeMod).length, 0, "nanocode_resume.wasm must have 0 imports");

// Real SQLite 3 SqlHost adapter over node:sqlite (Node 24) or bun:sqlite (Bun 1.4)
async function createRealSqliteHost() {
  if (typeof Bun !== "undefined") {
    const { Database } = await import("bun:sqlite");
    const db = new Database(dbPath, { create: true });
    return {
      close: () => db.close(),
      sole_writer: true,
      value_limit: CfSql.VALUE_LIMIT_BYTES,
      transactionSync(fn) { return db.transaction(fn)(); },
      exec(query, ...params) {
        const stmt = db.query(query);
        const norm = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
        const isQuery = /^\s*(SELECT|PRAGMA|WITH)/i.test(query);
        const rawRows = isQuery ? stmt.values(...norm) : (stmt.run(...norm), []);
        return {
          raw: () => rawRows[Symbol.iterator](),
          toArray: () => (isQuery ? stmt.all(...norm) : []),
          rowsRead: rawRows.length,
          rowsWritten: isQuery ? 0 : 1,
        };
      },
    };
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  let txDepth = 0;
  return {
    close: () => db.close(),
    sole_writer: true,
    value_limit: CfSql.VALUE_LIMIT_BYTES,
    transactionSync(fn) {
      if (txDepth++ > 0) return fn();
      db.exec("BEGIN");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        txDepth = 0;
      }
    },
    exec(query, ...params) {
      const stmt = db.prepare(query);
      const norm = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const isQuery = /^\s*(SELECT|PRAGMA|WITH)/i.test(query);
      if (!isQuery) {
        stmt.run(...norm);
        return { raw: () => [][Symbol.iterator](), toArray: () => [], rowsRead: 0, rowsWritten: 1 };
      }
      const objs = stmt.all(...norm);
      const rawRows = objs.map((o) => Object.values(o));
      return {
        raw: () => rawRows[Symbol.iterator](),
        toArray: () => objs,
        rowsRead: rawRows.length,
        rowsWritten: 0,
      };
    },
  };
}

const dir = fs.mkdtempSync(join(tmpdir(), "nc-verify-"));
const dbPath = join(dir, "state.sqlite");
let sqlHost = await createRealSqliteHost();
CfSql.initMwsSchema(sqlHost);

const paths = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    paths.push(req.url);
    const parsed = JSON.parse(body);
    if (req.url === "/models/gemini-4-neon:generateContent") {
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Gemini done" }] }, finishReason: "STOP" }] }));
      return;
    }
    if (req.url === "/v1/messages") {
      const hasToolRes = parsed.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!hasToolRes) {
        res.end(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":60}}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tc_a","name":"Read"}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"foo.txt\\"}"}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tc_b","name":"Read"}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"bar.txt\\"}"}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":32}}\n\n'
        );
      } else {
        res.end(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Read both files cleanly."}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n'
        );
      }
      return;
    }
    if (req.url === "/v1/responses") {
      const hasOut = parsed.input.some((it) => it.type === "function_call_output");
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!hasOut) {
        res.end(
          'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"exec"}}\n\n' +
          'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"code\\":\\"1+1\\"}"}\n\n' +
          'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":80,"output_tokens":15}}}\n\n'
        );
      } else {
        res.end(
          'data: {"type":"response.output_text.delta","delta":"Codex turn done."}\n\n' +
          'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":95,"output_tokens":8}}}\n\n'
        );
      }
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  // --- Test A: Hot-Handle MWS 1-gate write proof + Split Resume WASM inspection ---
  const nc = new NanocodeWasm(mainMod);
  const resumeWasm = new NanocodeResumeWasm(resumeMod);
  const h = nc.open({
    provider: resolveWireProvider("codex", "claude-opus-4-6"),
    model: "claude-opus-4-6",
    base_url: baseUrl,
    tools: [{ name: "Read", description: "Read file", input_schema_json: "{}", effect: "None" }],
  });
  let persistCount = 0;
  let ops = nc.command(h, { kind: "prompt", id: "p1", text: "read foo and bar", now_ms: 1000 });
  persistCount += ops.filter((o) => o.kind === "persist").length;
  assert.equal(persistCount, 0, "MWS: turn start must write 0 gates");

  const http1 = ops.find((o) => o.kind === "http");
  const r1 = await fetch(http1.url, { method: "POST", body: http1.body });
  ops = nc.complete(h, { kind: "http", op_id: http1.op_id, status: r1.status, body: await r1.text(), now_ms: 1001 });
  persistCount += ops.filter((o) => o.kind === "persist").length;
  assert.equal(persistCount, 0, "MWS: EffectClass.None tools must write 0 gates");

  const midSnapshot = nc.snapshot(h);
  const midSummary = resumeWasm.inspect(midSnapshot);
  assert.deepEqual(midSummary, nc.resumeInspect(midSnapshot));
  assert.equal(midSummary.phase, "AwaitingTools");
  assert.equal(midSummary.total_gates_written, 0);

  ops = nc.complete(h, { kind: "tool", call_id: "tc_b", body: "BAR", now_ms: 1002 });
  assert.ok(!ops.some(o => o.kind === "persist" || o.kind === "http"));
  ops = nc.complete(h, { kind: "tool", call_id: "tc_a", body: "FOO", now_ms: 1003 });
  persistCount += ops.filter((o) => o.kind === "persist").length;
  const http2 = ops.find((o) => o.kind === "http");
  const r2 = await fetch(http2.url, { method: "POST", body: http2.body });
  ops = nc.complete(h, { kind: "http", op_id: http2.op_id, status: r2.status, body: await r2.text(), now_ms: 1004 });
  persistCount += ops.filter((o) => o.kind === "persist").length;
  assert.equal(persistCount, 1, "MWS: entire multi-tool read-only turn writes exactly 1 Reply gate");
  assert.equal(ops.find((o) => o.kind === "done").text, "Read both files cleanly.");

  const endSummary = resumeWasm.inspect(nc.snapshot(h));
  assert.equal(endSummary.total_gates_written, 1);
  assert.ok(endSummary.total_cost_usd > 0);
  nc.close(h);

  // --- Test B: External Code Mode tool -> Effect gate + Crash Recovery Unknown ---
  const first = CfLease.begin(sqlHost, { holder: "w1", turnId: "do-1", ttlMs: 100, nowMs: 1000 });
  assert.equal(first.status, "leased");
  let doState = new Uint8Array(0);
  let step = nc.drive(doState, {
    mode: "command",
    config: {
      provider: resolveWireProvider("claude", "gpt-6.2-sol"),
      model: "gpt-6.2-sol",
      base_url: `${baseUrl}/v1`,
      code_mode: true,
      tools: [{ name: "exec", description: "Code Mode", input_schema_json: "{}", effect: "External" }],
    },
    command: { kind: "prompt", id: "do-1", text: "run code mode", now_ms: 1000 },
  });
  doState = step.state;
  const dh1 = step.ops.find((o) => o.kind === "http");
  const dr1 = await fetch(dh1.url, { method: "POST", body: dh1.body });
  step = nc.drive(doState, {
    mode: "complete",
    completion: { kind: "http", op_id: dh1.op_id, status: dr1.status, body: await dr1.text(), now_ms: 1010 },
  });
  doState = step.state;
  assert.equal(step.ops.filter((o) => o.kind === "persist").length, 1, "External tool MUST flush Effect gate");
  const tool = step.ops.find(o => o.kind === "tool");
  assert.equal(tool.is_code_mode, true);
  assert.equal(resumeWasm.inspect(doState).unresolved_count, 1);
  const hand = { holder: "w1", turn_id: "do-1", epoch: first.epoch, effect_class: "External", call_id: tool.call_id };
  const gate = step.ops.find(o => o.kind === "persist").records[0];
  CfSql.writeGateWithSpill(sqlHost, { seq: gate.seq, turnId: gate.turn_id, kind: gate.kind,
    key: gate.key, payload: gate.payload_json, expectedEpoch: first.epoch });
  CfSql.writeBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT, doState, { expectedEpoch: first.epoch });
  assert.equal(CfLease.validateHandExecute(sqlHost, { ...hand, nowMs: 1011 }).ok, true);
  // Lose both the host connection and the live engine with the Effect unresolved.
  sqlHost.close();
  sqlHost = await createRealSqliteHost();
  CfSql.initMwsSchema(sqlHost);
  const cold = new NanocodeWasm(mainMod);
  assert.equal(resumeWasm.inspect(CfSql.readBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT)).unresolved_count, 1);
  assert.equal(CfLease.begin(sqlHost, { holder: "w1", turnId: "do-1", nowMs: 1012 }).status, "busy");
  const takeover = { holder: "w2", turnId: "recovery", ttlMs: 1000 };
  assert.equal(CfLease.begin(sqlHost, { ...takeover, nowMs: 1099 }).status, "busy");
  assert.equal(CfLease.validateHandExecute(sqlHost, { ...hand, nowMs: 1100 }).code, "lease_expired");
  const second = CfLease.begin(sqlHost, { ...takeover, nowMs: 1100 });
  assert.equal(second.status, "leased");
  assert.equal(second.epoch, first.epoch + 1);
  assert.equal(CfLease.validateHandExecute(sqlHost, { ...hand, nowMs: 1101 }).code, "stale_epoch");
  assert.equal(CfLease.release(sqlHost, { ...hand, nowMs: 1102 }).released, false);
  assert.throws(() => CfSql.writeBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT, new Uint8Array(),
    { expectedEpoch: first.epoch }), CfSql.EpochFenceError);
  step = cold.drive(CfSql.readBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT),
    { mode: "command", command: { kind: "alarm", now_ms: 1103 } });
  doState = step.state;
  assert.equal(step.ops.filter((o) => o.kind === "tool").length, 0, "MUST NOT replay uncertain tool");
  const dh2 = step.ops.find((o) => o.kind === "http");
  assert.ok(dh2.body.includes("outcome unknown"));
  const dr2 = await fetch(dh2.url, { method: "POST", body: dh2.body });
  step = cold.drive(doState, {
    mode: "complete",
    completion: { kind: "http", op_id: dh2.op_id, status: dr2.status, body: await dr2.text(), now_ms: 1104 },
  });
  assert.equal(step.ops.find((o) => o.kind === "done").text, "Codex turn done.");
  CfSql.writeBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT, step.state, { expectedEpoch: second.epoch });
  assert.equal(CfLease.release(sqlHost, { epoch: second.epoch, holder: "w2", nowMs: 1105 }).released, true);
  const third = CfLease.begin(sqlHost, { holder: "w3", nowMs: 1106 });
  assert.equal(third.epoch, second.epoch + 1);

  // Cold-start a third provider from a real three-chunk SQLite checkpoint.
  let seed = 37;
  const data = new Uint8Array(4_206_649);
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = 65 + (seed >>> 28);
  }
  const gem = nc.open({ provider: resolveWireProvider("antigravity", "gemini-4-neon"),
    model: "gemini-4-neon", base_url: baseUrl, system_prompt: new TextDecoder().decode(data) });
  const snapshot = nc.snapshot(gem);
  nc.close(gem);
  CfSql.writeBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT, snapshot, { expectedEpoch: third.epoch });
  const pieces = CfSql.queryRaw(sqlHost, "SELECT COUNT(*) FROM mws_spill WHERE gate_seq = ?", CfSql.ROOT_STATE_SLOT)[0][0];
  assert.equal(pieces, 3);
  const restored = CfSql.readBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT);
  assert.ok(Buffer.from(restored).equals(snapshot), "checkpoint bytes changed");
  const handle = cold.restore(restored);
  const op = cold.command(handle, { kind: "prompt", id: "gem", text: "check", now_ms: 1200 }).find(o => o.kind === "http");
  assert.ok(op, "resizing the output buffer must not lose the HTTP request");
  assert.deepEqual(cold.poll(handle), []);
  const response = await fetch(op.url, { method: "POST", body: op.body });
  assert.deepEqual(paths, ["/v1/messages", "/v1/messages", "/v1/responses", "/v1/responses", "/models/gemini-4-neon:generateContent"]);
  const reply = cold.complete(handle, { kind: "http", op_id: op.op_id, status: response.status, body: await response.text(), now_ms: 1201 });
  assert.equal(reply.find(o => o.kind === "done").text, "Gemini done");
  cold.close(handle);

  const applied = nc.liquid(new Uint8Array(), { kind: "apply", shell: { title: "Notebook" }, now_ms: 1300 });
  assert.equal(applied.reply.ok, true);
  CfSql.writeBlobWithSpill(sqlHost, -4, applied.state);
  sqlHost.close();
  sqlHost = await createRealSqliteHost();
  const loaded = new NanocodeWasm(mainMod).liquid(CfSql.readBlobWithSpill(sqlHost, -4), { kind: "inspect" });
  assert.equal(loaded.reply.state.shell.title, "Notebook");
  assert.equal(loaded.reply.revision, 1);

  // --- Test C: WorkspaceFs BLAKE3 CAS + LoaderCells WorkspaceBash ---
  const cas = CfCas.memoryCas();
  const wasmVfs = CfLoader.createSqlWorkspaceFs(nc, sqlHost);
  await wasmVfs.write("src/app.txt", "hello world\nblood nanocode\n");
  const copied = await CfLoader.runCodeModeCell({ fs: wasmVfs, cas, allowInProcessFallback: true,
    code: `const saved = await copy("src/app.txt", "cas:"); return copy(saved.to, "src/restored.txt");` });
  assert.equal(copied.ok, true, copied.error);
  const bashOut = await CfLoader.runWorkspaceBash("grep blood src/restored.txt", CfLoader.createSqlWorkspaceFs(cold, sqlHost));
  assert.equal(bashOut.exit_code, 0);
  assert.ok(bashOut.stdout.includes("blood nanocode"));
  assert.equal((await wasmVfs.read("src/restored.txt")).content, "hello world\nblood nanocode\n");

  // --- Test D: 100-turn Hot-Handle MWS WASM Benchmark ---
  const benchInst = new NanocodeWasm(mainMod);
  const N = 100;
  const bh = benchInst.open({
    provider: "Anthropic",
    model: "claude-opus-4-6",
    base_url: baseUrl,
    tools: [{ name: "Read", description: "Read", input_schema_json: "{}", effect: "None" }],
  });
  const mockSseTool = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Read"}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"a\\"}"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":10}}\n\n';
  const mockDone = '{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":50,"output_tokens":5}}';
  let benchPersists = 0;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    let bops = benchInst.command(bh, { kind: "prompt", id: `m-${i}`, text: `turn ${i}`, now_ms: 1000 + i });
    benchPersists += bops.filter((o) => o.kind === "persist").length;
    const h1 = bops.find((o) => o.kind === "http");
    bops = benchInst.complete(bh, { kind: "http", op_id: h1.op_id, status: 200, body: mockSseTool, now_ms: 1001 + i });
    benchPersists += bops.filter((o) => o.kind === "persist").length;
    const t1 = bops.find((o) => o.kind === "tool");
    bops = benchInst.complete(bh, { kind: "tool", call_id: t1.call_id, body: "contents", now_ms: 1002 + i });
    benchPersists += bops.filter((o) => o.kind === "persist").length;
    const h2 = bops.find((o) => o.kind === "http");
    bops = benchInst.complete(bh, { kind: "http", op_id: h2.op_id, status: 200, body: mockDone, now_ms: 1003 + i });
    benchPersists += bops.filter((o) => o.kind === "persist").length;
    assert.ok(bops.find((o) => o.kind === "done"));
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(benchPersists, N, "MWS: 100 read-only multi-step turns emit exactly 100 Reply gates (1/turn)");
  const finalSnap = benchInst.snapshot(bh);
  const wasmMemKB = Math.round(benchInst.memoryBytes() / 1024);
  benchInst.close(bh);

  console.log(JSON.stringify({
    status: "ALL_PASSED",
    main_wasm_imports: 0,
    resume_wasm_imports: 0,
    cf_spill_pieces: pieces,
    http_mock_requests: paths.length,
    mws_bench_turns: N,
    mws_bench_gates_written: benchPersists,
    bench_total_ms: Number(elapsedMs.toFixed(2)),
    bench_per_turn_us: Number(((elapsedMs * 1000) / N).toFixed(1)),
    wasm_linear_memory_kb: wasmMemKB,
    checkpoint_100_turns_bytes: finalSnap.length,
  }, null, 2));
} finally {
  server.close();
  sqlHost.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
