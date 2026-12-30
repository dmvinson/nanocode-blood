#!/usr/bin/env node
/**
 * bench/compare.mjs — Rigorous head-to-head benchmark suite for nanocode-blood.
 *
 * Measures:
 *   1. Artifact sizes (raw & gzip) vs zeptos (budgets.zon) & nanocode (Rust)
 *   2. Cold startup latency (median, min, p95 ms) & Peak RSS (KB) via vfork+execv+wait4 (bench/measure.c)
 *   3. Interleaved durability overhead (memory vs glog vs sqlite, auto-detecting CLI flags)
 *   4. Interleaved WASM throughput in BOTH Node 24 and Bun 1.4.4
 *      (cold compile+instantiate, nc_open, 100-turn MWS engine loop, split resume inspect, linear memory)
 *
 * Outputs:
 *   - bench/results.json
 *   - bench/REPORT.md
 *
 * Usage:
 *   node bench/compare.mjs [--rounds 9] [--durability-rounds 5] [--wasm-rounds 5] [--turns 100] [--quick] [--json]
 */

import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const BENCH_DIR = __dirname;
const MEASURE_SRC = path.join(BENCH_DIR, "measure.c");
const MEASURE_BIN = path.join(BENCH_DIR, "measure");
const ZEPTOS_BUDGETS_PATH = "/tmp/ref/zeptos/bench/budgets.zon";

function parseArgs(argv) {
  const opts = {
    wasmWorker: false,
    quick: false,
    json: false,
    rounds: 9,
    durabilityRounds: 5,
    wasmRounds: 5,
    turns: 100,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--wasm-worker") opts.wasmWorker = true;
    else if (a === "--quick") opts.quick = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--rounds" && argv[i + 1]) opts.rounds = Math.max(1, parseInt(argv[++i], 10));
    else if (a === "--durability-rounds" && argv[i + 1]) opts.durabilityRounds = Math.max(1, parseInt(argv[++i], 10));
    else if (a === "--wasm-rounds" && argv[i + 1]) opts.wasmRounds = Math.max(1, parseInt(argv[++i], 10));
    else if (a === "--turns" && argv[i + 1]) opts.turns = Math.max(1, parseInt(argv[++i], 10));
  }
  if (opts.quick) {
    opts.rounds = Math.min(opts.rounds, 5);
    opts.durabilityRounds = Math.min(opts.durabilityRounds, 3);
    opts.wasmRounds = Math.min(opts.wasmRounds, 3);
    opts.turns = Math.min(opts.turns, 50);
  }
  return opts;
}

function round3(v) { return Math.round(v * 1000) / 1000; }
function round2(v) { return Math.round(v * 100) / 100; }

function stats(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return { n: 0, min: null, median: null, mean: null, p95: null, max: null };
  const sorted = [...nums].sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p95Idx = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  const mean = sorted.reduce((acc, x) => acc + x, 0) / n;
  return {
    n,
    min: round3(sorted[0]),
    median: round3(median),
    mean: round3(mean),
    p95: round3(sorted[p95Idx]),
    max: round3(sorted[n - 1]),
  };
}

function fmtBytesShort(bytes) {
  if (bytes == null) return "n/a";
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(2) + " MB";
  if (bytes >= 1e3) return (bytes / 1e3).toFixed(1) + " KB";
  return bytes + " B";
}

function runWasmWorker(turns) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const mainBytes = fs.readFileSync(path.join(DIST_DIR, "nanocode.wasm"));
  const resumeBytes = fs.readFileSync(path.join(DIST_DIR, "nanocode_resume.wasm"));

  const tCompile0 = performance.now();
  const mainMod = new WebAssembly.Module(mainBytes);
  const mainInst = new WebAssembly.Instance(mainMod);
  const mainCompileInstantiateMs = performance.now() - tCompile0;

  const tResCompile0 = performance.now();
  const resumeMod = new WebAssembly.Module(resumeBytes);
  const resumeInst = new WebAssembly.Instance(resumeMod);
  const resumeCompileInstantiateMs = performance.now() - tResCompile0;

  const mainImports = WebAssembly.Module.imports(mainMod).length;
  const resumeImports = WebAssembly.Module.imports(resumeMod).length;

  function makeDriver(ex) {
    const mem = ex.memory;
    const alloc = ex.blood_alloc;
    const free = ex.blood_free;
    let outCap = 131072;
    let outPtr = alloc(outCap, 16);
    const needPtr = alloc(8, 8);

    function callOut(fn) {
      let rc = fn(outPtr, outCap, needPtr);
      let needed = Number(new DataView(mem.buffer).getBigUint64(needPtr, true));
      if (rc === -1) {
        free(outPtr, outCap);
        outCap = Math.max(needed, outCap * 2);
        outPtr = alloc(outCap, 16);
        rc = fn(outPtr, outCap, needPtr);
        needed = Number(new DataView(mem.buffer).getBigUint64(needPtr, true));
      }
      if (rc !== 0) throw new Error("WASM call failed rc=" + rc);
      return new Uint8Array(mem.buffer, outPtr, needed).slice();
    }

    function withBytes(bytes, fn) {
      const ptr = bytes.byteLength > 0 ? alloc(bytes.byteLength, 16) : 0;
      try {
        if (bytes.byteLength > 0) new Uint8Array(mem.buffer, ptr, bytes.byteLength).set(bytes);
        return fn(ptr, bytes.byteLength);
      } finally {
        if (ptr !== 0) free(ptr, bytes.byteLength);
      }
    }

    function dispose() {
      free(outPtr, outCap);
      free(needPtr, 8);
    }

    return { ex, mem, callOut, withBytes, dispose };
  }

  const main = makeDriver(mainInst.exports);
  const resume = makeDriver(resumeInst.exports);

  const cfgBytes = enc.encode(JSON.stringify({
    provider: "Anthropic",
    model: "claude-opus-4-6",
    base_url: "http://127.0.0.1:1",
    tools: [{ name: "Read", description: "Read", input_schema_json: "{}", effect: "None" }],
  }));

  const tOpen0 = performance.now();
  const handle = main.withBytes(cfgBytes, (p, l) => main.ex.nc_open(p, l));
  const ncOpenUs = (performance.now() - tOpen0) * 1000;
  if (handle === 0n) throw new Error("nc_open returned 0");

  const mockSseTool =
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Read"}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"a\\"}"}}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":10}}\n\n';
  const mockDone =
    '{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":50,"output_tokens":5}}';

  function ncCommand(obj) {
    const b = enc.encode(JSON.stringify(obj));
    const raw = main.withBytes(b, (p, l) => main.callOut((op, oc, np) => main.ex.nc_command(handle, p, l, op, oc, np)));
    return JSON.parse(dec.decode(raw));
  }

  function ncComplete(obj) {
    const b = enc.encode(JSON.stringify(obj));
    const raw = main.withBytes(b, (p, l) => main.callOut((op, oc, np) => main.ex.nc_complete(handle, p, l, op, oc, np)));
    return JSON.parse(dec.decode(raw));
  }

  let gatesWritten = 0;
  const tLoop0 = performance.now();
  for (let i = 0; i < turns; i++) {
    let ops = ncCommand({ kind: "prompt", id: "m-" + i, text: "turn " + i, now_ms: 1000 + i });
    gatesWritten += ops.filter((o) => o.kind === "persist").length;

    const h1 = ops.find((o) => o.kind === "http");
    ops = ncComplete({ kind: "http", op_id: h1.op_id, status: 200, body: mockSseTool, now_ms: 1001 + i });
    gatesWritten += ops.filter((o) => o.kind === "persist").length;

    const t1 = ops.find((o) => o.kind === "tool");
    ops = ncComplete({ kind: "tool", call_id: t1.call_id, body: "contents", now_ms: 1002 + i });
    gatesWritten += ops.filter((o) => o.kind === "persist").length;

    const h2 = ops.find((o) => o.kind === "http");
    ops = ncComplete({ kind: "http", op_id: h2.op_id, status: 200, body: mockDone, now_ms: 1003 + i });
    gatesWritten += ops.filter((o) => o.kind === "persist").length;

    if (!ops.some((o) => o.kind === "done")) throw new Error("Expected done op at turn " + i);
  }
  const loopTotalMs = performance.now() - tLoop0;
  const perTurnUs = (loopTotalMs * 1000) / turns;

  const snapBytes = main.callOut((op, oc, np) => main.ex.nc_snapshot(handle, op, oc, np));
  const mainLinearMemKb = Math.round(main.mem.buffer.byteLength / 1024);

  const tResCold0 = performance.now();
  const coldSummaryRaw = resume.withBytes(snapBytes, (p, l) =>
    resume.callOut((op, oc, np) => resume.ex.nc_resume_inspect(p, l, op, oc, np))
  );
  const splitResumeColdUs = (performance.now() - tResCold0) * 1000;
  const resumeSummary = JSON.parse(dec.decode(coldSummaryRaw));
  const mainSummary = main.withBytes(snapBytes, (p, l) =>
    main.callOut((op, oc, np) => main.ex.nc_resume_inspect(p, l, op, oc, np))
  );
  assert.deepEqual(resumeSummary, JSON.parse(dec.decode(mainSummary)));
  assert.equal(gatesWritten, turns);
  assert.equal(resumeSummary.total_gates_written, turns);
  assert.equal(resumeSummary.turn_id, turns);
  assert.equal(resumeSummary.phase, "Idle");
  assert.equal(resumeSummary.last_reply, "ok");
  assert.equal(resumeSummary.unresolved_count, 0);

  const inspectIters = 20;
  const tResWarm0 = performance.now();
  for (let i = 0; i < inspectIters; i++) {
    resume.withBytes(snapBytes, (p, l) =>
      resume.callOut((op, oc, np) => resume.ex.nc_resume_inspect(p, l, op, oc, np))
    );
  }
  const splitResumeWarmUs = ((performance.now() - tResWarm0) * 1000) / inspectIters;
  const resumeLinearMemKb = Math.round(resume.mem.buffer.byteLength / 1024);

  main.ex.nc_close(handle);
  main.dispose();
  resume.dispose();

  const runtimeName = typeof Bun !== "undefined" ? "bun " + Bun.version : "node " + process.version;
  console.log(JSON.stringify({
    runtime: runtimeName,
    turns,
    main_imports: mainImports,
    resume_imports: resumeImports,
    cold_compile_instantiate_ms: round3(mainCompileInstantiateMs),
    resume_compile_instantiate_ms: round3(resumeCompileInstantiateMs),
    nc_open_us: round2(ncOpenUs),
    mws_loop_total_ms: round3(loopTotalMs),
    mws_per_turn_us: round2(perTurnUs),
    gates_written: gatesWritten,
    gates_per_turn: round3(gatesWritten / turns),
    checkpoint_bytes: snapBytes.byteLength,
    split_resume_cold_us: round2(splitResumeColdUs),
    split_resume_warm_us: round2(splitResumeWarmUs),
    resume_total_gates_seen: resumeSummary.total_gates_written ?? null,
    main_linear_memory_kb: mainLinearMemKb,
    resume_linear_memory_kb: resumeLinearMemKb,
  }));
}

function loadReferenceBaselines() {
  const zeptos = {
    source: "reference_baseline",
    source_detail: ZEPTOS_BUDGETS_PATH,
    zeptos_bytes: 16_699_600,
    wasm_bytes: 722_024,
    workspace_wasm_bytes: 311_147,
    tree_wasm_bytes: 143_128,
    hand_wasm_bytes: 69_316,
    hand_server_wasm_bytes: 202_229,
    inbox_wasm_bytes: 33_969,
    remote_wasm_bytes: 49_195,
    mcp_wasm_bytes: 67_270,
    claude_code_wasm_bytes: 92_400,
    voice_wasm_bytes: 86_000,
    zeptos_startup_rss_kb: 3_040,
    zeptos_turn_rss_kb: 5_688,
    zeptos_long_turn_rss_kb: 9_444,
    zeptos_hand_warm_turn_ms: 30,
    zeptos_resume_turn_ms: 50,
    zeptos_resume_turn_rss_kb: 6_980,
  };

  if (fs.existsSync(ZEPTOS_BUDGETS_PATH)) {
    const txt = fs.readFileSync(ZEPTOS_BUDGETS_PATH, "utf8");
    for (const line of txt.split("\n")) {
      const m = line.match(/^\s*\.([a-z0-9_]+)\s*=\s*([0-9_]+)/);
      if (m) {
        const val = Number(m[2].replaceAll("_", ""));
        if (Number.isFinite(val)) zeptos[m[1]] = val;
      }
    }
    zeptos.parsed_live_from_disk = true;
  } else {
    zeptos.parsed_live_from_disk = false;
  }

  zeptos.core_extra_wasms_bytes =
    zeptos.workspace_wasm_bytes + zeptos.tree_wasm_bytes + zeptos.hand_wasm_bytes;
  zeptos.all_extra_wasms_bytes =
    zeptos.workspace_wasm_bytes +
    zeptos.tree_wasm_bytes +
    zeptos.hand_wasm_bytes +
    zeptos.hand_server_wasm_bytes +
    zeptos.inbox_wasm_bytes +
    zeptos.remote_wasm_bytes +
    zeptos.mcp_wasm_bytes +
    zeptos.claude_code_wasm_bytes +
    zeptos.voice_wasm_bytes;
  zeptos.total_wasm_suite_bytes = zeptos.wasm_bytes + zeptos.all_extra_wasms_bytes;

  const nanocodeRust = {
    source: "reference_baseline",
    source_detail: "published nanocode Rust release binary baseline",
    native_bytes: 92_798_976,
    native_mb_label: "88.5 MB",
  };

  return { zeptos, nanocode_rust: nanocodeRust };
}

function ensureMeasureBinary() {
  const clangCandidates = ["/usr/lib/llvm-22/bin/clang", "clang"];
  let clangBin = null;
  for (const c of clangCandidates) {
    const chk = spawnSync(c, ["--version"], { encoding: "utf8" });
    if (chk.status === 0) { clangBin = c; break; }
  }
  if (!clangBin) throw new Error("clang not found; cannot compile bench/measure.c");

  let needsBuild = !fs.existsSync(MEASURE_BIN);
  if (!needsBuild) {
    if (fs.statSync(MEASURE_SRC).mtimeMs > fs.statSync(MEASURE_BIN).mtimeMs) needsBuild = true;
  }
  if (needsBuild) {
    execFileSync(clangBin, ["-O2", "-Wall", "-Wextra", "-o", MEASURE_BIN, MEASURE_SRC], { stdio: "inherit" });
  }
  return clangBin;
}

function runMeasured(exe, args = [], captureStdoutPath = null) {
  const mArgs = [];
  if (captureStdoutPath) mArgs.push("--capture-stdout", captureStdoutPath);
  mArgs.push("--", exe, ...args);
  const out = execFileSync(MEASURE_BIN, mArgs, { encoding: "utf8" }).trim();
  const sample = JSON.parse(out);
  if (sample.exit_code !== 0 || sample.signal !== 0) {
    throw new Error(`${exe} ${args.join(" ")}: exit ${sample.exit_code}, signal ${sample.signal}`);
  }
  return sample;
}

function measureArtifacts() {
  const targets = [
    { key: "nanocode", path: path.join(DIST_DIR, "nanocode"), kind: "native_cli" },
    { key: "nanocode-z", path: path.join(DIST_DIR, "nanocode-z"), kind: "native_cli_size_opt", optional: true },
    { key: "nanocode.wasm", path: path.join(DIST_DIR, "nanocode.wasm"), kind: "core_wasm" },
    { key: "nanocode_resume.wasm", path: path.join(DIST_DIR, "nanocode_resume.wasm"), kind: "split_resume_wasm" },
    { key: "libnanocode.a", path: path.join(DIST_DIR, "libnanocode.a"), kind: "c_static_lib" },
  ];
  const artifacts = {};
  for (const t of targets) {
    if (!fs.existsSync(t.path)) {
      if (!t.optional) artifacts[t.key] = { exists: false, path: t.path, kind: t.kind };
      continue;
    }
    const buf = fs.readFileSync(t.path);
    const gz = zlib.gzipSync(buf, { level: 9 });
    artifacts[t.key] = {
      exists: true,
      path: path.relative(REPO_ROOT, t.path),
      kind: t.kind,
      raw_bytes: buf.byteLength,
      gzip_bytes: gz.byteLength,
      gzip_ratio: round3(gz.byteLength / buf.byteLength),
      measured_live: true,
    };
  }
  return artifacts;
}

function measureColdStartup(rounds) {
  const targets = [];
  const ncBin = path.join(DIST_DIR, "nanocode");
  const ncZBin = path.join(DIST_DIR, "nanocode-z");
  if (fs.existsSync(ncBin)) targets.push({ key: "nanocode --help", exe: ncBin, args: ["--help"], command: "dist/nanocode --help" });
  if (fs.existsSync(ncZBin)) targets.push({ key: "nanocode-z --help", exe: ncZBin, args: ["--help"], command: "dist/nanocode-z --help" });
  if (fs.existsSync("/bin/true")) targets.push({ key: "/bin/true (kernel floor)", exe: "/bin/true", args: [], command: "/bin/true" });

  for (const t of targets) runMeasured(t.exe, t.args);

  const samples = Object.fromEntries(targets.map((t) => [t.key, []]));
  for (let r = 0; r < rounds; r++) {
    for (const t of targets) samples[t.key].push(runMeasured(t.exe, t.args));
  }

  const results = {};
  for (const t of targets) {
    const arr = samples[t.key];
    results[t.key] = {
      command: t.command,
      measured_live: true,
      method: "vfork+execv+wait4(rusage.ru_maxrss)",
      exit_codes_all_zero: arr.every((x) => x.exit_code === 0),
      wall_ms: stats(arr.map((x) => x.wall_ms)),
      user_ms: stats(arr.map((x) => x.user_ms)),
      sys_ms: stats(arr.map((x) => x.sys_ms)),
      max_rss_kb: stats(arr.map((x) => x.max_rss_kb)),
    };
  }
  return results;
}

function parseBenchStdout(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try { return JSON.parse(trimmed); } catch {}
  }
  const parsed = {};
  const kvRegex = /([a-zA-Z0-9_.-]+)=([0-9.]+|[a-zA-Z0-9_:/.\-]+)/g;
  let m;
  while ((m = kvRegex.exec(text)) !== null) {
    const num = Number(m[2]);
    parsed[m[1]] = Number.isFinite(num) && m[2] !== "" ? num : m[2];
  }
  return parsed;
}

function detectBenchModes(ncBin) {
  const probeTmp = path.join(os.tmpdir(), "nc-probe-" + process.pid);
  const helpOut = execFileSync(ncBin, ["--help"], { encoding: "utf8", timeout: 5000 });
  const helpMentionsMode = helpOut.includes("--mode");

  const supportsModeFlag = (mode) => {
    const dbBase = probeTmp + "-" + mode + ".db";
    const args = ["bench", "--mode", mode, "--turns", "3"];
    if (mode !== "memory") args.push("--db", dbBase);
    const res = spawnSync(ncBin, args, { encoding: "utf8", timeout: 10000 });
    const stdout = (res.stdout || "").trim();
    const parsed = parseBenchStdout(stdout);
    const dbCreated = ["", "-wal", "-shm", ".glog"].some((suf) => fs.existsSync(dbBase + suf));
    for (const suf of ["", "-wal", "-shm", ".glog"]) {
      try { fs.unlinkSync(dbBase + suf); } catch {}
    }
    if (res.status !== 0 || stdout.length === 0 || stdout.includes("Usage:")) return false;
    // Verify the CLI actually honored --turns 3 (and --db for persistent modes) rather than ignoring flags
    const honoredTurns = parsed.turns === 3;
    const honoredMode = parsed.mode === mode || stdout.toLowerCase().includes("mode=" + mode) || helpMentionsMode;
    const honoredDb = mode === "memory" ? true : dbCreated;
    return honoredTurns && honoredMode && honoredDb;
  };

  const modes = [];
  for (const m of ["memory", "glog", "sqlite"]) {
    if (supportsModeFlag(m)) modes.push(m);
    else if (helpMentionsMode) throw new Error(`bench --mode ${m} probe failed`);
  }
  if (modes.length >= 2) return { style: "flag_modes", modes };

  const resPos = spawnSync(ncBin, ["bench", "3", ":memory:"], { encoding: "utf8", timeout: 10000 });
  if (resPos.status === 0 && (resPos.stdout || "").includes("bench:")) {
    return { style: "positional_memory_vs_sqlite", modes: ["memory", "sqlite"] };
  }
  return { style: "unavailable", modes: [] };
}

function measureDurability(rounds, turns) {
  const ncBin = path.join(DIST_DIR, "nanocode");
  if (!fs.existsSync(ncBin)) return { available: false, reason: "dist/nanocode not found" };

  const detected = detectBenchModes(ncBin);
  if (detected.style === "unavailable") throw new Error("dist/nanocode bench probe failed");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nc-durability-bench-"));
  const perModeSamples = Object.fromEntries(detected.modes.map((m) => [m, []]));
  const commands = {};

  try {
    for (let r = 0; r < rounds; r++) {
      for (const mode of detected.modes) {
        const outPath = path.join(tmpDir, "out-" + mode + "-" + r + ".txt");
        const dbPath = path.join(tmpDir, "db-" + mode + "-" + r + ".db");
        let args;
        if (detected.style === "flag_modes") {
          args = ["bench", "--mode", mode, "--turns", String(turns)];
          if (mode !== "memory") args.push("--db", dbPath);
          commands[mode] = "dist/nanocode bench --mode " + mode + " --turns " + turns + (mode !== "memory" ? " --db <tmp>" : "");
        } else {
          const targetDb = mode === "memory" ? ":memory:" : dbPath;
          args = ["bench", String(turns), targetDb];
          commands[mode] = "dist/nanocode bench " + turns + " " + (mode === "memory" ? ":memory:" : "<tmp_sqlite_db>");
        }

        const proc = runMeasured(ncBin, args, outPath);
        const stdout = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8").trim() : "";
        const parsed = parseBenchStdout(stdout);

        let diskBytes = 0;
        for (const f of fs.readdirSync(tmpDir)) {
          if (f.startsWith("db-" + mode + "-" + r)) {
            try { diskBytes += fs.statSync(path.join(tmpDir, f)).size; } catch {}
          }
        }

        perModeSamples[mode].push({ proc, stdout, parsed, disk_bytes: diskBytes });

        for (const f of fs.readdirSync(tmpDir)) {
          if (f.startsWith("db-" + mode + "-" + r) || f === "out-" + mode + "-" + r + ".txt") {
            try { fs.unlinkSync(path.join(tmpDir, f)); } catch {}
          }
        }
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const modeSummaries = {};
  for (const mode of detected.modes) {
    const arr = perModeSamples[mode];
    const reportedElapsed = arr
      .map((x) => x.parsed.elapsed_ms ?? x.parsed.total_ms ?? null)
      .filter((v) => typeof v === "number");
    const lastSample = arr[arr.length - 1];
    modeSummaries[mode] = {
      command: commands[mode],
      measured_live: true,
      turns,
      exit_codes_all_zero: arr.every((x) => x.proc.exit_code === 0),
      process_wall_ms: stats(arr.map((x) => x.proc.wall_ms)),
      reported_elapsed_ms: reportedElapsed.length > 0 ? stats(reportedElapsed) : null,
      max_rss_kb: stats(arr.map((x) => x.proc.max_rss_kb)),
      disk_bytes: stats(arr.map((x) => x.disk_bytes)),
      sample_parsed: lastSample?.parsed || {},
      sample_stdout: lastSample?.stdout || "",
    };
  }

  const memMedianWall = modeSummaries.memory?.process_wall_ms?.median;
  const memMedianEngine = modeSummaries.memory?.reported_elapsed_ms?.median;
  const overheadVsMemory = {};
  for (const mode of detected.modes) {
    if (mode === "memory") continue;
    const mWall = modeSummaries[mode]?.process_wall_ms?.median;
    const mEng = modeSummaries[mode]?.reported_elapsed_ms?.median;
    overheadVsMemory[mode] = {
      wall_delta_ms: memMedianWall != null && mWall != null ? round3(mWall - memMedianWall) : null,
      wall_ratio: memMedianWall > 0 && mWall != null ? round3(mWall / memMedianWall) : null,
      wall_overhead_pct: memMedianWall > 0 && mWall != null ? round2(((mWall - memMedianWall) / memMedianWall) * 100) : null,
      engine_delta_ms: memMedianEngine != null && mEng != null ? round3(mEng - memMedianEngine) : null,
      engine_ratio: memMedianEngine > 0 && mEng != null ? round3(mEng / memMedianEngine) : null,
      engine_overhead_pct: memMedianEngine > 0 && mEng != null ? round2(((mEng - memMedianEngine) / memMedianEngine) * 100) : null,
    };
  }

  return {
    available: true,
    detection_style: detected.style,
    note: detected.style === "positional_memory_vs_sqlite"
      ? "dist/nanocode bench exposes positional [turns] [db_path]; interleaved :memory: vs on-disk SQLite measured (glog auto-activates once --mode glog is built)."
      : "Interleaved A/B/C rounds across all detected --mode backends.",
    turns,
    rounds,
    modes: modeSummaries,
    overhead_vs_memory: overheadVsMemory,
  };
}

function measureWasmRuntimes(rounds, turns) {
  const runtimes = [
    { key: "node", bin: process.execPath, label: "Node " + process.version },
    { key: "bun", bin: "bun", label: "Bun" },
  ];
  const available = [];
  for (const rt of runtimes) {
    const chk = spawnSync(rt.bin, ["--version"], { encoding: "utf8" });
    if (chk.status === 0) available.push({ ...rt, version: (chk.stdout || "").trim() });
  }
  const samples = Object.fromEntries(available.map((rt) => [rt.key, []]));
  for (let r = 0; r < rounds; r++) {
    for (const rt of available) {
      const out = execFileSync(rt.bin, [__filename, "--wasm-worker", "--turns", String(turns)], { encoding: "utf8" }).trim();
      samples[rt.key].push(JSON.parse(out.split("\n").pop()));
    }
  }

  const results = {};
  for (const rt of available) {
    const arr = samples[rt.key];
    const first = arr[0] || {};
    results[rt.key] = {
      runtime: first.runtime || (rt.key + " " + rt.version),
      command: rt.key + " bench/compare.mjs --wasm-worker --turns " + turns,
      measured_live: true,
      turns,
      rounds,
      main_imports: first.main_imports,
      resume_imports: first.resume_imports,
      gates_written: first.gates_written,
      gates_per_turn: first.gates_per_turn,
      checkpoint_bytes: first.checkpoint_bytes,
      cold_compile_instantiate_ms: stats(arr.map((x) => x.cold_compile_instantiate_ms)),
      resume_compile_instantiate_ms: stats(arr.map((x) => x.resume_compile_instantiate_ms)),
      nc_open_us: stats(arr.map((x) => x.nc_open_us)),
      mws_loop_total_ms: stats(arr.map((x) => x.mws_loop_total_ms)),
      mws_per_turn_us: stats(arr.map((x) => x.mws_per_turn_us)),
      split_resume_cold_us: stats(arr.map((x) => x.split_resume_cold_us)),
      split_resume_warm_us: stats(arr.map((x) => x.split_resume_warm_us)),
      main_linear_memory_kb: stats(arr.map((x) => x.main_linear_memory_kb)),
      resume_linear_memory_kb: stats(arr.map((x) => x.resume_linear_memory_kb)),
    };
  }
  return results;
}

function generateMarkdownReport(data) {
  const lines = [];
  const a = data.artifacts;
  const z = data.references.zeptos;
  const nr = data.references.nanocode_rust;

  lines.push("# Nanocode Blood — Head-to-Head Benchmark Report");
  lines.push("");
  lines.push("- **Generated:** " + data.timestamp);
  lines.push("- **Host:** " + data.environment.platform + " " + data.environment.arch + ", " + data.environment.cpus + " CPUs, Node " + data.environment.node_version + ", Bun " + (data.environment.bun_version || "n/a") + ", " + data.environment.clang_version);
  lines.push("- **Measurement harness:** `bench/measure.c` (`vfork + execv + wait4` for zero parent-RSS pollution), interleaved A/B/C rounds.");
  lines.push("- **Integrity note:** Rows marked **Live** were measured directly on this machine during this run. Rows marked **Reference** are published/budget baselines from `" + z.source_detail + "` (" + (z.parsed_live_from_disk ? "parsed from disk" : "fallback") + ") and the published Rust `nanocode` release binary.");
  lines.push("");

  lines.push("## 1. Artifact Sizes (Raw & Gzip) vs zeptos & nanocode");
  lines.push("");
  lines.push("| Artifact / Runtime | Source | Raw Size | Gzip (lvl 9) | vs zeptos | vs nanocode (Rust) |");
  lines.push("|---|---:|---:|---:|---:|---:|");

  const ncNative = a["nanocode"]?.raw_bytes;
  const ncWasm = a["nanocode.wasm"]?.raw_bytes;
  const ncResWasm = a["nanocode_resume.wasm"]?.raw_bytes;
  const ncLib = a["libnanocode.a"]?.raw_bytes;

  if (ncNative) {
    lines.push("| **nanocode-blood** (`dist/nanocode`) | **Live** | " + fmtBytesShort(ncNative) + " (" + ncNative.toLocaleString() + " B) | " + fmtBytesShort(a["nanocode"].gzip_bytes) + " | **" + (z.zeptos_bytes / ncNative).toFixed(2) + "× smaller** | **" + (nr.native_bytes / ncNative).toFixed(1) + "× smaller** |");
  }
  if (a["nanocode-z"]?.raw_bytes) {
    const b = a["nanocode-z"].raw_bytes;
    lines.push("| **nanocode-blood -Oz** (`dist/nanocode-z`) | **Live** | " + fmtBytesShort(b) + " (" + b.toLocaleString() + " B) | " + fmtBytesShort(a["nanocode-z"].gzip_bytes) + " | **" + (z.zeptos_bytes / b).toFixed(2) + "× smaller** | **" + (nr.native_bytes / b).toFixed(1) + "× smaller** |");
  }
  lines.push("| zeptos native (`zeptos_bytes`) | Reference | " + fmtBytesShort(z.zeptos_bytes) + " (" + z.zeptos_bytes.toLocaleString() + " B) | — | 1.00× | " + (nr.native_bytes / z.zeptos_bytes).toFixed(1) + "× smaller |");
  lines.push("| nanocode Rust native | Reference | " + nr.native_mb_label + " (" + nr.native_bytes.toLocaleString() + " B) | — | " + (nr.native_bytes / z.zeptos_bytes).toFixed(2) + "× larger | 1.00× |");
  if (ncWasm) {
    lines.push("| **nanocode-blood core WASM** (`dist/nanocode.wasm`) | **Live** | " + fmtBytesShort(ncWasm) + " (" + ncWasm.toLocaleString() + " B) | " + fmtBytesShort(a["nanocode.wasm"].gzip_bytes) + " | **" + (z.wasm_bytes / ncWasm).toFixed(2) + "× smaller** | — |");
  }
  if (ncResWasm) {
    lines.push("| **nanocode-blood split resume WASM** (`dist/nanocode_resume.wasm`) | **Live** | " + fmtBytesShort(ncResWasm) + " (" + ncResWasm.toLocaleString() + " B) | " + fmtBytesShort(a["nanocode_resume.wasm"].gzip_bytes) + " | **" + (z.wasm_bytes / ncResWasm).toFixed(2) + "× smaller** than core | — |");
  }
  lines.push("| zeptos core WASM (`wasm_bytes`) | Reference | " + fmtBytesShort(z.wasm_bytes) + " (" + z.wasm_bytes.toLocaleString() + " B) | — | 1.00× | — |");
  lines.push("| zeptos extra WASMs (workspace+tree+hand: " + fmtBytesShort(z.core_extra_wasms_bytes) + "; all 9 extra: " + fmtBytesShort(z.all_extra_wasms_bytes) + ") | Reference | " + fmtBytesShort(z.total_wasm_suite_bytes) + " total suite | — | — | — |");
  if (ncLib) {
    lines.push("| **nanocode-blood C staticlib** (`dist/libnanocode.a`) | **Live** | " + fmtBytesShort(ncLib) + " (" + ncLib.toLocaleString() + " B) | " + fmtBytesShort(a["libnanocode.a"].gzip_bytes) + " | — | — |");
  }
  lines.push("");

  lines.push("## 2. Cold Startup Latency & Peak RSS (`vfork + execv + wait4`)");
  lines.push("");
  lines.push("| Command | Source | n | Median (ms) | Min (ms) | p95 (ms) | Peak RSS Median (KB) | Peak RSS p95 (KB) |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const row of Object.values(data.cold_startup)) {
    lines.push("| `" + row.command + "` | **Live** | " + row.wall_ms.n + " | **" + row.wall_ms.median + "** | " + row.wall_ms.min + " | " + row.wall_ms.p95 + " | **" + row.max_rss_kb.median + "** | " + row.max_rss_kb.p95 + " |");
  }
  lines.push("| zeptos startup RSS budget (`zeptos_startup_rss_kb`) | Reference | — | — | — | — | " + z.zeptos_startup_rss_kb + " | — |");
  lines.push("| zeptos turn RSS budget (`zeptos_turn_rss_kb`) | Reference | — | — | — | — | " + z.zeptos_turn_rss_kb + " | — |");
  lines.push("");

  lines.push("## 3. Durability Overhead (Interleaved Head-to-Head)");
  lines.push("");
  if (!data.durability.available) {
    lines.push("_Unavailable: " + data.durability.reason + "_");
  } else {
    lines.push("- **Mode detection:** `" + data.durability.detection_style + "` — " + data.durability.note);
    lines.push("- **Workload:** " + data.durability.turns + " turns × " + data.durability.rounds + " interleaved rounds");
    lines.push("");
    lines.push("| Backend Mode | Command | n | Process Wall Median (ms) | Wall p95 (ms) | Engine Elapsed Median (ms) | Peak RSS Median (KB) | Disk Footprint Median | Overhead vs Memory |");
    lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const [mode, m] of Object.entries(data.durability.modes)) {
      const ov = data.durability.overhead_vs_memory?.[mode];
      const ovStr = mode === "memory"
        ? "baseline (0%)"
        : ov?.wall_overhead_pct != null
          ? (ov.wall_overhead_pct >= 0 ? "+" : "") + ov.wall_overhead_pct + "% (" + (ov.wall_delta_ms >= 0 ? "+" : "") + ov.wall_delta_ms + " ms)"
          : "—";
      lines.push("| **" + mode + "** | `" + m.command + "` | " + m.process_wall_ms.n + " | **" + m.process_wall_ms.median + "** | " + m.process_wall_ms.p95 + " | " + (m.reported_elapsed_ms?.median ?? "—") + " | " + m.max_rss_kb.median + " | " + fmtBytesShort(m.disk_bytes.median) + " | " + ovStr + " |");
    }
  }
  lines.push("");

  lines.push("## 4. WASM Throughput: Node 24 vs Bun 1.4.4 (Interleaved)");
  lines.push("");
  lines.push("| Runtime | n | Imports | Cold Compile+Inst (ms) | `nc_open` (µs) | MWS Loop Median (ms) | Per-Turn (µs) | Gates/Turn | Split Resume Cold/Warm (µs) | Linear Mem (KB) |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const w of Object.values(data.wasm_runtimes)) {
    lines.push("| **" + w.runtime + "** | " + w.mws_loop_total_ms.n + " | " + w.main_imports + " / " + w.resume_imports + " | **" + w.cold_compile_instantiate_ms.median + "** (p95 " + w.cold_compile_instantiate_ms.p95 + ") | " + w.nc_open_us.median + " | **" + w.mws_loop_total_ms.median + "** (p95 " + w.mws_loop_total_ms.p95 + ") | **" + w.mws_per_turn_us.median + "** | " + w.gates_per_turn + " | " + w.split_resume_cold_us.median + " / " + w.split_resume_warm_us.median + " | " + w.main_linear_memory_kb.median + " (res: " + w.resume_linear_memory_kb.median + ") |");
  }
  lines.push("");
  lines.push("---");
  lines.push("_Generated by `node bench/compare.mjs`. Machine-readable data in `bench/results.json`._");
  lines.push("");
  return lines.join("\n");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.wasmWorker) {
    runWasmWorker(opts.turns);
    return;
  }

  const clangBin = ensureMeasureBinary();
  const clangVer = spawnSync(clangBin, ["--version"], { encoding: "utf8" }).stdout.split("\n")[0].trim();
  const bunChk = spawnSync("bun", ["--version"], { encoding: "utf8" });
  const bunVer = bunChk.status === 0 ? bunChk.stdout.trim() : null;

  const references = loadReferenceBaselines();
  const artifacts = measureArtifacts();
  const coldStartup = measureColdStartup(opts.rounds);
  const durability = measureDurability(opts.durabilityRounds, opts.turns);
  const wasmRuntimes = measureWasmRuntimes(opts.wasmRounds, opts.turns);

  const report = {
    timestamp: new Date().toISOString(),
    options: opts,
    environment: {
      platform: os.platform(),
      arch: os.arch(),
      cpus: os.cpus().length,
      node_version: process.version,
      bun_version: bunVer,
      clang_version: clangVer,
    },
    references,
    artifacts,
    cold_startup: coldStartup,
    durability,
    wasm_runtimes: wasmRuntimes,
  };

  const jsonPath = path.join(BENCH_DIR, "results.json");
  const mdPath = path.join(BENCH_DIR, "REPORT.md");
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n");
  const md = generateMarkdownReport(report);
  fs.writeFileSync(mdPath, md);

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(md);
    console.log("Wrote " + path.relative(REPO_ROOT, jsonPath) + " and " + path.relative(REPO_ROOT, mdPath));
  }
}

main();
