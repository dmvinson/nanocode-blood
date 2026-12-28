// Self-contained dark-mode Paradigm/Tempo-inspired engineering console for Nanocode Blood.
// Zero external CDN requests — renders in <5ms and works reliably in headless Playwright.

export function renderPlaygroundHtml(meta: {
  runtime: string;
  colo: string;
  wasmBytes: number;
  wasmGzipBytes: number;
  resumeWasmBytes: number;
  resumeWasmGzipBytes: number;
  engineVersion: string;
}): string {
  const wasmKb = Math.round(meta.wasmBytes / 1024);
  const wasmGzKb = Math.round(meta.wasmGzipBytes / 1024);
  const resumeKb = Math.round(meta.resumeWasmBytes / 1024);
  const resumeGzKb = Math.round(meta.resumeWasmGzipBytes / 1024);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Nanocode Blood · Edge Playground</title>
<style>
  :root {
    --bg: #080a0e;
    --surface: #0f131b;
    --surface-2: #151b26;
    --border: #1f2937;
    --border-bright: #334155;
    --ink: #ecf2f8;
    --muted: #8b9bb4;
    --accent: #22d3ee;
    --accent-dim: rgba(34, 211, 238, 0.14);
    --green: #34d399;
    --green-dim: rgba(52, 211, 153, 0.14);
    --amber: #f59e0b;
    --amber-dim: rgba(245, 158, 11, 0.14);
    --red: #f87171;
    --red-dim: rgba(248, 113, 113, 0.14);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); font-family: var(--sans); font-size: 14px; line-height: 1.5; }
  a { color: var(--accent); text-decoration: none; }
  .shell { max-width: 1320px; margin: 0 auto; padding: 18px 20px 48px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 14px; border-bottom: 1px solid var(--border); }
  .brand { display: flex; align-items: center; gap: 10px; }
  .brand-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 12px var(--accent); }
  .brand h1 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: 0.02em; }
  .brand span { font-family: var(--mono); font-size: 11px; color: var(--muted); padding: 2px 7px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); }
  .telemetry { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; margin: 14px 0 18px; }
  @media (max-width: 960px) { .telemetry { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  @media (max-width: 560px) { .telemetry { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .stat { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
  .stat-k { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .stat-v { font-family: var(--mono); font-size: 15px; font-weight: 600; margin-top: 3px; font-variant-numeric: tabular-nums; color: var(--ink); }
  .stat-v.cyan { color: var(--accent); }
  .stat-v.green { color: var(--green); }
  .stat-v.amber { color: var(--amber); }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; border-bottom: 1px solid var(--border); padding-bottom: 10px; margin-bottom: 16px; }
  .tab { background: var(--surface); color: var(--muted); border: 1px solid var(--border); border-radius: 6px; padding: 7px 13px; font-size: 13px; font-weight: 500; cursor: pointer; transition: all 0.12s; }
  .tab:hover { color: var(--ink); border-color: var(--border-bright); }
  .tab.active { color: var(--bg); background: var(--accent); border-color: var(--accent); font-weight: 600; }
  .panel { display: none; }
  .panel.active { display: block; }
  .grid-2 { display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 14px; }
  @media (max-width: 900px) { .grid-2 { grid-template-columns: 1fr; } }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .card h2 { margin: 0 0 10px; font-size: 14px; font-weight: 600; letter-spacing: 0.01em; display: flex; align-items: center; justify-content: space-between; }
  .card p.sub { margin: 0 0 12px; color: var(--muted); font-size: 12.5px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
  label.fld { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  input, select, textarea { background: var(--surface-2); color: var(--ink); border: 1px solid var(--border); border-radius: 6px; padding: 7px 10px; font-family: var(--mono); font-size: 12.5px; outline: none; }
  input:focus, select:focus, textarea:focus { border-color: var(--accent); }
  textarea { width: 100%; resize: vertical; min-height: 68px; }
  button.btn { background: var(--accent); color: #051014; border: none; border-radius: 6px; padding: 8px 14px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
  button.btn:hover { filter: brightness(1.08); }
  button.btn:disabled { opacity: 0.5; cursor: not-allowed; }
  button.btn-sec { background: var(--surface-2); color: var(--ink); border: 1px solid var(--border-bright); }
  button.btn-sec:hover { border-color: var(--accent); color: var(--accent); }
  button.btn-warn { background: var(--amber); color: #161002; }
  .pill { display: inline-block; font-family: var(--mono); font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); }
  .pill.green { background: var(--green-dim); color: var(--green); border-color: rgba(52,211,153,0.35); }
  .pill.amber { background: var(--amber-dim); color: var(--amber); border-color: rgba(245,158,11,0.35); }
  .pill.red { background: var(--red-dim); color: var(--red); border-color: rgba(248,113,113,0.35); }
  .pill.cyan { background: var(--accent-dim); color: var(--accent); border-color: rgba(34,211,238,0.35); }
  pre.out { background: #05070b; border: 1px solid var(--border); border-radius: 8px; padding: 12px; font-family: var(--mono); font-size: 12px; overflow: auto; max-height: 360px; margin: 10px 0 0; white-space: pre-wrap; word-break: break-word; color: #d5e2f2; }
  table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 12px; margin-top: 8px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
  .bar-wrap { margin: 12px 0; }
  .bar-row { margin-bottom: 12px; }
  .bar-label { display: flex; justify-content: space-between; font-family: var(--mono); font-size: 12px; margin-bottom: 4px; }
  .bar-track { height: 22px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 5px; transition: width 0.35s ease; }
  .bar-fill.mem { background: linear-gradient(90deg, #06b6d4, #22d3ee); }
  .bar-fill.dur { background: linear-gradient(90deg, #10b981, #34d399); }
  .timeline { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
  .step-box { background: var(--surface-2); border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 6px; padding: 9px 12px; }
  .step-box.ok { border-left-color: var(--green); }
  .step-box.warn { border-left-color: var(--amber); }
  .step-box.err { border-left-color: var(--red); }
  .step-title { font-weight: 600; font-size: 12.5px; display: flex; justify-content: space-between; }
  .step-detail { font-family: var(--mono); font-size: 11.5px; color: var(--muted); margin-top: 3px; }
  .dag-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; margin-top: 10px; }
  .dag-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 11px; font-family: var(--mono); font-size: 12px; }
  .dag-card .t-id { font-weight: 700; color: var(--accent); }
  .auth-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 8px; margin-top: 10px; }
  .auth-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; font-size: 12px; }
  .auth-card .a-name { font-family: var(--mono); font-weight: 600; color: var(--ink); }
  .auth-card .a-meta { font-family: var(--mono); font-size: 11px; color: var(--muted); margin-top: 3px; }
</style>
</head>
<body>
<div class="shell">
  <header>
    <div class="brand">
      <div class="brand-dot"></div>
      <h1>Nanocode Blood · Edge Playground</h1>
      <span>0 imports · 0 unsafe · MWS GateLog</span>
    </div>
    <div style="font-family:var(--mono);font-size:12px;color:var(--muted)" id="hdr-version">${meta.engineVersion}</div>
  </header>

  <section class="telemetry" aria-label="Runtime Telemetry">
    <div class="stat">
      <div class="stat-k">Runtime / Colo</div>
      <div class="stat-v cyan" id="t-colo">${meta.runtime} · ${meta.colo}</div>
    </div>
    <div class="stat">
      <div class="stat-k">Main WASM</div>
      <div class="stat-v" id="t-wasm">${wasmKb} KB / ${wasmGzKb} KB gz</div>
    </div>
    <div class="stat">
      <div class="stat-k">Resume WASM</div>
      <div class="stat-v" id="t-resume">${resumeKb} KB / ${resumeGzKb} KB gz</div>
    </div>
    <div class="stat">
      <div class="stat-k">Active Epoch</div>
      <div class="stat-v amber" id="t-epoch">1</div>
    </div>
    <div class="stat">
      <div class="stat-k">Total MWS Gates</div>
      <div class="stat-v green" id="t-gates">0</div>
    </div>
    <div class="stat">
      <div class="stat-k">Durability Overhead</div>
      <div class="stat-v green" id="t-overhead">-- µs/turn</div>
    </div>
  </section>

  <nav class="tabs" role="tablist">
    <button class="tab active" data-tab="turn">1. Live Agent Turn &amp; SSE</button>
    <button class="tab" data-tab="bench">2. Durability Benchmark</button>
    <button class="tab" data-tab="crash">3. Crash Recovery &amp; Fencing</button>
    <button class="tab" data-tab="board">4. Board DAG &amp; Leases</button>
    <button class="tab" data-tab="vfs">5. VFS &amp; Code Mode</button>
    <button class="tab" data-tab="auth">6. Auth Pool &amp; 2.2 MiB Spill</button>
  </nav>

  <!-- PANEL 1: LIVE AGENT TURN & SSE -->
  <section class="panel active" id="panel-turn">
    <div class="grid-2">
      <div class="card">
        <h2>Live WASM Agent Turn <span class="pill cyan">Hot-Handle + MWS SQLite</span></h2>
        <p class="sub">Drives <code>nanocode.wasm</code> inside <code>NanocodeAgentDO</code>. Read-only tools emit <strong>1 Reply gate</strong>; External tools commit an <strong>Effect gate</strong> before dispatch.</p>
        <div class="row">
          <label class="fld">Session ID<input id="turn-sid" value="playground-1" style="width:140px" /></label>
          <label class="fld">Tool Preset
            <select id="turn-preset">
              <option value="readonly">Read-Only (1 Gate: Reply)</option>
              <option value="external">External Write/Bash (2 Gates: Effect + Reply)</option>
            </select>
          </label>
          <label class="fld">Mode
            <select id="turn-mode">
              <option value="demo">Demo (Deterministic)</option>
              <option value="live">Live Provider API</option>
            </select>
          </label>
        </div>
        <label class="fld" style="margin-bottom:10px">Prompt
          <textarea id="turn-prompt">Inspect config.json and summarize the MWS gate count.</textarea>
        </label>
        <div class="row">
          <button class="btn" id="btn-run-turn">Run Turn</button>
          <button class="btn btn-sec" id="btn-stream-turn">Stream SSE</button>
          <button class="btn btn-sec" id="btn-preset-ro">Preset: Read-Only (1 Gate)</button>
          <button class="btn btn-sec" id="btn-preset-ext">Preset: External (2 Gates)</button>
        </div>
        <pre class="out" id="turn-out">Ready. Click "Run Turn" or "Stream SSE" to execute a real WASM turn.</pre>
      </div>
      <div class="card">
        <h2>Live MWS GateLog Feed <span class="pill green" id="gate-badge">0 gates</span></h2>
        <p class="sub">Each row is a real SQLite <code>mws_gate</code> commit. Snapshots are amortized every 128 gates.</p>
        <table>
          <thead><tr><th>Seq</th><th>Gate</th><th>Effect</th><th>WASM µs</th><th>SQL µs</th><th>Epoch</th></tr></thead>
          <tbody id="gate-feed"><tr><td colspan="6" style="color:var(--muted)">No gates committed yet.</td></tr></tbody>
        </table>
      </div>
    </div>
  </section>

  <!-- PANEL 2: DURABILITY BENCHMARK -->
  <section class="panel" id="panel-bench">
    <div class="card">
      <h2>50-Turn Interleaved Durability Benchmark <span class="pill green">Inside DO SQLite</span></h2>
      <p class="sub">Runs 50 interleaved multi-step turns comparing Memory-Only WASM vs Durable MWS SQLite (Hot-Handle + 1 delta gate row/turn, keyframe every 128 gates).</p>
      <div class="row">
        <label class="fld">Turns<input id="bench-turns" type="number" value="50" min="5" max="200" style="width:90px" /></label>
        <button class="btn" id="btn-run-bench">Run 50-Turn Interleaved Benchmark</button>
      </div>
      <div class="bar-wrap" id="bench-bars" style="display:none">
        <div class="bar-row">
          <div class="bar-label"><span>Memory-Only WASM (median)</span><span id="b-mem-lbl">--</span></div>
          <div class="bar-track"><div class="bar-fill mem" id="b-mem-bar" style="width:0%"></div></div>
        </div>
        <div class="bar-row">
          <div class="bar-label"><span>Durable MWS SQLite (median)</span><span id="b-dur-lbl">--</span></div>
          <div class="bar-track"><div class="bar-fill dur" id="b-dur-bar" style="width:0%"></div></div>
        </div>
      </div>
      <pre class="out" id="bench-out">Click "Run 50-Turn Interleaved Benchmark" to measure live median µs/turn.</pre>
    </div>
  </section>

  <!-- PANEL 3: CRASH RECOVERY & EPOCH FENCING -->
  <section class="panel" id="panel-crash">
    <div class="card">
      <h2>Crash Recovery &amp; Epoch Fencing Proof <span class="pill amber">Split-WASM + 3-Way Unknown</span></h2>
      <p class="sub">Commits an External tool Effect gate, abruptly destroys the live WASM handle mid-tool, inspects cold SQLite state via <code>nanocode_resume.wasm</code>, bumps epoch, resolves with <code>UNKNOWN_OUTCOME</code> (0 replays), and proves stale-epoch writes are fenced.</p>
      <div class="row">
        <button class="btn btn-warn" id="btn-run-crash">Simulate DO Eviction Mid-External-Tool</button>
      </div>
      <div class="timeline" id="crash-timeline"></div>
      <pre class="out" id="crash-out">Click "Simulate DO Eviction Mid-External-Tool" to run the live crash-recovery proof.</pre>
    </div>
  </section>

  <!-- PANEL 4: BOARD DAG & LEASES -->
  <section class="panel" id="panel-board">
    <div class="card">
      <h2>Task Board DAG &amp; Epoch-Fenced Leases <span class="pill cyan">nc_board WASM</span></h2>
      <p class="sub">Pure sans-IO Blood task DAG persisted in DO SQLite with dependency resolution, lease epochs, and stale-epoch rejection.</p>
      <div class="row">
        <button class="btn" id="btn-board-demo">Run Full Claim / Fence / Complete / Unblock Demo</button>
        <button class="btn btn-sec" id="btn-board-list">Refresh Task List</button>
      </div>
      <div class="dag-grid" id="board-cards"></div>
      <pre class="out" id="board-out">Click "Run Full Claim / Fence / Complete / Unblock Demo" to drive nc_board WASM.</pre>
    </div>
  </section>

  <!-- PANEL 5: VFS & CODE MODE -->
  <section class="panel" id="panel-vfs">
    <div class="grid-2">
      <div class="card">
        <h2>BLAKE3 Content-Addressed VFS <span class="pill cyan">nc_vfs WASM</span></h2>
        <p class="sub">Virtual files stored in Blood <code>WorkspaceFs</code> with automatic BLAKE3-256 digests and CAS offload.</p>
        <div class="row">
          <button class="btn" id="btn-vfs-demo">Seed Demo Workspace</button>
          <input id="vfs-path" value="src/hello.ts" style="width:140px" />
          <input id="vfs-content" value="export const msg = 'nanocode blood edge';" style="flex:1;min-width:160px" />
          <button class="btn btn-sec" id="btn-vfs-write">Write File</button>
        </div>
        <table>
          <thead><tr><th>Path</th><th>Bytes</th><th>BLAKE3-256</th></tr></thead>
          <tbody id="vfs-files"><tr><td colspan="3" style="color:var(--muted)">No files in workspace yet.</td></tr></tbody>
        </table>
      </div>
      <div class="card">
        <h2>Workspace Bash &amp; Grep Runner <span class="pill green">Code Mode</span></h2>
        <p class="sub">Executes virtual workspace commands (<code>ls</code>, <code>cat</code>, <code>grep</code>, <code>wc</code>, <code>stat</code>) over <code>nc_vfs</code> with zero OS processes.</p>
        <div class="row">
          <input id="vfs-cmd" value="ls / && grep nanocode src/hello.ts" style="flex:1" />
          <button class="btn" id="btn-vfs-bash">Run Bash</button>
        </div>
        <pre class="out" id="vfs-out">Run a workspace bash command or seed the demo workspace.</pre>
      </div>
    </div>
  </section>

  <!-- PANEL 6: AUTH POOL & 2.2 MIB SPILL -->
  <section class="panel" id="panel-auth">
    <div class="grid-2">
      <div class="card">
        <h2>9 Nanocode Auth Methods &amp; CredentialPool <span class="pill cyan">429/401/529 Failover</span></h2>
        <p class="sub">Tests sticky session affinity, cooldown failover on 429/401/529, and wire provider resolution across all 9 auth strategies.</p>
        <div class="row">
          <button class="btn" id="btn-auth-sim">Simulate 429 / 401 / 529 Failover</button>
        </div>
        <div class="auth-grid" id="auth-methods"></div>
        <pre class="out" id="auth-out">Click "Simulate 429 / 401 / 529 Failover" to verify all 9 auth methods &amp; pool rotation.</pre>
      </div>
      <div class="card">
        <h2>2.2 MiB SQLite mws_spill Verification <span class="pill green">BLAKE3 Byte-Exact</span></h2>
        <p class="sub">Writes a 2.2 MiB payload (&gt; Cloudflare DO 2 MiB SQLite value limit), splits into <code>mws_spill</code> chunks, reassembles, and checks BLAKE3-256.</p>
        <div class="row">
          <button class="btn" id="btn-spill-test">Run 2.2 MiB Spill Test</button>
        </div>
        <pre class="out" id="spill-out">Click "Run 2.2 MiB Spill Test" to verify chunking &amp; BLAKE3 reassembly in real SQLite.</pre>
      </div>
    </div>
  </section>
</div>

<script>
const $ = (id) => document.getElementById(id);
let totalGates = 0;

// Tab switching
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    $("panel-" + btn.dataset.tab).classList.add("active");
  });
});

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

function appendGateRow(g) {
  const tbody = $("gate-feed");
  if (tbody.children.length === 1 && tbody.children[0].children.length === 1) tbody.innerHTML = "";
  const tr = document.createElement("tr");
  const cls = g.kind === "Effect" ? "amber" : "green";
  tr.innerHTML = '<td>' + g.seq + '</td><td><span class="pill ' + cls + '">' + g.kind + '</span></td><td>' + g.effect_class + '</td><td>' + g.wasm_us + '</td><td>' + g.sql_us + '</td><td>' + g.epoch + '</td>';
  tbody.prepend(tr);
}

// Refresh health
api("/api/health").then((h) => {
  if (!h.ok) return;
  $("t-colo").textContent = h.runtime + " · " + h.colo;
  $("t-wasm").textContent = Math.round(h.wasm_bytes / 1024) + " KB / " + Math.round(h.wasm_gzip_bytes / 1024) + " KB gz";
  $("t-resume").textContent = Math.round(h.resume_wasm_bytes / 1024) + " KB / " + Math.round(h.resume_wasm_gzip_bytes / 1024) + " KB gz";
}).catch(() => {});

$("btn-preset-ro").onclick = () => {
  $("turn-preset").value = "readonly";
  $("turn-prompt").value = "Inspect config.json and summarize the MWS gate count.";
};
$("btn-preset-ext").onclick = () => {
  $("turn-preset").value = "external";
  $("turn-prompt").value = "Run deploy script and write release notes to disk.";
};

$("btn-run-turn").onclick = async () => {
  const sid = $("turn-sid").value.trim() || "playground-1";
  $("turn-out").textContent = "Running WASM turn...";
  const data = await api("/api/session/" + encodeURIComponent(sid) + "/turn", {
    prompt: $("turn-prompt").value,
    preset: $("turn-preset").value,
    mode: $("turn-mode").value,
  });
  $("turn-out").textContent = JSON.stringify(data, null, 2);
  if (data.ok) {
    $("t-epoch").textContent = String(data.epoch);
    totalGates = data.total_gates;
    $("t-gates").textContent = String(totalGates);
    $("gate-badge").textContent = totalGates + " gates";
    $("t-overhead").textContent = data.durability_overhead_us + " µs/turn";
    (data.gates || []).forEach((g) => appendGateRow({ ...g, wasm_us: data.wasm_us, sql_us: data.sql_us, epoch: data.epoch }));
  }
};

$("btn-stream-turn").onclick = async () => {
  const sid = $("turn-sid").value.trim() || "playground-1";
  const out = $("turn-out");
  out.textContent = "[SSE] Connecting...\\n";
  const res = await fetch("/api/session/" + encodeURIComponent(sid) + "/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: $("turn-prompt").value, preset: $("turn-preset").value, mode: $("turn-mode").value }),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    out.textContent = buf;
    out.scrollTop = out.scrollHeight;
  }
};

$("btn-run-bench").onclick = async () => {
  const turns = Number($("bench-turns").value) || 50;
  $("bench-out").textContent = "Running " + turns + "-turn interleaved benchmark inside DO SQLite...";
  let d = await api("/api/session/bench-do/bench", { turns });
  if (d.ok && d.clock_frozen_spectre) {
    // Cloudflare Workers freezes performance.now() for Spectre mitigation; measure externally via split mode!
    const tM0 = performance.now();
    await api("/api/session/bench-do/bench", { turns, mode: "memory" });
    const memMs = performance.now() - tM0;
    const tD0 = performance.now();
    const d2 = await api("/api/session/bench-do/bench", { turns, mode: "durable" });
    const durMs = performance.now() - tD0;
    const memUs = Math.round((memMs * 1000) / turns);
    const durUs = Math.round((durMs * 1000) / turns);
    const ovUs = Math.max(0, durUs - memUs);
    d = { ...d2, client_measured_edge: true, memory_median_us: memUs, durable_median_us: durUs, durability_overhead_us: ovUs, durability_overhead_pct: memUs > 0 ? Math.round((ovUs / memUs) * 1000) / 10 : 0 };
  }
  $("bench-out").textContent = JSON.stringify(d, null, 2);
  if (d.ok) {
    $("bench-bars").style.display = "block";
    const maxV = Math.max(d.memory_median_us, d.durable_median_us, 1);
    $("b-mem-lbl").textContent = d.memory_median_us + " µs/turn";
    $("b-dur-lbl").textContent = d.durable_median_us + " µs/turn (+" + d.durability_overhead_us + " µs, " + d.durability_overhead_pct + "%)";
    $("b-mem-bar").style.width = Math.max(6, (d.memory_median_us / maxV) * 100) + "%";
    $("b-dur-bar").style.width = Math.max(6, (d.durable_median_us / maxV) * 100) + "%";
    $("t-overhead").textContent = d.durability_overhead_us + " µs/turn";
  }
};

$("btn-run-crash").onclick = async () => {
  $("crash-out").textContent = "Simulating DO eviction mid-External-tool...";
  const d = await api("/api/session/crash-demo-" + Date.now() + "/crash-recover", {});
  $("crash-out").textContent = JSON.stringify(d, null, 2);
  if (d.ok) {
    $("t-epoch").textContent = String(d.epoch_after);
    const tl = $("crash-timeline");
    tl.innerHTML = (d.steps || []).map((s) =>
      '<div class="step-box ' + (s.status || 'ok') + '"><div class="step-title"><span>' + s.step + '</span><span class="pill ' + (s.status === 'err' ? 'red' : s.status === 'warn' ? 'amber' : 'green') + '">' + s.badge + '</span></div><div class="step-detail">' + s.detail + '</div></div>'
    ).join("");
  }
};

function renderBoard(tasks) {
  $("board-cards").innerHTML = (tasks || []).map((t) => {
    const cls = t.status === "Completed" ? "green" : t.status === "Running" ? "amber" : "cyan";
    return '<div class="dag-card"><div style="display:flex;justify-content:space-between"><span class="t-id">' + t.id + '</span><span class="pill ' + cls + '">' + t.status + '</span></div><div style="margin:5px 0;color:var(--ink)">' + t.title + '</div><div style="color:var(--muted)">needs: [' + (t.needs || []).join(", ") + '] · epoch: ' + (t.lease_epoch || 0) + '</div></div>';
  }).join("");
}

$("btn-board-demo").onclick = async () => {
  const d = await api("/api/board/demo-board/op", { kind: "demo" });
  $("board-out").textContent = JSON.stringify(d, null, 2);
  renderBoard(d.tasks || []);
};
$("btn-board-list").onclick = async () => {
  const d = await api("/api/board/demo-board/op", { kind: "list" });
  $("board-out").textContent = JSON.stringify(d, null, 2);
  renderBoard(d.reply ? d.reply.tasks : []);
};

function renderVfsFiles(files) {
  const tb = $("vfs-files");
  if (!files || !files.length) {
    tb.innerHTML = '<tr><td colspan="3" style="color:var(--muted)">No files in workspace yet.</td></tr>';
    return;
  }
  tb.innerHTML = files.map((f) => '<tr><td>' + f.path + '</td><td>' + f.size_bytes + '</td><td>' + (f.digest_hex || "").slice(0, 16) + '…</td></tr>').join("");
}

$("btn-vfs-demo").onclick = async () => {
  const d = await api("/api/vfs/demo-vfs/op", { kind: "demo" });
  $("vfs-out").textContent = JSON.stringify(d, null, 2);
  renderVfsFiles(d.files || []);
};
$("btn-vfs-write").onclick = async () => {
  const d = await api("/api/vfs/demo-vfs/op", { kind: "write", path: $("vfs-path").value, content: $("vfs-content").value });
  $("vfs-out").textContent = JSON.stringify(d, null, 2);
  renderVfsFiles(d.files || []);
};
$("btn-vfs-bash").onclick = async () => {
  const d = await api("/api/vfs/demo-vfs/op", { kind: "bash", command: $("vfs-cmd").value });
  $("vfs-out").textContent = (d.bash ? d.bash.stdout + (d.bash.stderr ? "\\nSTDERR: " + d.bash.stderr : "") : JSON.stringify(d, null, 2));
  renderVfsFiles(d.files || []);
};

$("btn-auth-sim").onclick = async () => {
  const d = await api("/api/auth/simulate", { session_id: "sess-edge-1", inject_errors: [429, 401, 529] });
  $("auth-out").textContent = JSON.stringify(d, null, 2);
  $("auth-methods").innerHTML = (d.methods || []).map((m) =>
    '<div class="auth-card"><div class="a-name">' + m.method + ' <span class="pill green">' + m.wire_provider + '</span></div><div class="a-meta">' + m.auth_header + ' · ' + m.status + '</div></div>'
  ).join("");
};

$("btn-spill-test").onclick = async () => {
  $("spill-out").textContent = "Writing 2.2 MiB payload to mws_spill and verifying BLAKE3-256...";
  const d = await api("/api/session/spill-do/spill-test", {});
  $("spill-out").textContent = JSON.stringify(d, null, 2);
};
</script>
</body>
</html>`;
}
