// End-to-end smoke test for hosts/cf-app: starts local-server.mjs, hits ALL 9 API endpoints + UI,
// asserts every response & invariant, and prints real measured latencies.

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createLocalServer } from "./local-server.mjs";

const { server } = createLocalServer();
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

try {
  // 1. GET / -> Edge Playground HTML UI
  const uiRes = await timedFetch("GET /", "/");
  assert.equal(uiRes.status, 200);
  assert.ok((uiRes.headers.get("content-type") || "").includes("text/html"));
  const html = await uiRes.text();
  assert.ok(html.includes("Nanocode Blood"), "UI must contain title");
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

  // 4. POST /api/session/:id/stream (SSE token-by-token + gate commit)
  const streamRes = await timedFetch("POST /stream (SSE)", "/api/session/smoke-1/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Stream summary", preset: "readonly", mode: "demo" }),
  });
  assert.equal(streamRes.status, 200);
  assert.ok((streamRes.headers.get("content-type") || "").includes("text/event-stream"));
  const sseBody = await streamRes.text();
  assert.ok(sseBody.includes("event: gate"), "SSE must emit gate event");
  assert.ok(sseBody.includes("event: token"), "SSE must emit token events");
  assert.ok(sseBody.includes("event: done"), "SSE must emit done event");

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
  assert.equal(spill.spill_chunks, 2);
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

  // 10. POST /api/auth/simulate (all 9 methods + 429/401/529 failover)
  const authRes = await timedFetch("POST /auth/simulate", "/api/auth/simulate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: "smoke-auth", inject_errors: [429, 401, 529] }),
  });
  assert.equal(authRes.status, 200);
  const auth = await authRes.json();
  assert.equal(auth.ok, true);
  assert.equal(auth.methods_count, 9);
  assert.equal(auth.failover_trace.length, 3);
  assert.equal(auth.final_credential.state, "healthy");

  console.log(JSON.stringify({
    status: "ALL_9_ENDPOINTS_AND_UI_PASSED",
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
