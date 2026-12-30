#!/usr/bin/env node
/**
 * scripts/cli-showcase-ui.mjs
 *
 * Local temporary HTTP + SSE server rendering a crisp 1280x800 terminal + live
 * benchmark visualization UI. Runs REAL subprocesses of dist/nanocode and
 * bench/compare.mjs, streaming authentic stdout/stderr and live comparison bars
 * against zeptos (budgets.zon) and nanocode (Rust).
 *
 * Usage:
 *   node scripts/cli-showcase-ui.mjs [--port 4173]
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST_BIN = path.join(REPO_ROOT, "dist", "nanocode");
const COMPARE_SCRIPT = path.join(REPO_ROOT, "bench", "compare.mjs");
const RESULTS_JSON = path.join(REPO_ROOT, "bench", "results.json");

let requestedPort = 4173;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--port" && process.argv[i + 1]) {
    requestedPort = parseInt(process.argv[++i], 10);
  }
}

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nc-cli-showcase-"));
const SESSION_DB = path.join(TMP_DIR, "session.db");
const BOARD_DB = path.join(TMP_DIR, "board.db");
const BENCH_DB = path.join(TMP_DIR, "bench.db");

// ---------------------------------------------------------------------------
// Built-in Local Mock LLM SSE Server (Anthropic /v1/messages + OpenAI /v1/responses)
// ---------------------------------------------------------------------------
const mockLlmServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    let parsed = {};
    try { parsed = JSON.parse(body || "{}"); } catch {}
    if (req.url && req.url.includes("/v1/messages")) {
      const hasToolRes = Array.isArray(parsed.messages) &&
        parsed.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (!hasToolRes) {
        res.end(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":112,"cache_read_input_tokens":64}}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tc_1","name":"Read"}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"file_path\\":\\"README.md\\"}"}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":28}}\n\n'
        );
      } else {
        res.end(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Workspace verified: nanocode-blood MWS engine committed 1 durable Reply gate with 0 unsafe blocks."}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":22}}\n\n'
        );
      }
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      'data: {"type":"response.output_text.delta","delta":"nanocode-blood response ok"}\n\n' +
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":42,"output_tokens":12}}}\n\n'
    );
  });
});

let mockLlmBaseUrl = "";

// ---------------------------------------------------------------------------
// Real subprocess runner with SSE streaming
// ---------------------------------------------------------------------------
function runCommandSequence(commands, sendEvent) {
  return new Promise((resolve) => {
    let idx = 0;
    const tAll0 = performance.now();

    function next() {
      if (idx >= commands.length) {
        sendEvent("done", { total_ms: Math.round((performance.now() - tAll0) * 10) / 10 });
        resolve();
        return;
      }
      const item = commands[idx++];
      sendEvent("cmd", { display: item.display });
      const t0 = performance.now();
      const child = spawn(item.exe, item.args, {
        cwd: REPO_ROOT,
        env: { ...process.env, ANTHROPIC_API_KEY: "sk-ant-mock-local-demo", OPENAI_API_KEY: "sk-mock-local-demo" },
      });

      child.stdout.on("data", (buf) => {
        sendEvent("stdout", { text: buf.toString("utf8") });
      });
      child.stderr.on("data", (buf) => {
        sendEvent("stderr", { text: buf.toString("utf8") });
      });
      child.on("error", (err) => {
        sendEvent("stderr", { text: "spawn error: " + err.message + "\n" });
      });
      child.on("close", (code) => {
        sendEvent("exit", { code: code ?? 1, elapsed_ms: Math.round((performance.now() - t0) * 10) / 10 });
        if (code === 0) next();
        else resolve();
      });
    }
    next();
  });
}

function getCommandsForStep(step) {
  switch (step) {
    case "help":
      return [{ exe: DIST_BIN, args: ["--help"], display: "dist/nanocode --help" }];
    case "auth":
      return [{ exe: DIST_BIN, args: ["auth", "status"], display: "dist/nanocode auth status" }];
    case "exec":
      try { fs.unlinkSync(SESSION_DB); } catch {}
      return [{
        exe: DIST_BIN,
        args: ["exec", "--provider", "anthropic", "--model", "claude-opus-4-6", "--base-url", mockLlmBaseUrl, "--db", SESSION_DB, "Verify workspace status"],
        display: 'dist/nanocode exec --provider anthropic --model claude-opus-4-6 --base-url ' + mockLlmBaseUrl + ' --db /tmp/session.db "Verify workspace status"',
      }];
    case "resume":
      return [{
        exe: DIST_BIN,
        args: ["resume", "--base-url", mockLlmBaseUrl, "--db", SESSION_DB],
        display: "dist/nanocode resume --base-url " + mockLlmBaseUrl + " --db /tmp/session.db",
      }];
    case "board":
      try { fs.unlinkSync(BOARD_DB); } catch {}
      return [
        { exe: DIST_BIN, args: ["board", "post", "--db", BOARD_DB, "--id", "t1", "--title", "Compile Blood core", "--label", "eng"], display: 'dist/nanocode board post --id t1 --title "Compile Blood core" --label eng' },
        { exe: DIST_BIN, args: ["board", "post", "--db", BOARD_DB, "--id", "t2", "--title", "Deploy CF Worker", "--label", "edge", "--needs", "t1"], display: 'dist/nanocode board post --id t2 --title "Deploy CF Worker" --needs t1' },
        { exe: DIST_BIN, args: ["board", "claim", "--db", BOARD_DB, "--owner", "worker-1"], display: "dist/nanocode board claim --owner worker-1" },
        { exe: DIST_BIN, args: ["board", "complete", "--db", BOARD_DB, "--id", "t1", "--owner", "worker-1", "--epoch", "1", "--output", "0 unsafe, 446 KB wasm"], display: 'dist/nanocode board complete --id t1 --owner worker-1 --epoch 1 --output "0 unsafe, 446 KB wasm"' },
        { exe: DIST_BIN, args: ["board", "list", "--db", BOARD_DB], display: "dist/nanocode board list" },
      ];
    case "bench":
      try { fs.unlinkSync(BENCH_DB); } catch {}
      return [{
        exe: DIST_BIN,
        args: ["bench", "50", BENCH_DB],
        display: "dist/nanocode bench 50 /tmp/bench.db",
      }];
    case "compare":
      return [{
        exe: process.execPath,
        args: [COMPARE_SCRIPT, "--quick"],
        display: "node bench/compare.mjs --quick",
      }];
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Crisp 1280x800 HTML UI (zero external dependencies)
// ---------------------------------------------------------------------------
const HTML_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=1280, initial-scale=1" />
<title>nanocode-blood — CLI &amp; Head-to-Head Benchmark Showcase</title>
<style>
  :root {
    --bg: #0b0f17;
    --panel: #111827;
    --panel-2: #0f172a;
    --border: #1f2937;
    --text: #e5e7eb;
    --muted: #9ca3af;
    --accent: #ef4444;
    --accent-2: #f97316;
    --green: #10b981;
    --blue: #38bdf8;
    --purple: #a78bfa;
    --yellow: #fbbf24;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: radial-gradient(circle at top right, #1e1020 0%, var(--bg) 55%);
    color: var(--text);
    font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    width: 1280px;
    height: 800px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 20px;
    border-bottom: 1px solid var(--border);
    background: rgba(15, 23, 42, 0.92);
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .badge {
    background: linear-gradient(135deg, var(--accent), var(--accent-2));
    color: #fff;
    font-weight: 800;
    font-size: 11px;
    letter-spacing: 0.08em;
    padding: 4px 8px;
    border-radius: 5px;
    text-transform: uppercase;
  }
  h1 { font-size: 17px; font-weight: 700; letter-spacing: -0.01em; }
  .sub { font-size: 12px; color: var(--muted); }
  .pill-row { display: flex; gap: 8px; }
  .pill {
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    padding: 4px 9px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: #0d1320;
    color: var(--blue);
  }
  .toolbar {
    display: flex;
    gap: 8px;
    padding: 10px 20px;
    border-bottom: 1px solid var(--border);
    background: rgba(17, 24, 39, 0.7);
    align-items: center;
  }
  button.step-btn {
    background: #161f30;
    color: var(--text);
    border: 1px solid #2a364c;
    border-radius: 6px;
    padding: 7px 12px;
    font-size: 12px;
    font-weight: 600;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  button.step-btn:hover { border-color: var(--blue); background: #1c283e; }
  button.step-btn.active {
    background: linear-gradient(135deg, #b91c1c, #ea580c);
    border-color: #f97316;
    color: #fff;
    box-shadow: 0 0 12px rgba(239, 68, 68, 0.35);
  }
  button.step-btn.done { border-color: var(--green); color: #6ee7b7; }
  .status-chip {
    margin-left: auto;
    font-size: 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--muted);
  }
  main {
    flex: 1;
    display: grid;
    grid-template-columns: 1.08fr 0.92fr;
    gap: 14px;
    padding: 14px 20px;
    min-height: 0;
  }
  .card {
    background: rgba(17, 24, 39, 0.88);
    border: 1px solid var(--border);
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }
  .card-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 9px 14px;
    border-bottom: 1px solid var(--border);
    background: #0d1422;
    font-size: 12px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #cbd5e1;
  }
  .dots { display: flex; gap: 6px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; }
  .dot.r { background: #ef4444; } .dot.y { background: #f59e0b; } .dot.g { background: #10b981; }
  #terminal {
    flex: 1;
    padding: 12px 14px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
    line-height: 1.5;
    overflow-y: auto;
    white-space: pre-wrap;
    word-break: break-word;
    background: #070b12;
  }
  .t-cmd { color: #38bdf8; font-weight: 700; margin-top: 8px; display: block; }
  .t-out { color: #e2e8f0; }
  .t-err { color: #fca5a5; }
  .t-meta { color: #10b981; font-size: 11px; display: block; margin-bottom: 6px; }
  .charts {
    flex: 1;
    padding: 12px 14px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .metric-box {
    background: #0b1220;
    border: 1px solid #1e293b;
    border-radius: 8px;
    padding: 10px 12px;
  }
  .metric-title {
    font-size: 11px;
    font-weight: 700;
    color: #94a3b8;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    margin-bottom: 8px;
    display: flex;
    justify-content: space-between;
  }
  .bar-row {
    display: grid;
    grid-template-columns: 150px 1fr 92px;
    align-items: center;
    gap: 8px;
    margin-bottom: 6px;
    font-size: 11.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .bar-row:last-child { margin-bottom: 0; }
  .bar-track {
    height: 14px;
    background: #172033;
    border-radius: 4px;
    overflow: hidden;
  }
  .bar-fill {
    height: 100%;
    border-radius: 4px;
    transition: width 0.5s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .fill-blood { background: linear-gradient(90deg, #ef4444, #f97316); }
  .fill-green { background: linear-gradient(90deg, #059669, #10b981); }
  .fill-blue { background: linear-gradient(90deg, #0284c7, #38bdf8); }
  .fill-ref { background: linear-gradient(90deg, #475569, #64748b); }
  .bar-val { text-align: right; color: #f8fafc; font-weight: 600; }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
  }
  .kpi {
    background: #0d1526;
    border: 1px solid #1e293b;
    border-radius: 7px;
    padding: 8px 10px;
  }
  .kpi-label { font-size: 10px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.05em; }
  .kpi-val { font-size: 16px; font-weight: 800; color: #f8fafc; margin-top: 2px; font-family: ui-monospace, monospace; }
  .kpi-sub { font-size: 10px; color: #10b981; margin-top: 2px; }
</style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="badge">BLOOD • 0 UNSAFE</span>
      <div>
        <h1>nanocode-blood — Native CLI &amp; Head-to-Head Benchmark Suite</h1>
        <div class="sub">Live subprocess execution • vfork+wait4 RSS • Interleaved Node 24 &amp; Bun 1.4.4 WASM</div>
      </div>
    </div>
    <div class="pill-row">
      <span class="pill" id="pill-native">Native: loading…</span>
      <span class="pill" id="pill-wasm">WASM: loading…</span>
      <span class="pill" id="pill-rss">Startup RSS: loading…</span>
    </div>
  </header>

  <div class="toolbar">
    <button class="step-btn" data-step="help" onclick="runStep('help')">1. --help</button>
    <button class="step-btn" data-step="auth" onclick="runStep('auth')">2. auth status</button>
    <button class="step-btn" data-step="exec" onclick="runStep('exec')">3. exec (mock LLM)</button>
    <button class="step-btn" data-step="resume" onclick="runStep('resume')">4. resume</button>
    <button class="step-btn" data-step="board" onclick="runStep('board')">5. board DAG</button>
    <button class="step-btn" data-step="bench" onclick="runStep('bench')">6. bench</button>
    <button class="step-btn" data-step="compare" onclick="runStep('compare')">7. compare.mjs</button>
    <span class="status-chip" id="status-chip">Idle</span>
  </div>

  <main>
    <section class="card">
      <div class="card-hdr">
        <span>Live Subprocess Terminal</span>
        <div class="dots"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span></div>
      </div>
      <div id="terminal"><span class="t-meta">Ready. Click any CLI command above to execute a real dist/nanocode subprocess.</span></div>
    </section>

    <section class="card">
      <div class="card-hdr">
        <span>Head-to-Head Telemetry (Live vs Reference Baselines)</span>
        <span style="font-size:11px;color:#10b981;" id="telemetry-tag">Live JSON</span>
      </div>
      <div class="charts" id="charts">
        <div class="kpi-grid" id="kpi-grid"></div>
        <div class="metric-box" id="box-size"></div>
        <div class="metric-box" id="box-wasm"></div>
        <div class="metric-box" id="box-rss"></div>
        <div class="metric-box" id="box-runtimes"></div>
      </div>
    </section>
  </main>

<script>
const term = document.getElementById("terminal");
const statusChip = document.getElementById("status-chip");
let currentES = null;

function appendSpan(cls, txt) {
  const s = document.createElement("span");
  s.className = cls;
  s.textContent = txt;
  term.appendChild(s);
  term.scrollTop = term.scrollHeight;
}

function barRow(label, val, max, valText, fillClass) {
  const pct = Math.max(3, Math.min(100, (val / max) * 100));
  return '<div class="bar-row">' +
    '<div style="color:#cbd5e1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + label + '</div>' +
    '<div class="bar-track"><div class="bar-fill ' + fillClass + '" style="width:' + pct.toFixed(1) + '%"></div></div>' +
    '<div class="bar-val">' + valText + '</div>' +
    '</div>';
}

async function loadBenchResults() {
  try {
    const r = await fetch("/api/results");
    if (!r.ok) return;
    const d = await r.json();
    renderCharts(d);
  } catch {}
}

function renderCharts(d) {
  const a = d.artifacts || {};
  const z = (d.references && d.references.zeptos) || {};
  const nr = (d.references && d.references.nanocode_rust) || {};
  const cs = (d.cold_startup && d.cold_startup["nanocode --help"]) || {};
  const wn = (d.wasm_runtimes && d.wasm_runtimes.node) || {};
  const wb = (d.wasm_runtimes && d.wasm_runtimes.bun) || {};

  const ncNativeMB = a.nanocode ? a.nanocode.raw_bytes / 1e6 : 4.43;
  const zeptosMB = (z.zeptos_bytes || 16699600) / 1e6;
  const rustMB = (nr.native_bytes || 92798976) / 1e6;

  const ncWasmKB = a["nanocode.wasm"] ? a["nanocode.wasm"].raw_bytes / 1e3 : 446.3;
  const ncResKB = a["nanocode_resume.wasm"] ? a["nanocode_resume.wasm"].raw_bytes / 1e3 : 109.7;
  const zWasmKB = (z.wasm_bytes || 722024) / 1e3;

  const rssKB = cs.max_rss_kb ? cs.max_rss_kb.median : 2780;
  const startMs = cs.wall_ms ? cs.wall_ms.median : 3.5;

  document.getElementById("pill-native").textContent = "Native: " + ncNativeMB.toFixed(2) + " MB (" + (zeptosMB / ncNativeMB).toFixed(1) + "× < zeptos)";
  document.getElementById("pill-wasm").textContent = "WASM: " + ncWasmKB.toFixed(0) + " KB + " + ncResKB.toFixed(0) + " KB";
  document.getElementById("pill-rss").textContent = "Startup: " + startMs + " ms / " + rssKB + " KB RSS";

  document.getElementById("kpi-grid").innerHTML =
    '<div class="kpi"><div class="kpi-label">vs nanocode (Rust)</div><div class="kpi-val">' + (rustMB / ncNativeMB).toFixed(1) + '× smaller</div><div class="kpi-sub">' + ncNativeMB.toFixed(2) + ' MB vs 88.5 MB ref</div></div>' +
    '<div class="kpi"><div class="kpi-label">Cold Startup (vfork)</div><div class="kpi-val">' + startMs + ' ms</div><div class="kpi-sub">Peak RSS ' + rssKB + ' KB (Live)</div></div>' +
    '<div class="kpi"><div class="kpi-label">MWS WASM Loop</div><div class="kpi-val">' + (wn.mws_per_turn_us ? wn.mws_per_turn_us.median + " µs" : "n/a") + '</div><div class="kpi-sub">1 gate/turn • 0 imports</div></div>';

  document.getElementById("box-size").innerHTML =
    '<div class="metric-title"><span>Native Binary Size (Lower is Better)</span><span>Live vs Reference</span></div>' +
    barRow("nanocode-blood", ncNativeMB, rustMB, ncNativeMB.toFixed(2) + " MB", "fill-blood") +
    barRow("zeptos (ref)", zeptosMB, rustMB, zeptosMB.toFixed(2) + " MB", "fill-ref") +
    barRow("nanocode Rust (ref)", rustMB, rustMB, "88.5 MB", "fill-ref");

  document.getElementById("box-wasm").innerHTML =
    '<div class="metric-title"><span>WASM Module Footprint (0-Import Freestanding)</span><span>Raw Bytes</span></div>' +
    barRow("split resume.wasm", ncResKB, zWasmKB, ncResKB.toFixed(1) + " KB", "fill-green") +
    barRow("nanocode.wasm", ncWasmKB, zWasmKB, ncWasmKB.toFixed(1) + " KB", "fill-blood") +
    barRow("zeptos.wasm (ref)", zWasmKB, zWasmKB, zWasmKB.toFixed(1) + " KB", "fill-ref");

  const maxRss = Math.max(rssKB, z.zeptos_turn_rss_kb || 5688);
  document.getElementById("box-rss").innerHTML =
    '<div class="metric-title"><span>Peak RSS Memory (vfork+wait4 rusage)</span><span>KiB</span></div>' +
    barRow("nanocode-blood", rssKB, maxRss, rssKB + " KB", "fill-green") +
    barRow("zeptos start (ref)", z.zeptos_startup_rss_kb || 3040, maxRss, (z.zeptos_startup_rss_kb || 3040) + " KB", "fill-ref") +
    barRow("zeptos turn (ref)", z.zeptos_turn_rss_kb || 5688, maxRss, (z.zeptos_turn_rss_kb || 5688) + " KB", "fill-ref");

  const nTurn = wn.mws_per_turn_us ? wn.mws_per_turn_us.median : 600;
  const bTurn = wb.mws_per_turn_us ? wb.mws_per_turn_us.median : 650;
  const resWarm = wn.split_resume_warm_us ? wn.split_resume_warm_us.median : 190;
  const maxTurn = Math.max(nTurn, bTurn, 100);
  document.getElementById("box-runtimes").innerHTML =
    '<div class="metric-title"><span>WASM Throughput: Node 24 vs Bun 1.4.4</span><span style="text-transform:none;">µs / turn (Live)</span></div>' +
    barRow("Node 24 MWS", nTurn, maxTurn, nTurn + " µs/t", "fill-blue") +
    barRow("Bun 1.4.4 MWS", bTurn, maxTurn, bTurn + " µs/t", "fill-blood") +
    barRow("Split Resume (warm)", resWarm, maxTurn, resWarm + " µs", "fill-green");
}

function runStep(step) {
  return new Promise((resolve) => {
    if (currentES) { currentES.close(); currentES = null; }
    document.querySelectorAll(".step-btn").forEach((b) => b.classList.remove("active"));
    const btn = document.querySelector('.step-btn[data-step="' + step + '"]');
    if (btn) btn.classList.add("active");
    statusChip.textContent = "Running: " + step + "…";
    statusChip.dataset.state = "running";

    const es = new EventSource("/api/run?step=" + encodeURIComponent(step));
    currentES = es;

    es.addEventListener("cmd", (e) => {
      const d = JSON.parse(e.data);
      appendSpan("t-cmd", "$ " + d.display + String.fromCharCode(10));
    });
    es.addEventListener("stdout", (e) => {
      const d = JSON.parse(e.data);
      appendSpan("t-out", d.text);
    });
    es.addEventListener("stderr", (e) => {
      const d = JSON.parse(e.data);
      appendSpan("t-err", d.text);
    });
    es.addEventListener("exit", (e) => {
      const d = JSON.parse(e.data);
      appendSpan("t-meta", "[exit=" + d.code + " • " + d.elapsed_ms + " ms]" + String.fromCharCode(10));
      if (d.code !== 0) es.onerror();
    });
    es.addEventListener("done", async (e) => {
      const d = JSON.parse(e.data);
      es.close();
      currentES = null;
      if (btn) { btn.classList.remove("active"); btn.classList.add("done"); }
      statusChip.textContent = "Done: " + step + " (" + d.total_ms + " ms)";
      statusChip.dataset.state = "idle";
      if (step === "compare" || step === "bench") await loadBenchResults();
      resolve();
    });
    es.onerror = () => {
      es.close();
      currentES = null;
      if (btn) btn.classList.remove("active", "done");
      statusChip.textContent = "Failed: " + step;
      statusChip.dataset.state = "failed";
      resolve();
    };
  });
}

window.__runStep = runStep;
loadBenchResults();
</script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Main UI HTTP Server
// ---------------------------------------------------------------------------
const uiServer = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || "/", "http://127.0.0.1");
  if (urlObj.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(HTML_PAGE);
    return;
  }
  if (urlObj.pathname === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, dist_bin: fs.existsSync(DIST_BIN), mock_llm: mockLlmBaseUrl }));
    return;
  }
  if (urlObj.pathname === "/api/results") {
    if (fs.existsSync(RESULTS_JSON)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(fs.readFileSync(RESULTS_JSON, "utf8"));
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bench/results.json not found yet" }));
    }
    return;
  }
  if (urlObj.pathname === "/api/run") {
    const step = urlObj.searchParams.get("step") || "help";
    const commands = getCommandsForStep(step);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const sendEvent = (ev, data) => {
      res.write("event: " + ev + "\ndata: " + JSON.stringify(data) + "\n\n");
    };
    await runCommandSequence(commands, sendEvent);
    res.end();
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});

mockLlmServer.listen(0, "127.0.0.1", () => {
  const mp = mockLlmServer.address().port;
  mockLlmBaseUrl = "http://127.0.0.1:" + mp;
  uiServer.listen(requestedPort, "127.0.0.1", () => {
    const up = uiServer.address().port;
    console.log("READY http://127.0.0.1:" + up);
  });
});

function cleanup() {
  try { uiServer.close(); } catch {}
  try { mockLlmServer.close(); } catch {}
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  process.exit(0);
}
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
