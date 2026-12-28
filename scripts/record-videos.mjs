#!/usr/bin/env node
/**
 * scripts/record-videos.mjs
 *
 * Playwright + ffmpeg video recording pipeline for nanocode-blood.
 *
 * Records:
 *   1. 01-cloudflare-playground.mp4 (1280x800, 30fps, H.264 yuv420p)
 *      Drives the Nanocode Blood Edge Playground UI at --url.
 *   2. 02-cli-and-benchmarks.mp4 (1280x800, 30fps, H.264 yuv420p)
 *      Starts scripts/cli-showcase-ui.mjs, runs real dist/nanocode & compare.mjs
 *      subprocesses live, and records the terminal + comparison charts.
 *
 * Extracts 5 evenly-spaced PNG frames per video into <out-dir>/frames/.
 *
 * Usage:
 *   node scripts/record-videos.mjs [--url http://127.0.0.1:8787] [--out-dir ./videos] [--only playground|cli|all]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    url: "http://127.0.0.1:8787",
    outDir: path.join(REPO_ROOT, "videos"),
    only: "all",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (a === "--out-dir" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (a === "--only" && argv[i + 1]) opts.only = argv[++i];
  }
  if (!["playground", "cli", "all"].includes(opts.only)) {
    throw new Error("--only must be one of: playground, cli, all");
  }
  return opts;
}

function detectPlaywrightPython() {
  const candidates = [
    "/opt/hand-tools/.local/share/uv/tools/playwright/bin/python",
    "python3",
  ];
  for (const py of candidates) {
    if (py.startsWith("/") && !fs.existsSync(py)) continue;
    const chk = spawnSync(py, ["-c", "import playwright.sync_api; print('OK')"], {
      encoding: "utf8",
      env: getPlaywrightEnv(),
    });
    if (chk.status === 0 && (chk.stdout || "").includes("OK")) {
      return py;
    }
  }
  throw new Error(
    "Playwright Python runtime not found. Checked /opt/hand-tools/.local/share/uv/tools/playwright/bin/python and python3."
  );
}

function getPlaywrightEnv() {
  const env = { ...process.env };
  if (!env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync("/opt/hand-tools/.cache/ms-playwright")) {
    env.PLAYWRIGHT_BROWSERS_PATH = "/opt/hand-tools/.cache/ms-playwright";
  }
  return env;
}

function ensureFfmpeg() {
  const chk = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  if (chk.status !== 0) throw new Error("ffmpeg not found in PATH");
}

function transcodeWebmToMp4(webmPath, mp4Path) {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-i", webmPath,
      "-vf", "scale=1280:800:force_original_aspect_ratio=decrease,pad=1280:800:(ow-iw)/2:(oh-ih)/2,fps=30",
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", "20",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      "-an",
      mp4Path,
    ],
    { stdio: "inherit" }
  );
}

function extractFiveFrames(mp4Path, framesDir, stem) {
  fs.mkdirSync(framesDir, { recursive: true });
  const probe = spawnSync(
    "ffprobe",
    [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      mp4Path,
    ],
    { encoding: "utf8" }
  );
  const duration = Math.max(0.5, parseFloat((probe.stdout || "5").trim()) || 5);
  const frames = [];
  // 5 evenly-spaced timestamps: 10%, 30%, 50%, 70%, 90% of duration
  const fracs = [0.1, 0.3, 0.5, 0.7, 0.9];
  for (let i = 0; i < fracs.length; i++) {
    const ts = Math.max(0, Math.min(duration - 0.05, duration * fracs[i]));
    const outPng = path.join(framesDir, stem + "-frame-0" + (i + 1) + ".png");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-ss", ts.toFixed(3),
        "-i", mp4Path,
        "-frames:v", "1",
        "-q:v", "2",
        outPng,
      ],
      { stdio: "pipe" }
    );
    frames.push(outPng);
  }
  return { duration: Math.round(duration * 100) / 100, frames };
}

function runPythonPlaywright(pyBin, scriptText, argsObj) {
  const tmpScript = path.join(os.tmpdir(), "nc-pw-" + process.pid + "-" + Date.now() + ".py");
  fs.writeFileSync(tmpScript, scriptText);
  try {
    const res = spawnSync(pyBin, [tmpScript, JSON.stringify(argsObj)], {
      encoding: "utf8",
      env: getPlaywrightEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 300_000,
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.status !== 0) {
      throw new Error("Playwright script failed with exit code " + res.status);
    }
    const lines = (res.stdout || "").trim().split("\n");
    const marker = lines.reverse().find((l) => l.startsWith("PW_RESULT:"));
    if (!marker) throw new Error("Playwright script did not emit PW_RESULT");
    return JSON.parse(marker.slice("PW_RESULT:".length));
  } finally {
    try { fs.unlinkSync(tmpScript); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Video 1: Cloudflare Edge Playground
// ---------------------------------------------------------------------------
const PLAYGROUND_PY = `
import json, os, re, sys, time
from playwright.sync_api import sync_playwright

cfg = json.loads(sys.argv[1])
url = cfg["url"]
video_dir = cfg["video_dir"]

def try_click(page, label, selectors, pause_ms=1800):
    for sel in selectors:
        try:
            loc = page.locator(sel).first
            if loc.count() > 0 and loc.is_visible():
                loc.scroll_into_view_if_needed()
                loc.click(timeout=5000)
                # Wait briefly for async work / network / spinner to settle
                page.wait_for_timeout(400)
                try:
                    page.wait_for_load_state("networkidle", timeout=15000)
                except Exception:
                    pass
                # Also wait while button is disabled (running async demo)
                t0 = time.time()
                while time.time() - t0 < 20:
                    try:
                        if not loc.is_disabled():
                            break
                    except Exception:
                        break
                    page.wait_for_timeout(250)
                page.wait_for_timeout(pause_ms)
                print(f"[playground] clicked: {label} ({sel})", flush=True)
                return True
        except Exception as e:
            continue
    print(f"[playground] skipped (not found): {label}", flush=True)
    return False

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(
        viewport={"width": 1280, "height": 800},
        record_video_dir=video_dir,
        record_video_size={"width": 1280, "height": 800},
    )
    page = context.new_page()
    page_errors = []
    page.on("pageerror", lambda e: page_errors.append(str(e)))
    page.goto(url, wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(1200)

    steps = [
        ("Tab 1: Preset Read-Only", ["#btn-preset-ro"], 400),
        ("Tab 1: Run Read-Only Turn (1 MWS gate)", ["#btn-run-turn"], 1600),
        ("Tab 1: Preset External Tool", ["#btn-preset-ext"], 400),
        ("Tab 1: Run External Tool Turn (Effect + Reply)", ["#btn-run-turn"], 1600),
        ("Tab 1: Stream SSE Turn", ["#btn-stream-turn"], 1800),
        ("Tab 2: Switch to Durability Benchmark", ["button.tab[data-tab='bench']"], 400),
        ("Tab 2: Run 50-Turn Interleaved Benchmark", ["#btn-run-bench"], 2400),
        ("Tab 3: Switch to Crash Recovery & Fencing", ["button.tab[data-tab='crash']"], 400),
        ("Tab 3: Simulate DO Eviction & Split-WASM Recovery", ["#btn-run-crash"], 2400),
        ("Tab 4: Switch to Board DAG & Leases", ["button.tab[data-tab='board']"], 400),
        ("Tab 4: Run Full Claim / Fence / Complete / Unblock Demo", ["#btn-board-demo"], 2000),
        ("Tab 5: Switch to VFS & Code Mode", ["button.tab[data-tab='vfs']"], 400),
        ("Tab 5: Seed Demo Workspace", ["#btn-vfs-demo"], 1200),
        ("Tab 5: Run Workspace Bash", ["#btn-vfs-bash"], 1600),
        ("Tab 6: Switch to Auth Pool & 2.2 MiB Spill", ["button.tab[data-tab='auth']"], 400),
        ("Tab 6: Simulate 429 / 401 / 529 Failover", ["#btn-auth-sim"], 1800),
        ("Tab 6: Run 2.2 MiB SQLite mws_spill Test", ["#btn-spill-test"], 2000),
    ]

    completed = []
    for label, sels, pause in steps:
        if try_click(page, label, sels, pause):
            completed.append(label)

    if page_errors:
        raise RuntimeError("Browser pageerror(s): " + "; ".join(page_errors))

    page.wait_for_timeout(1000)
    video_path = page.video.path()
    context.close()
    browser.close()
    print("PW_RESULT:" + json.dumps({"video_path": str(video_path), "completed_steps": completed, "page_errors": page_errors}), flush=True)
`;

// ---------------------------------------------------------------------------
// Video 2: CLI & Head-to-Head Benchmarks Showcase
// ---------------------------------------------------------------------------
const CLI_PY = `
import json, sys, time
from playwright.sync_api import sync_playwright

cfg = json.loads(sys.argv[1])
url = cfg["url"]
video_dir = cfg["video_dir"]

steps = ["help", "auth", "exec", "resume", "board", "bench", "compare"]

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(
        viewport={"width": 1280, "height": 800},
        record_video_dir=video_dir,
        record_video_size={"width": 1280, "height": 800},
    )
    page = context.new_page()
    page.goto(url, wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(1400)

    completed = []
    for step in steps:
        btn = page.locator(f".step-btn[data-step='{step}']").first
        btn.click()
        # Wait until status-chip transitions back to idle
        page.wait_for_function(
            "() => document.getElementById('status-chip')?.dataset.state === 'idle'",
            timeout=90000,
        )
        print(f"[cli-showcase] completed step: {step}", flush=True)
        completed.append(step)
        page.wait_for_timeout(1700 if step != "compare" else 2200)

    video_path = page.video.path()
    context.close()
    browser.close()
    print("PW_RESULT:" + json.dumps({"video_path": str(video_path), "completed_steps": completed}), flush=True)
`;

async function startCliShowcaseServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "cli-showcase-ui.mjs"), "--port", "0"], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Timed out waiting for cli-showcase-ui.mjs READY"));
    }, 15_000);

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const m = buf.match(/READY\s+(http:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, url: m[1] });
      }
    });
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("cli-showcase-ui.mjs exited early with code " + code));
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  ensureFfmpeg();
  const pyBin = detectPlaywrightPython();
  fs.mkdirSync(opts.outDir, { recursive: true });
  const framesDir = path.join(opts.outDir, "frames");
  fs.mkdirSync(framesDir, { recursive: true });

  const summary = { out_dir: opts.outDir, playwright_python: pyBin, recorded: [] };

  if (opts.only === "playground" || opts.only === "all") {
    const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), "nc-vid-pg-"));
    try {
      console.log("[record-videos] Recording 01-cloudflare-playground.mp4 from " + opts.url);
      const res = runPythonPlaywright(pyBin, PLAYGROUND_PY, { url: opts.url, video_dir: rawDir });
      const mp4Path = path.join(opts.outDir, "01-cloudflare-playground.mp4");
      transcodeWebmToMp4(res.video_path, mp4Path);
      const fr = extractFiveFrames(mp4Path, framesDir, "01-cloudflare-playground");
      summary.recorded.push({
        video: mp4Path,
        bytes: fs.statSync(mp4Path).size,
        duration_s: fr.duration,
        completed_steps: res.completed_steps,
        frames: fr.frames,
      });
    } finally {
      fs.rmSync(rawDir, { recursive: true, force: true });
    }
  }

  if (opts.only === "cli" || opts.only === "all") {
    const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), "nc-vid-cli-"));
    const srv = await startCliShowcaseServer();
    try {
      console.log("[record-videos] Recording 02-cli-and-benchmarks.mp4 from " + srv.url);
      const res = runPythonPlaywright(pyBin, CLI_PY, { url: srv.url, video_dir: rawDir });
      const mp4Path = path.join(opts.outDir, "02-cli-and-benchmarks.mp4");
      transcodeWebmToMp4(res.video_path, mp4Path);
      const fr = extractFiveFrames(mp4Path, framesDir, "02-cli-and-benchmarks");
      summary.recorded.push({
        video: mp4Path,
        bytes: fs.statSync(mp4Path).size,
        duration_s: fr.duration,
        completed_steps: res.completed_steps,
        frames: fr.frames,
      });
    } finally {
      srv.child.kill("SIGTERM");
      fs.rmSync(rawDir, { recursive: true, force: true });
    }
  }

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("[record-videos] ERROR:", err.message || err);
  process.exit(1);
});
