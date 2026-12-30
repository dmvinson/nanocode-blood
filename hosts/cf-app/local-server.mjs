// Pure Node 24 HTTP server mounting the EXACT same src/worker.ts handler and NanocodeAgentDO
// over real node:sqlite DatabaseSync + compiled dist/nanocode.wasm and dist/nanocode_resume.wasm.

import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import worker, { NanocodeAgentDO, registerWasmModules } from "./src/worker.ts";

function loadWasm() {
  const mainPath = new URL("./wasm/nanocode.wasm", import.meta.url);
  const resumePath = new URL("./wasm/nanocode_resume.wasm", import.meta.url);
  const fallbackMain = new URL("../../dist/nanocode.wasm", import.meta.url);
  const fallbackResume = new URL("../../dist/nanocode_resume.wasm", import.meta.url);

  const mainBytes = fs.existsSync(mainPath) ? fs.readFileSync(mainPath) : fs.readFileSync(fallbackMain);
  const resumeBytes = fs.existsSync(resumePath) ? fs.readFileSync(resumePath) : fs.readFileSync(fallbackResume);
  const mainMod = new WebAssembly.Module(mainBytes);
  const resumeMod = new WebAssembly.Module(resumeBytes);
  const mainGzip = zlib.gzipSync(mainBytes).byteLength;
  const resumeGzip = zlib.gzipSync(resumeBytes).byteLength;
  registerWasmModules(mainMod, resumeMod, {
    wasmBytes: mainBytes.byteLength,
    wasmGzipBytes: mainGzip,
    resumeWasmBytes: resumeBytes.byteLength,
    resumeWasmGzipBytes: resumeGzip,
  });
  return { mainMod, resumeMod, mainBytes, resumeBytes, mainGzip, resumeGzip };
}

function createNodeDoState(name) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF;");
  let txDepth = 0;
  let alarmTime = null;

  return {
    id: { toString: () => name },
    storage: {
      sql: {
        exec(query, ...params) {
          const stmt = db.prepare(query);
          const norm = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
          const isQuery = /^\s*(SELECT|PRAGMA|WITH)/i.test(query);
          if (!isQuery) {
            stmt.run(...norm);
            return { raw: () => [][Symbol.iterator](), toArray: () => [], columnNames: [] };
          }
          const objs = stmt.all(...norm);
          const cols = objs.length > 0 ? Object.keys(objs[0]) : [];
          const rawRows = objs.map((o) => Object.values(o));
          return {
            raw: () => rawRows[Symbol.iterator](),
            toArray: () => objs,
            columnNames: cols,
            [Symbol.iterator]: () => objs[Symbol.iterator](),
          };
        },
      },
      transactionSync(fn) {
        if (txDepth++ > 0) return fn();
        db.exec("BEGIN");
        try {
          const res = fn();
          db.exec("COMMIT");
          return res;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        } finally {
          txDepth = 0;
        }
      },
      async getAlarm() { return alarmTime; },
      async setAlarm(t) { alarmTime = t; },
      async deleteAlarm() { alarmTime = null; },
    },
  };
}

export function createLocalServer(opts = {}) {
  const { mainMod, resumeMod, mainBytes, resumeBytes, mainGzip, resumeGzip } = loadWasm();
  const doInstances = new Map();
  const states = new Map();

  const publicDir = fileURLToPath(new URL("./public/", import.meta.url));
  const mimeTypes = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".json": "application/json",
  };
  const env = {
    NANOCODE_RUNTIME: "node-24-local",
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        const rel = u.pathname === "/" ? "index.html" : u.pathname.replace(/^\/+/, "");
        if (rel.includes("..")) return new Response("forbidden", { status: 403 });
        const full = publicDir + rel;
        if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
          return new Response("not found", { status: 404 });
        }
        const ext = rel.slice(rel.lastIndexOf("."));
        return new Response(fs.readFileSync(full), {
          status: 200,
          headers: { "content-type": mimeTypes[ext] || "application/octet-stream" },
        });
      },
    },
    WASM_MODULE: mainMod,
    RESUME_WASM_MODULE: resumeMod,
    WASM_BYTES: mainBytes.byteLength,
    WASM_GZIP_BYTES: mainGzip,
    RESUME_WASM_BYTES: resumeBytes.byteLength,
    RESUME_WASM_GZIP_BYTES: resumeGzip,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    NANOCODE_DO: {
      idFromName(name) { return name; },
      get(id) {
        const key = String(id);
        let inst = doInstances.get(key);
        if (!inst) {
          if (!states.has(key)) states.set(key, createNodeDoState(key));
          inst = new NanocodeAgentDO(states.get(key), env);
          doInstances.set(key, inst);
        }
        return inst;
      },
    },
  };

  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const url = "http://" + (req.headers.host || "127.0.0.1") + (req.url || "/");
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      const method = req.method || "GET";
      const webReq = new Request(url, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : bodyBuf,
      });
      const webResp = await worker.fetch(webReq, env);
      const respHeaders = {};
      webResp.headers.forEach((v, k) => { respHeaders[k] = v; });
      res.writeHead(webResp.status, respHeaders);
      if (webResp.body) {
        const reader = webResp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      }
      res.end();
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  });

  return { server, env, states, evict: () => doInstances.clear() };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "127.0.0.1";
  const { server } = createLocalServer();
  server.listen(port, host, () => {
    console.log("Nanocode Blood Edge Playground listening at http://" + host + ":" + port);
  });
}
