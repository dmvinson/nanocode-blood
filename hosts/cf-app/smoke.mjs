// Exercise the Worker over loopback HTTP, compiled Wasm and SQLite.

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createLocalServer } from "./local-server.mjs";
import { begin, readLeaseRow } from "../cloudflare/Lease.ts";

const { server, env, states, evict } = createLocalServer();
delete env.ANTHROPIC_API_KEY;
delete env.OPENAI_API_KEY;
delete env.GEMINI_API_KEY;
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const base = "http://127.0.0.1:" + port;
const timings = {};

async function timedFetch(label, path, init) {
  const t0 = performance.now();
  const res = await fetch(base + path, init);
  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  timings[label] = elapsedMs;
  return res;
}

async function readEvents(res) {
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  return (await res.text()).trim().split("\n\n").map(frame => {
    const [event, data] = frame.split("\n");
    return { ...JSON.parse(data.slice(6)), event: event.slice(7) };
  });
}

try {
  // The chat shell and legacy playground have separate routes.
  const uiRes = await timedFetch("GET /", "/");
  assert.equal(uiRes.status, 200);
  assert.ok((uiRes.headers.get("content-type") || "").includes("text/html"));
  const html = await uiRes.text();
  assert.ok(html.includes("<title>nanocode-blood</title>"));
  assert.match(html, /<script type="module" src="\/chatgpt.js">/);
  const bundle = await timedFetch("bundle", "/chatgpt.js");
  assert.equal(bundle.status, 200);
  assert.match(bundle.headers.get("content-type"), /javascript/);
  assert.ok((await bundle.text()).includes("/chat"));
  const legacy = await timedFetch("legacy", "/legacy");
  assert.equal(legacy.status, 200);
  assert.match(await legacy.text(), /<title>Nanocode Blood · Edge Playground<\/title>/);
  assert.ok(!html.includes("https://cdn."), "UI must have zero external CDN requests");

  // 2. GET /api/health
  const healthRes = await timedFetch("GET /api/health", "/api/health");
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.wasm_imports, 0);
  assert.equal(health.resume_wasm_imports, 0);
  assert.ok(health.wasm_bytes > 100_000);
  assert.ok(health.resume_wasm_bytes > 50_000);

  // 3. POST /api/session/:id/turn (Read-Only -> 1 Reply Gate + External -> 2 Gates)
  const turnRoRes = await timedFetch("POST /turn (RO)", "/api/session/smoke-1/turn", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Read config.json", preset: "readonly", mode: "demo" }),
  });
  assert.equal(turnRoRes.status, 200);
  const turnRo = await turnRoRes.json();
  assert.equal(turnRo.ok, true);
  assert.equal(turnRo.gates_written, 1, "RO turn must write exactly 1 Reply gate");
  assert.equal(turnRo.mws_gate_kind, "Reply");
  assert.equal(turnRo.checkpoint_taken, false, "RO turn between keyframes must skip full snapshot");
  assert.ok(turnRo.reply.length > 0);

  const turnExtRes = await timedFetch("POST /turn (External)", "/api/session/smoke-1/turn", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Deploy worker", preset: "external", mode: "demo" }),
  });
  assert.equal(turnExtRes.status, 200);
  const turnExt = await turnExtRes.json();
  assert.equal(turnExt.ok, true);
  assert.equal(turnExt.gates_written, 2, "External turn must write Effect + Reply gates");
  assert.equal(turnExt.mws_gate_kind, "Effect+Reply");
  assert.equal(turnExt.checkpoint_taken, true);

  // 4. POST /api/session/:id/stream (SSE token-by-token + gate commit)
  const streamRes = await timedFetch("POST /stream (SSE)", "/api/session/smoke-1/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Stream summary", preset: "readonly", mode: "demo" }),
  });
  assert.equal(streamRes.status, 200);
  const stream = await readEvents(streamRes);
  assert.ok(!stream.some(e => e.event === "error"));
  assert.deepEqual(stream.filter(e => e.event === "gate").map(e => e.kind), ["Reply"]);
  assert.equal(stream.at(-1).event, "done");
  assert.equal(stream.at(-1).ok, true);
  assert.match(stream.at(-1).reply, /Stream summary/);
  assert.equal(stream.filter(e => e.event === "token").map(e => e.text).join(""), stream.at(-1).reply);

  // 5. POST /api/session/:id/crash-recover
  const crashRes = await timedFetch("POST /crash-recover", "/api/session/smoke-crash/crash-recover", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(crashRes.status, 200);
  const crash = await crashRes.json();
  assert.equal(crash.ok, true);
  assert.equal(crash.replayed_tools, 0, "Crash recovery MUST NOT replay uncertain External tool");
  assert.equal(crash.unknown_outcome_injected, true);
  assert.equal(crash.stale_epoch_rejected, true);
  assert.equal(crash.stale_hand_verdict.code, "stale_epoch");
  assert.equal(crash.recovered_from_crash, true);
  assert.match(crash.final_reply, /UNKNOWN_OUTCOME/);
  assert.equal(crash.epoch_after, crash.epoch_before + 1);
  assert.equal(crash.resume_inspect.phase, "AwaitingTools");
  assert.equal(crash.resume_inspect.unresolved_count, 1);

  // 6. POST /api/session/:id/spill-test (2.2 MiB chunking + BLAKE3 reassembly)
  const spillRes = await timedFetch("POST /spill-test (2.2 MiB)", "/api/session/smoke-spill/spill-test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(spillRes.status, 200);
  const spill = await spillRes.json();
  assert.equal(spill.ok, true);
  assert.equal(spill.value_limit_bytes, 2_097_152);
  assert.equal(spill.spill_chunks, 2);
  assert.equal(spill.reported_chunks, 2);
  // b3sum on 2,306,867 low bytes of xorshift32, seed 0x12345678.
  assert.equal(spill.blake3_read, "9bb65f16efbd4bf103d396dbd745403a33a37813d1a59b37b9c553286dffb638");
  assert.equal(spill.byte_exact, true);
  assert.equal(spill.blake3_written, spill.blake3_read);

  // 7. POST /api/session/:id/bench (50-turn interleaved inside DO)
  const benchRes = await timedFetch("POST /bench (50 turns)", "/api/session/smoke-bench/bench", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ turns: 50 }),
  });
  assert.equal(benchRes.status, 200);
  const bench = await benchRes.json();
  assert.equal(bench.ok, true);
  assert.equal(bench.total_gates, 50);
  assert.ok(bench.memory_median_us > 0);
  assert.ok(bench.durable_median_us > 0);

  // 8. POST /api/board/:id/op (DAG create/claim/fence/complete/unblock)
  const boardRes = await timedFetch("POST /board/op (demo)", "/api/board/smoke-board/op", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "demo" }),
  });
  assert.equal(boardRes.status, 200);
  const board = await boardRes.json();
  assert.equal(board.ok, true);
  assert.equal(board.stale_epoch_rejected, true);
  assert.equal(board.unblocked_task, "t2");
  assert.equal(board.tasks.length, 3);

  // 9. POST /api/vfs/:id/op (WASM VFS + BLAKE3 CAS + Workspace Bash)
  const vfsRes = await timedFetch("POST /vfs/op (demo)", "/api/vfs/smoke-vfs/op", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "demo" }),
  });
  assert.equal(vfsRes.status, 200);
  const vfs = await vfsRes.json();
  assert.equal(vfs.ok, true);
  assert.equal(vfs.files.length, 3);
  assert.ok(vfs.bash.stdout.includes("nanocode-blood"));
  assert.equal(vfs.files[0].digest_hex.length, 64);

  // Legacy playground HTTP contract only. Actual plan auth is exercised below.
  const authRes = await timedFetch("POST /auth/simulate", "/api/auth/simulate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(authRes.status, 200);
  assert.equal((await authRes.json()).ok, true);

  const session = "/api/session/chat-smoke";
  async function request(path, body) {
    const res = await timedFetch(path, session + path, body && {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, path);
    return path === "/chat" ? readEvents(res) : res.json();
  }
  const plans = await timedFetch("plans", "/plans");
  assert.equal(plans.status, 200);
  assert.equal((await plans.json()).codex.state, "signed_out");
  const denied = await request("/chat", { provider: "codex", prompt: "hello" });
  assert.deepEqual(denied.map(e => e.event), ["auth_required", "text", "turn"]);
  assert.equal(denied[0].provider, "codex");

  const applied = await request("/liquid/apply", { extensions: [{ id: "notes", slot: "panel" }] });
  assert.equal(applied.state.shell.layout_mode, "split");
  assert.equal(applied.state.revision, 1);
  await request("/liquid/state", { action: "set", key: "count", value: 7 });
  await request("/liquid/apply", { remove_extensions: ["notes"] });
  evict();
  const saved = await request("/liquid");
  assert.equal(saved.kv.count, 7);
  assert.deepEqual(saved.extensions, []);
  assert.equal((await request("/liquid/rollback", { to_revision: 1 })).rolled_back_to, 1);
  assert.equal((await request("/liquid")).extensions[0].id, "notes");

  // Only the external Workers AI binding is scripted. Read on a cold object.
  const content = "x".repeat(16384) + "!";
  const results = [];
  env.AI = { async run(model, { messages }) {
    const last = messages.at(-1);
    if (last.role === "tool") {
      results.push(last.content);
      return Response.json({ response: "received" });
    }
    const name = last.content;
    const args = { file_path: "notes.txt", ...(name === "Write" && { content }) };
    return Response.json({ tool_calls: [{ id: name, name, arguments: args }] });
  } };
  for (const prompt of ["Write", "Read"]) {
    const events = await request("/chat", { prompt, provider: "workers-ai" });
    assert.deepEqual(events.map(e => e.event), ["tool_start", "tool_end", "text", "turn"]);
    assert.equal(events[1].is_error, false, events[1].result);
    assert.equal(events.at(-1).status, "completed");
    assert.equal(events.at(-1).gates, prompt === "Write" ? 2 : 1);
    if (prompt === "Write") evict();
  }
  assert.equal(results[1].length, content.length);
  assert.equal(results[1], content);

  // Another worker takes over at expiry. Neither the warm nor cold handler
  // may contact a provider while the new holder owns the session.
  const storage = states.get("session:chat-smoke").storage;
  const sql = { exec: storage.sql.exec, transactionSync: storage.transactionSync };
  begin(sql, { holder: "recovery", nowMs: readLeaseRow(sql).lease_expires_ms });
  let calls = 0;
  env.AI = { async run() { calls++; return Response.json({ response: "unexpected" }); } };
  for (const boot of ["warm", "cold"]) {
    if (boot === "cold") evict();
    const busy = await timedFetch(boot, session + "/chat", {
      method: "POST", body: JSON.stringify({ prompt: "blocked", provider: "workers-ai" }),
    });
    assert.equal(busy.status, 409, boot);
    assert.equal((await busy.json()).error, "busy");
    assert.equal(calls, 0);
  }

  console.log(JSON.stringify({
    status: "LOCAL_WORKER_SMOKE_PASSED",
    timings_ms: timings,
    health: {
      wasm_bytes: health.wasm_bytes,
      wasm_gzip_bytes: health.wasm_gzip_bytes,
      resume_wasm_bytes: health.resume_wasm_bytes,
      resume_wasm_gzip_bytes: health.resume_wasm_gzip_bytes,
      cold_start_us: health.cold_start_us,
      wasm_imports: health.wasm_imports,
    },
    bench: {
      turns: bench.turns,
      memory_median_us: bench.memory_median_us,
      durable_median_us: bench.durable_median_us,
      durability_overhead_us: bench.durability_overhead_us,
      durability_overhead_pct: bench.durability_overhead_pct,
      total_gates: bench.total_gates,
      wasm_linear_kb: bench.wasm_linear_kb,
    },
    crash_recover: {
      epoch_before: crash.epoch_before,
      epoch_after: crash.epoch_after,
      resume_inspect_us: crash.resume_inspect_us,
      replayed_tools: crash.replayed_tools,
      stale_epoch_rejected: crash.stale_epoch_rejected,
    },
    spill_test: {
      payload_bytes: spill.payload_bytes,
      spill_chunks: spill.spill_chunks,
      byte_exact: spill.byte_exact,
      blake3: spill.blake3_written,
      write_ms: spill.write_ms,
      read_ms: spill.read_ms,
    },
  }, null, 2));
} finally {
  server.close();
}
