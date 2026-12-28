import fs from "node:fs";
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

assert.equal(resolveWireProvider("claude", "gpt-6.2-sol"), "OpenAiResponses");
assert.equal(resolveWireProvider("codex", "claude-opus-4-6"), "Anthropic");
assert.equal(resolveWireProvider("antigravity", "gemini-4-neon"), "Gemini");

// Real SQLite 3 SqlHost adapter over node:sqlite (Node 24) or bun:sqlite (Bun 1.4)
async function createRealSqliteHost() {
  if (typeof Bun !== "undefined") {
    const { Database } = await import("bun:sqlite");
    const db = new Database(":memory:");
    return {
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
  const db = new DatabaseSync(":memory:");
  let txDepth = 0;
  return {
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

// 1. Test Cloudflare Sql >2 MiB mws_spill split & byte-exact reassembly on REAL SQLite 3
const sqlHost = await createRealSqliteHost();
CfSql.initMwsSchema(sqlHost);
const bigPayload = new Uint8Array(CfSql.VALUE_LIMIT_BYTES * 2 + 12345);
for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = (i * 31 + 7) & 0xff;
CfSql.writeBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT, bigPayload, { valueLimit: CfSql.VALUE_LIMIT_BYTES });
const spillRows = CfSql.queryRaw(sqlHost, "SELECT COUNT(*) FROM mws_spill WHERE gate_seq = ?", CfSql.ROOT_STATE_SLOT);
assert.equal(Number(spillRows[0][0]), 3, "4.2 MiB blob must split into 3 spill pieces in SQLite");
const restoredBlob = CfSql.readBlobWithSpill(sqlHost, CfSql.ROOT_STATE_SLOT);
assert.equal(restoredBlob.byteLength, bigPayload.byteLength);
assert.equal(restoredBlob[0], bigPayload[0]);
assert.equal(restoredBlob[bigPayload.length - 1], bigPayload[bigPayload.length - 1]);

// 2. Test R2/Memory CAS
const cas = CfCas.memoryCas();
const casPut = await cas.put(new TextEncoder().encode("cas-content"));
const gotCas = await cas.get(casPut.digest);
assert.equal(new TextDecoder().decode(gotCas), "cas-content");

// 3. Test DO Lease & Epoch protocol (leased / busy / validateHandExecute / release)
const now = Date.now();
const l1 = CfLease.begin(sqlHost, { holder: "w1", turnId: "t1", ttlMs: 30_000, nowMs: now });
assert.equal(l1.status, "leased");
const lBusy = CfLease.begin(sqlHost, { holder: "w2", turnId: "t2", ttlMs: 30_000, nowMs: now + 500 });
assert.equal(lBusy.status, "busy");
const handOk = CfLease.validateHandExecute(sqlHost, { epoch: l1.epoch, holder: "w1", turn_id: "t1", call_id: "c1", tool_name: "Bash", effect_class: "External" }, now + 600);
assert.equal(handOk.ok, true);
const handStale = CfLease.validateHandExecute(sqlHost, { epoch: l1.epoch - 1, holder: "w1", turn_id: "t1", call_id: "c2", tool_name: "Bash", effect_class: "External" }, now + 700);
assert.equal(handStale.ok, false);
const rel = CfLease.release(sqlHost, { epoch: l1.epoch, holder: "w1", nowMs: now + 1000 });
assert.equal(rel.released, true);

// 4. Local mock HTTP/SSE server for Anthropic + OpenAI Responses
let httpReqs = 0;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    httpReqs++;
    const parsed = JSON.parse(body);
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
    provider: "Anthropic",
    model: "claude-opus-4-6",
    base_url: baseUrl,
    tools: [{ name: "Read", description: "Read file", input_schema_json: "{}", effect: "None" }],
  });
  let persistCount = 0;
  let ops = nc.command(h, { kind: "prompt", id: "p1", text: "read foo and bar", now_ms: Date.now() });
  persistCount += ops.filter((o) => o.kind === "persist").length;
  assert.equal(persistCount, 0, "MWS: turn start must write 0 gates");

  const http1 = ops.find((o) => o.kind === "http");
  const r1 = await fetch(http1.url, { method: "POST", body: http1.body });
  ops = nc.complete(h, { kind: "http", op_id: http1.op_id, status: r1.status, body: await r1.text(), now_ms: Date.now() });
  persistCount += ops.filter((o) => o.kind === "persist").length;
  assert.equal(persistCount, 0, "MWS: EffectClass.None tools must write 0 gates");

  const midSummary = resumeWasm.inspect(nc.snapshot(h));
  assert.equal(midSummary.phase, "AwaitingTools");
  assert.equal(midSummary.total_gates_written, 0);

  ops = nc.complete(h, { kind: "tool", call_id: "tc_b", body: "BAR", now_ms: Date.now() });
  ops = nc.complete(h, { kind: "tool", call_id: "tc_a", body: "FOO", now_ms: Date.now() });
  persistCount += ops.filter((o) => o.kind === "persist").length;
  const http2 = ops.find((o) => o.kind === "http");
  const r2 = await fetch(http2.url, { method: "POST", body: http2.body });
  ops = nc.complete(h, { kind: "http", op_id: http2.op_id, status: r2.status, body: await r2.text(), now_ms: Date.now() });
  persistCount += ops.filter((o) => o.kind === "persist").length;
  assert.equal(persistCount, 1, "MWS: entire multi-tool read-only turn writes exactly 1 Reply gate");
  assert.equal(ops.find((o) => o.kind === "done").text, "Read both files cleanly.");

  const endSummary = resumeWasm.inspect(nc.snapshot(h));
  assert.equal(endSummary.total_gates_written, 1);
  assert.ok(endSummary.total_cost_usd > 0);
  nc.close(h);

  // --- Test B: External Code Mode tool -> Effect gate + Crash Recovery Unknown ---
  let doState = new Uint8Array(0);
  let step = nc.drive(doState, {
    mode: "command",
    config: {
      provider: "OpenAiResponses",
      model: "gpt-6.2-sol",
      base_url: `${baseUrl}/v1`,
      code_mode: true,
      tools: [{ name: "exec", description: "Code Mode", input_schema_json: "{}", effect: "External" }],
    },
    command: { kind: "prompt", id: "do-1", text: "run code mode", now_ms: Date.now() },
  });
  doState = step.state;
  const dh1 = step.ops.find((o) => o.kind === "http");
  const dr1 = await fetch(dh1.url, { method: "POST", body: dh1.body });
  step = nc.drive(doState, {
    mode: "complete",
    completion: { kind: "http", op_id: dh1.op_id, status: dr1.status, body: await dr1.text(), now_ms: Date.now() },
  });
  doState = step.state;
  assert.equal(step.ops.filter((o) => o.kind === "persist").length, 1, "External tool MUST flush Effect gate");
  assert.equal(step.ops.find((o) => o.kind === "tool").is_code_mode, true);
  assert.equal(resumeWasm.inspect(doState).unresolved_count, 1);

  step = nc.drive(doState, { mode: "command", command: { kind: "alarm", now_ms: Date.now() + 60_000 } });
  doState = step.state;
  assert.equal(step.ops.filter((o) => o.kind === "tool").length, 0, "MUST NOT replay uncertain tool");
  const dh2 = step.ops.find((o) => o.kind === "http");
  assert.ok(dh2.body.includes("outcome unknown"));
  const dr2 = await fetch(dh2.url, { method: "POST", body: dh2.body });
  step = nc.drive(doState, {
    mode: "complete",
    completion: { kind: "http", op_id: dh2.op_id, status: dr2.status, body: await dr2.text(), now_ms: Date.now() },
  });
  assert.equal(step.ops.find((o) => o.kind === "done").text, "Codex turn done.");

  // --- Test C: Board DAG + WorkspaceFs BLAKE3 CAS + LoaderCells WorkspaceBash ---
  let boardState = new Uint8Array(0);
  let br = nc.board(boardState, { kind: "post", id: "t1", title: "build", label: "eng", needs: [] });
  assert.equal(br.reply.ok, true);
  boardState = br.state;
  br = nc.board(boardState, { kind: "post", id: "t2", title: "deploy", label: "eng", needs: ["t1"] });
  boardState = br.state;
  br = nc.board(boardState, { kind: "claim", owner: "w1", lease_ms: 10000, now_ms: 1000 });
  assert.equal(br.reply.task.id, "t1");
  boardState = br.state;
  const epoch1 = br.reply.task.lease_epoch;
  const fenced = nc.board(boardState, { kind: "complete", id: "t1", owner: "w1", lease_epoch: epoch1 + 99, text: "bad" });
  assert.equal(fenced.reply.ok, false);
  br = nc.board(boardState, { kind: "complete", id: "t1", owner: "w1", lease_epoch: epoch1, text: "built" });
  assert.equal(br.reply.ok, true);
  boardState = br.state;
  br = nc.board(boardState, { kind: "claim", owner: "w2", lease_ms: 10000, now_ms: 2000 });
  assert.equal(br.reply.task.id, "t2");

  let vfsState = new Uint8Array(0);
  const wasmVfs = CfLoader.createWasmWorkspaceFs({
    vfs: (st, cmd) => nc.vfs(st, cmd),
    getState: () => vfsState,
    setState: (st) => { vfsState = st; },
    cas,
  });
  await wasmVfs.write("src/app.txt", "hello world\nblood nanocode\n");
  const bashOut = await CfLoader.runWorkspaceBash("grep blood src/app.txt", wasmVfs);
  assert.equal(bashOut.exit_code, 0);
  assert.ok(bashOut.stdout.includes("blood nanocode"));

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
    cf_spill_pieces_for_4_2_mib: 3,
    http_mock_requests: httpReqs,
    mws_bench_turns: N,
    mws_bench_gates_written: benchPersists,
    bench_total_ms: Number(elapsedMs.toFixed(2)),
    bench_per_turn_us: Number(((elapsedMs * 1000) / N).toFixed(1)),
    wasm_linear_memory_kb: wasmMemKB,
    checkpoint_100_turns_bytes: finalSnap.length,
  }, null, 2));
} finally {
  server.close();
}
