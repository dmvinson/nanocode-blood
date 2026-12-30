// Cloudflare env.LOADER Dynamic Worker Code Mode runner + WorkspaceFs/CAS cell bridge.
// Exposes Code Mode globals: tools, bash (WorkspaceFs + CAS), copy, fetch, image,
// load/store, notify, text, yield_control.
// Zero cloudflare:workers imports; erasable TS syntax (Node 24 native compatible).

import type {
  BlobStore,
  HostTool,
  HostToolContext,
  HostToolResult,
  SqlHost,
  VfsCommand,
  VfsEntry,
  VfsReply,
} from "../ts/Contracts.ts";
import { memoryCas, sha256Hex } from "./Cas.ts";
import { queryRaw, readBlobWithSpill, runInTransactionSync, VFS_STATE_SLOT, writeBlobWithSpill } from "./Sql.ts";
import type { NanocodeWasm } from "../ts/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface DynamicWorkerCode {
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, string | Uint8Array>;
  env?: Record<string, unknown>;
  globalOutbound?: null | {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

export interface DynamicWorkerHandle {
  getEntrypoint(name?: string): { fetch(request: Request): Promise<Response> };
}

export interface WorkerLoaderLike {
  get(
    id: string,
    cb: () => DynamicWorkerCode | Promise<DynamicWorkerCode>,
  ): DynamicWorkerHandle;
}

export interface WorkspaceFsLike {
  read(path: string): Promise<{
    ok: boolean;
    content?: string;
    bytes?: Uint8Array;
    digest?: string;
    error?: string;
  }>;
  write(
    path: string,
    content: string | Uint8Array,
  ): Promise<{ ok: boolean; digest?: string; size?: number; error?: string }>;
  delete(path: string): Promise<{ ok: boolean; error?: string }>;
  stat(path: string): Promise<{
    ok: boolean;
    exists?: boolean;
    kind?: "file" | "dir";
    size?: number;
    digest?: string;
    error?: string;
  }>;
  list(path?: string): Promise<{ ok: boolean; entries?: VfsEntry[]; error?: string }>;
  mkdir?(path: string): Promise<{ ok: boolean; error?: string }>;
  command?(cmd: VfsCommand): Promise<VfsReply>;
}

function normalizePath(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return "/" + stack.join("/");
}

/**
 * In-memory WorkspaceFs backed by an optional CAS BlobStore.
 * Used when no WASM VFS state is attached or in local Node 24 tests.
 */
export function createMemoryWorkspaceFs(cas: BlobStore = memoryCas()): WorkspaceFsLike {
  const files = new Map<string, { bytes: Uint8Array; digest: string; mtimeMs: number }>();
  const dirs = new Set<string>(["/"]);

  function ensureParents(fullPath: string): void {
    const parts = fullPath.split("/").filter(Boolean);
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur += "/" + parts[i]!;
      dirs.add(cur);
    }
  }

  return {
    async read(rawPath: string) {
      const p = normalizePath(rawPath);
      const entry = files.get(p);
      if (!entry) return { ok: false, error: `ENOENT: ${p}` };
      return {
        ok: true,
        bytes: entry.bytes.slice(),
        content: dec.decode(entry.bytes),
        digest: entry.digest,
      };
    },

    async write(rawPath: string, content: string | Uint8Array) {
      const p = normalizePath(rawPath);
      ensureParents(p);
      const bytes = typeof content === "string" ? enc.encode(content) : content.slice();
      const putRes = await cas.put(bytes);
      files.set(p, { bytes, digest: putRes.digest, mtimeMs: Date.now() });
      return { ok: true, digest: putRes.digest, size: bytes.byteLength };
    },

    async delete(rawPath: string) {
      const p = normalizePath(rawPath);
      if (files.delete(p)) return { ok: true };
      if (dirs.has(p) && p !== "/") {
        dirs.delete(p);
        for (const k of Array.from(files.keys())) {
          if (k.startsWith(p + "/")) files.delete(k);
        }
        return { ok: true };
      }
      return { ok: false, error: `ENOENT: ${p}` };
    },

    async stat(rawPath: string) {
      const p = normalizePath(rawPath);
      const f = files.get(p);
      if (f) {
        return { ok: true, exists: true, kind: "file", size: f.bytes.byteLength, digest: f.digest };
      }
      if (dirs.has(p)) {
        return { ok: true, exists: true, kind: "dir", size: 0 };
      }
      return { ok: true, exists: false };
    },

    async list(rawPath = "/") {
      const base = normalizePath(rawPath);
      const prefix = base === "/" ? "/" : base + "/";
      const seen = new Map<string, VfsEntry>();
      for (const [k, v] of files.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rel = k.slice(prefix.length);
        const slash = rel.indexOf("/");
        if (slash === -1) {
          seen.set(k, { path: k, kind: "file", size: v.bytes.byteLength, digest: v.digest, mtime_ms: v.mtimeMs });
        } else {
          const dirPath = prefix + rel.slice(0, slash);
          if (!seen.has(dirPath)) {
            seen.set(dirPath, { path: dirPath, kind: "dir", size: 0 });
          }
        }
      }
      for (const d of dirs) {
        if (d === base || !d.startsWith(prefix)) continue;
        const rel = d.slice(prefix.length);
        if (!rel.includes("/") && !seen.has(d)) {
          seen.set(d, { path: d, kind: "dir", size: 0 });
        }
      }
      const entries = Array.from(seen.values()).sort((a, b) => a.path.localeCompare(b.path));
      return { ok: true, entries };
    },

    async mkdir(rawPath: string) {
      const p = normalizePath(rawPath);
      ensureParents(p);
      dirs.add(p);
      return { ok: true };
    },
  };
}

// Blood names files by BLAKE3, independently of the SHA-256 Code Mode store.
// Reserve spill slots below -100 for immutable file bodies in this object's DB.
export function createSqlWorkspaceFs(wasm: NanocodeWasm, sql: SqlHost) {
  sql.exec("CREATE TABLE IF NOT EXISTS vfs_blob (id INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL)");
  const slot = (digest: string) => {
    const row = queryRaw(sql, "SELECT id FROM vfs_blob WHERE digest = ?", digest)[0];
    return row && -100 - Number(row[0]);
  };
  return workspaceFromCommand(cmd => runInTransactionSync(sql, () => {
      const state = readBlobWithSpill(sql, VFS_STATE_SLOT);
      const { state: next, reply } = wasm.vfs(state, cmd);
      if (!reply.ok) return reply;
      const digest = String(reply.digest_hex);
      if (reply.need_cas_get && cmd.kind === "read") {
        const id = slot(digest);
        const bytes = id && readBlobWithSpill(sql, id);
        if (!bytes || bytes.length !== reply.size_bytes) return { ok: false, error: "Missing VFS blob: " + digest };
        reply.content = dec.decode(bytes);
        reply.need_cas_get = false;
      }
      if (reply.need_cas_put) {
        const content = cmd.kind === "write" ? cmd.content : reply.content;
        if (typeof content !== "string" || !content) return { ok: false, error: "Missing VFS write content" };
        if (!slot(digest)) {
          sql.exec("INSERT INTO vfs_blob (digest) VALUES (?)", digest);
          writeBlobWithSpill(sql, slot(digest)!, enc.encode(content));
        }
        reply.need_cas_put = false;
        reply.content = "";
      }
      if (["write", "edit", "remove"].includes(cmd.kind)) {
        writeBlobWithSpill(sql, VFS_STATE_SLOT, next);
        // Overwrite/remove may drop the last reference to an offloaded file.
        const old = wasm.vfs(state, { kind: "stat", path: reply.path! }).reply;
        if (old.need_cas_get) {
          const files = wasm.vfs(next, { kind: "manifest" }).reply.files as { digest_hex: string }[];
          const previous = String(old.digest_hex);
          const id = slot(previous);
          if (id && !files.some(file => file.digest_hex === previous)) {
            sql.exec("DELETE FROM mws_spill WHERE gate_seq = ?", id);
            sql.exec("DELETE FROM vfs_blob WHERE digest = ?", previous);
          }
        }
      }
      return reply;
  }));
}

export function createWasmWorkspaceFs(opts: {
  vfs: (state: Uint8Array, cmd: VfsCommand) => { state: Uint8Array; reply: VfsReply };
  getState: () => Uint8Array;
  setState: (state: Uint8Array) => void;
  cas?: BlobStore;
}): WorkspaceFsLike {
  return workspaceFromCommand(cmd => {
    const { state, reply } = opts.vfs(opts.getState(), cmd);
    opts.setState(state);
    return reply;
  }, opts.cas);
}

function workspaceFromCommand(exec: (cmd: VfsCommand) => VfsReply, cas?: BlobStore): WorkspaceFsLike {
  return {
    async command(cmd: VfsCommand) {
      return exec(cmd);
    },
    async read(path: string) {
      const r = exec({ kind: "read", path: normalizePath(path) }) as unknown as Record<string, unknown>;
      if (!r.ok) return { ok: false, error: String(r.error || "read failed") };
      const digest = String(r.digest_hex ?? r.digest ?? "");
      if (r.need_cas_get) {
        const bytes = await cas?.get(digest);
        if (bytes) return { ok: true, bytes, content: dec.decode(bytes), digest };
        return { ok: false, error: "Missing VFS blob: " + digest };
      }
      const content = typeof r.content === "string" ? r.content : "";
      return { ok: true, content, bytes: enc.encode(content), digest };
    },
    async write(path: string, content: string | Uint8Array) {
      const bytes = typeof content === "string" ? enc.encode(content) : content;
      const text = typeof content === "string" ? content : dec.decode(bytes);
      const r = exec({
        kind: "write",
        path: normalizePath(path),
        content: text,
      }) as unknown as Record<string, unknown>;
      const digest = String(r.digest_hex ?? r.digest ?? "");
      if (r.need_cas_put && cas) {
        await cas.put(bytes);
      }
      return { ok: Boolean(r.ok), digest, size: bytes.byteLength, error: r.error ? String(r.error) : undefined };
    },
    async delete(path: string) {
      const r = exec({ kind: "remove", path: normalizePath(path) });
      return { ok: r.ok, error: r.error };
    },
    async stat(path: string) {
      const r = exec({ kind: "stat", path: normalizePath(path) }) as unknown as Record<string, unknown>;
      return {
        ok: Boolean(r.ok),
        exists: Boolean(r.ok),
        kind: "file" as const,
        size: Number(r.size_bytes ?? r.size ?? 0),
        digest: String(r.digest_hex ?? r.digest ?? ""),
        error: r.error ? String(r.error) : undefined,
      };
    },
    async list(path = "/") {
      const dir = normalizePath(path).slice(1);
      const r = exec({ kind: "list", prefix: dir ? dir + "/" : "" });
      const rawPaths = Array.isArray(r.paths) ? (r.paths as string[]) : [];
      const entries = rawPaths.map((p) => ({ path: p, kind: "file" as const, size: 0, updated_ms: 0 }));
      return { ok: Boolean(r.ok), entries, error: r.error ? String(r.error) : undefined };
    },
    async mkdir(path: string) {
      const r = exec({ kind: "mkdir", path: normalizePath(path), now_ms: Date.now() });
      return { ok: r.ok, error: r.error };
    },
  };
}

export interface BashResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  cas_digest?: string;
}

function tokenizeShell(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < line.length) {
        cur += line[++i]!;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/**
 * Pure virtual workspace bash runner backed by WorkspaceFs + CAS.
 * Runs cleanly inside Cloudflare Workers and Node without OS processes.
 */
export async function runWorkspaceBash(
  command: string,
  fs: WorkspaceFsLike,
  cas: BlobStore,
  cwd = "/",
): Promise<BashResult> {
  const segments = command
    .split(/\s*(?:&&|;)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  let curDir = normalizePath(cwd);

  const resolveRel = (p: string): string =>
    p.startsWith("/") ? normalizePath(p) : normalizePath(curDir + "/" + p);

  for (const seg of segments) {
    // Handle simple output redirection (>, >>).
    let redirectPath: string | null = null;
    let appendMode = false;
    let cmdPart = seg;
    const redirMatch = seg.match(/^(.*?)(>>|>)\s*([^\s]+)\s*$/);
    if (redirMatch) {
      cmdPart = redirMatch[1]!.trim();
      appendMode = redirMatch[2] === ">>";
      redirectPath = resolveRel(redirMatch[3]!);
    }

    const args = tokenizeShell(cmdPart);
    if (args.length === 0) continue;
    const cmd = args[0]!;
    const rest = args.slice(1);
    let segOut = "";

    if (cmd === "pwd") {
      segOut = curDir + "\n";
    } else if (cmd === "cd") {
      curDir = resolveRel(rest[0] ?? "/");
    } else if (cmd === "echo") {
      segOut = rest.join(" ") + "\n";
    } else if (cmd === "true") {
      exitCode = 0;
    } else if (cmd === "false") {
      exitCode = 1;
    } else if (cmd === "ls") {
      const target = resolveRel(rest.find((a) => !a.startsWith("-")) ?? curDir);
      const res = await fs.list(target);
      if (!res.ok) {
        stderr += (res.error ?? "ls failed") + "\n";
        exitCode = 1;
      } else {
        segOut =
          (res.entries ?? [])
            .map((e) => (e.kind === "dir" ? e.path + "/" : e.path))
            .join("\n") + ((res.entries?.length ?? 0) > 0 ? "\n" : "");
      }
    } else if (cmd === "cat") {
      for (const f of rest) {
        const res = await fs.read(resolveRel(f));
        if (!res.ok) {
          stderr += (res.error ?? `cat: ${f}: not found`) + "\n";
          exitCode = 1;
        } else {
          segOut += res.content ?? "";
        }
      }
    } else if (cmd === "head" || cmd === "tail") {
      let n = 10;
      const filesArg: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "-n" && rest[i + 1]) {
          n = Math.max(0, Number(rest[++i]) || 10);
        } else if (!rest[i]!.startsWith("-")) {
          filesArg.push(rest[i]!);
        }
      }
      for (const f of filesArg) {
        const res = await fs.read(resolveRel(f));
        if (!res.ok) {
          stderr += (res.error ?? `${cmd}: ${f}: not found`) + "\n";
          exitCode = 1;
        } else {
          const lines = (res.content ?? "").split("\n");
          const sliced = cmd === "head" ? lines.slice(0, n) : lines.slice(-n);
          segOut += sliced.join("\n") + "\n";
        }
      }
    } else if (cmd === "wc") {
      const filesArg = rest.filter((a) => !a.startsWith("-"));
      for (const f of filesArg) {
        const res = await fs.read(resolveRel(f));
        if (!res.ok) {
          stderr += (res.error ?? `wc: ${f}: not found`) + "\n";
          exitCode = 1;
        } else {
          const txt = res.content ?? "";
          const lines = txt ? txt.split("\n").length : 0;
          const words = txt.trim() ? txt.trim().split(/\s+/).length : 0;
          const bytes = enc.encode(txt).byteLength;
          segOut += `${lines} ${words} ${bytes} ${f}\n`;
        }
      }
    } else if (cmd === "mkdir") {
      for (const d of rest.filter((a) => !a.startsWith("-"))) {
        if (fs.mkdir) await fs.mkdir(resolveRel(d));
      }
    } else if (cmd === "touch") {
      for (const f of rest) {
        const p = resolveRel(f);
        const st = await fs.stat(p);
        if (!st.exists) await fs.write(p, "");
      }
    } else if (cmd === "rm") {
      for (const f of rest.filter((a) => !a.startsWith("-"))) {
        const res = await fs.delete(resolveRel(f));
        if (!res.ok && !rest.includes("-f") && !rest.includes("-rf")) {
          stderr += (res.error ?? `rm: ${f}: not found`) + "\n";
          exitCode = 1;
        }
      }
    } else if (cmd === "cp" || cmd === "mv") {
      const paths = rest.filter((a) => !a.startsWith("-"));
      if (paths.length < 2) {
        stderr += `${cmd}: missing operand\n`;
        exitCode = 1;
      } else {
        const src = resolveRel(paths[0]!);
        const dst = resolveRel(paths[1]!);
        const r = await fs.read(src);
        if (!r.ok) {
          stderr += (r.error ?? `${cmd}: ${src}: not found`) + "\n";
          exitCode = 1;
        } else {
          await fs.write(dst, r.bytes ?? r.content ?? "");
          if (cmd === "mv") await fs.delete(src);
        }
      }
    } else if (cmd === "grep" || cmd === "rg") {
      const positional = rest.filter((a) => !a.startsWith("-"));
      const pattern = positional[0] ?? "";
      const target = resolveRel(positional[1] ?? curDir);
      const st = await fs.stat(target);
      const targets: string[] = [];
      if (st.exists && st.kind === "file") {
        targets.push(target);
      } else {
        const listed = await fs.list(target);
        for (const e of listed.entries ?? []) {
          if (e.kind === "file") targets.push(e.path);
        }
      }
      const re = new RegExp(pattern);
      for (const f of targets) {
        const r = await fs.read(f);
        if (!r.ok || r.content === undefined) continue;
        const lines = r.content.split("\n");
        for (let idx = 0; idx < lines.length; idx++) {
          if (re.test(lines[idx]!)) {
            segOut += `${f}:${idx + 1}:${lines[idx]}\n`;
          }
        }
      }
    } else if (cmd === "stat") {
      for (const f of rest) {
        const r = await fs.stat(resolveRel(f));
        segOut += JSON.stringify({ path: resolveRel(f), ...r }) + "\n";
      }
    } else {
      stderr += `bash: unsupported workspace command "${cmd}"\n`;
      exitCode = 127;
    }

    if (redirectPath) {
      let body = segOut;
      if (appendMode) {
        const prev = await fs.read(redirectPath);
        if (prev.ok && prev.content) body = prev.content + body;
      }
      await fs.write(redirectPath, body);
    } else {
      stdout += segOut;
    }

    if (exitCode !== 0 && command.includes("&&")) break;
  }

  let casDigest: string | undefined;
  if (stdout.length > 65_536) {
    const put = await cas.put(stdout, "text/plain");
    casDigest = put.digest;
  }
  return { exit_code: exitCode, stdout, stderr, cas_digest: casDigest };
}

export interface CellImageItem {
  source: string;
  detail?: "auto" | "low" | "high" | "original" | null;
  digest?: string;
  size?: number;
}

export interface CellYieldItem {
  at_ms: number;
  text: string;
  payload?: unknown;
}

export interface CellExecutionOutput {
  text: string;
  images: CellImageItem[];
  notifications: string[];
  yields: CellYieldItem[];
  toolCalls: Array<{ name: string; ok: boolean }>;
  storeSnapshot: Record<string, unknown>;
}

export interface CellBridgeOptions {
  tools?: HostTool[];
  onToolCall?: (name: string, args: unknown, ctx: HostToolContext) => Promise<HostToolResult>;
  fs?: WorkspaceFsLike;
  cas?: BlobStore;
  onBash?: (command: string, opts?: { cwd?: string; timeoutMs?: number }) => Promise<BashResult>;
  fetchImpl?: typeof fetch;
  allowFetch?: (url: string, init?: RequestInit) => boolean;
  kv?: Map<string, unknown>;
  turnId?: string;
  epoch?: number;
  onNotify?: (message: string) => void | Promise<void>;
  onYield?: (item: CellYieldItem) => void | Promise<void>;
  checkFence?: () => void;
}

export interface CellBridge {
  dispatch(method: string, args: unknown[]): Promise<unknown>;
  handleRequest(request: Request): Promise<Response>;
  getResult(): CellExecutionOutput;
  toolDefinitions(): Array<{ name: string; description: string }>;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Creates the host-side Code Mode cell RPC bridge exposing:
 * tools, bash (WorkspaceFs + CAS), copy, fetch, image, load/store, notify, text, yield_control.
 */
export function createCellBridge(options: CellBridgeOptions = {}): CellBridge {
  const cas = options.cas ?? memoryCas();
  const fs = options.fs ?? createMemoryWorkspaceFs(cas);
  const kv = options.kv ?? new Map<string, unknown>();
  const toolMap = new Map<string, HostTool>();
  for (const t of options.tools ?? []) {
    toolMap.set(t.name, t);
  }

  const textParts: string[] = [];
  const images: CellImageItem[] = [];
  const notifications: string[] = [];
  const yields: CellYieldItem[] = [];
  const toolCalls: Array<{ name: string; ok: boolean }> = [];

  async function callTool(name: string, rawArgs: unknown): Promise<unknown> {
    if (options.checkFence) options.checkFence();
    const ctx: HostToolContext = {
      callId: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `cell-tool-${Date.now()}`,
      turnId: options.turnId,
      epoch: options.epoch,
    };

    if (options.onToolCall) {
      const res = await options.onToolCall(name, rawArgs, ctx);
      toolCalls.push({ name, ok: !res.isError });
      if (res.isError) throw new Error(res.body);
      try {
        return JSON.parse(res.body);
      } catch {
        return res.body;
      }
    }

    const tool = toolMap.get(name);
    if (!tool || typeof tool.execute !== "function") {
      toolCalls.push({ name, ok: false });
      throw new Error(`TOOL_NOT_AVAILABLE: ${name}`);
    }
    const res = await tool.execute(rawArgs, ctx);
    toolCalls.push({ name, ok: !res.isError });
    if (res.isError) throw new Error(res.body);
    try {
      return JSON.parse(res.body);
    } catch {
      return res.body;
    }
  }

  async function runCopy(
    from: string | { path: string },
    to: string | { path: string },
  ): Promise<{ ok: boolean; from: string; to: string; digest: string; size: number }> {
    if (options.checkFence) options.checkFence();
    const srcSpec = typeof from === "string" ? from : from.path;
    const dstSpec = typeof to === "string" ? to : to.path;

    let bytes: Uint8Array;
    if (srcSpec.startsWith("cas:")) {
      const dig = srcSpec.slice(4);
      const got = await cas.get(dig);
      if (!got) throw new Error(`copy: CAS object not found: ${dig}`);
      bytes = got;
    } else {
      const r = await fs.read(srcSpec);
      if (!r.ok) throw new Error(r.error ?? `copy: failed to read ${srcSpec}`);
      bytes = r.bytes ?? enc.encode(r.content ?? "");
    }

    const digest = await sha256Hex(bytes);
    if (dstSpec.startsWith("cas:")) {
      const put = await cas.put(bytes);
      return { ok: true, from: srcSpec, to: `cas:${put.digest}`, digest: put.digest, size: bytes.byteLength };
    }
    const w = await fs.write(dstSpec, bytes);
    if (!w.ok) throw new Error(w.error ?? `copy: failed to write ${dstSpec}`);
    return { ok: true, from: srcSpec, to: dstSpec, digest: w.digest ?? digest, size: bytes.byteLength };
  }

  async function runFetch(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; statusText: string; headers: Record<string, string>; body: string }> {
    if (options.checkFence) options.checkFence();
    if (options.allowFetch && !options.allowFetch(url, init)) {
      throw new Error(`fetch blocked by host policy: ${url}`);
    }
    const f = options.fetchImpl ?? fetch;
    const resp = await f(url, init);
    const body = await resp.text();
    const hdrs: Record<string, string> = {};
    resp.headers.forEach((v, k) => {
      hdrs[k] = v;
    });
    return { status: resp.status, statusText: resp.statusText, headers: hdrs, body };
  }

  async function attachImage(
    source: string | { image_url?: string; file_id?: string },
    detail?: "auto" | "low" | "high" | "original" | null,
  ): Promise<CellImageItem> {
    const srcStr =
      typeof source === "string"
        ? source
        : source.image_url ?? source.file_id ?? "";
    let digest: string | undefined;
    let size: number | undefined;

    if (srcStr.startsWith("cas:")) {
      const d = srcStr.slice(4);
      const h = await cas.head(d);
      if (!h) throw new Error(`image: CAS digest not found: ${d}`);
      digest = d;
      size = h.size;
    } else if (srcStr && !srcStr.startsWith("data:") && !srcStr.startsWith("http://") && !srcStr.startsWith("https://")) {
      const r = await fs.read(srcStr);
      if (r.ok && r.bytes) {
        const put = await cas.put(r.bytes);
        digest = put.digest;
        size = put.size;
      }
    }

    const item: CellImageItem = { source: srcStr, detail: detail ?? "auto", digest, size };
    images.push(item);
    return item;
  }

  async function dispatch(method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "tool":
        return callTool(String(args[0] ?? ""), args[1]);
      case "list_tools":
        return Array.from(toolMap.values()).map((t) => ({ name: t.name, description: t.description }));
      case "bash": {
        if (options.checkFence) options.checkFence();
        const cmd = String(args[0] ?? "");
        const bashOpts = (args[1] as { cwd?: string; timeoutMs?: number } | undefined) ?? undefined;
        if (options.onBash) return options.onBash(cmd, bashOpts);
        return runWorkspaceBash(cmd, fs, cas, bashOpts?.cwd ?? "/");
      }
      case "copy":
        return runCopy(args[0] as string | { path: string }, args[1] as string | { path: string });
      case "fetch":
        return runFetch(
          String(args[0] ?? ""),
          args[1] as { method?: string; headers?: Record<string, string>; body?: string } | undefined,
        );
      case "image":
        return attachImage(
          args[0] as string | { image_url?: string; file_id?: string },
          args[1] as "auto" | "low" | "high" | "original" | null | undefined,
        );
      case "load": {
        const key = String(args[0] ?? "");
        return kv.has(key) ? kv.get(key) : null;
      }
      case "store": {
        const key = String(args[0] ?? "");
        kv.set(key, args[1]);
        return { ok: true, key };
      }
      case "notify": {
        const msg = formatValue(args[0]);
        notifications.push(msg);
        if (options.onNotify) await options.onNotify(msg);
        return { ok: true };
      }
      case "text": {
        const chunk = formatValue(args[0]);
        textParts.push(chunk);
        return { ok: true };
      }
      case "yield_control": {
        const item: CellYieldItem = {
          at_ms: Date.now(),
          text: textParts.join("\n"),
          payload: args[0],
        };
        yields.push(item);
        if (options.onYield) await options.onYield(item);
        return item;
      }
      default:
        throw new Error(`unknown cell bridge method: "${method}"`);
    }
  }

  async function handleRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json({ ok: false, error: "method not allowed" }, { status: 405 });
    }
    try {
      const body = (await request.json()) as { method?: string; args?: unknown[] };
      const value = await dispatch(body.method ?? "", Array.isArray(body.args) ? body.args : []);
      return Response.json({ ok: true, value });
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status: 500 },
      );
    }
  }

  return {
    dispatch,
    handleRequest,
    toolDefinitions: () =>
      Array.from(toolMap.values()).map((t) => ({ name: t.name, description: t.description })),
    getResult(): CellExecutionOutput {
      const storeSnapshot: Record<string, unknown> = {};
      for (const [k, v] of kv.entries()) storeSnapshot[k] = v;
      return {
        text: textParts.join("\n"),
        images: [...images],
        notifications: [...notifications],
        yields: [...yields],
        toolCalls: [...toolCalls],
        storeSnapshot,
      };
    },
  };
}

/**
 * Generates an isolated ES module for Cloudflare's Dynamic Worker Loader (env.LOADER).
 * All host capabilities (tools, bash, copy, fetch, image, load/store, notify, text, yield_control)
 * route exclusively through the bound env.BRIDGE service binding.
 */
export function buildCellWorkerSource(
  code: string,
  toolMeta: Array<{ name: string; description: string }>,
): string {
  const toolsJson = JSON.stringify(toolMeta);
  const codeLiteral = JSON.stringify(code);

  return `
const ALL_TOOLS = ${toolsJson};
const CELL_CODE = ${codeLiteral};

class ExitSentinel extends Error {
  constructor() { super("CELL_EXIT"); }
}

export default {
  async fetch(request, env) {
    const rpc = async (method, ...args) => {
      const resp = await env.BRIDGE.fetch(new Request("https://bridge.internal/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method, args }),
      }));
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || "bridge rpc failed");
      return data.value;
    };

    const tools = new Proxy({}, {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return (arg) => rpc("tool", prop, arg);
      },
    });
    const bash = (cmd, opts) => rpc("bash", cmd, opts);
    const copy = (from, to) => rpc("copy", from, to);
    const bridgeFetch = (url, init) => rpc("fetch", String(url), init);
    const image = (src, detail) => rpc("image", src, detail);
    const load = (key) => rpc("load", key);
    const store = (key, value) => rpc("store", key, value);
    const notify = (value) => rpc("notify", value);
    const text = (value) => rpc("text", value);
    const yield_control = (payload) => rpc("yield_control", payload);
    const exit = () => { throw new ExitSentinel(); };

    try {
      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFn(
        "tools",
        "ALL_TOOLS",
        "bash",
        "copy",
        "fetch",
        "image",
        "load",
        "store",
        "notify",
        "text",
        "yield_control",
        "exit",
        CELL_CODE,
      );
      const returnValue = await fn(
        tools,
        ALL_TOOLS,
        bash,
        copy,
        bridgeFetch,
        image,
        load,
        store,
        notify,
        text,
        yield_control,
        exit,
      );
      return Response.json({ ok: true, returnValue: returnValue === undefined ? null : returnValue });
    } catch (err) {
      if (err instanceof ExitSentinel) {
        return Response.json({ ok: true, exited: true });
      }
      return Response.json(
        { ok: false, error: err && err.message ? err.message : String(err) },
        { status: 500 },
      );
    }
  },
};
`;
}

export interface RunCodeModeCellOptions extends CellBridgeOptions {
  code: string;
  loader?: WorkerLoaderLike;
  cellId?: string;
  compatibilityDate?: string;
  timeoutMs?: number;
  bridge?: CellBridge;
  /** Allow in-process AsyncFunction execution when env.LOADER is absent (for local dev/tests). */
  allowInProcessFallback?: boolean;
}

export interface CellRunResult {
  ok: boolean;
  cellId: string;
  mode: "loader" | "in_process" | "unavailable";
  output: CellExecutionOutput;
  returnValue?: unknown;
  error?: string;
  durationMs: number;
}

class LocalExitSentinel extends Error {
  constructor() {
    super("CELL_EXIT");
  }
}

/**
 * Executes a Code Mode JavaScript cell inside an isolated Cloudflare Dynamic Worker
 * via env.LOADER (globalOutbound: null, RPC exclusively through CellBridge), or
 * via an optional in-process fallback for Node 24 testing.
 */
export async function runCodeModeCell(options: RunCodeModeCellOptions): Promise<CellRunResult> {
  const started = Date.now();
  const cellId =
    options.cellId ??
    (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `cell-${crypto.randomUUID()}`
      : `cell-${started}`);
  const bridge = options.bridge ?? createCellBridge(options);

  if (options.loader) {
    const toolDefsJson = JSON.stringify(bridge.toolDefinitions());
    const cellModule =
      "export default async function(tools, ALL_TOOLS, bash, copy, fetch, image, load, store, notify, text, yield_control, exit, console) {\n" +
      options.code +
      "\n}\n";
    const entryModule = [
      'import { WorkerEntrypoint } from "cloudflare:workers";',
      'import cell from "./cell.js";',
      'const EXIT = Symbol("exit");',
      'export default class CellWorker extends WorkerEntrypoint {',
      '  async run(rpc, defsJson) {',
      '    const ALL_TOOLS = JSON.parse(defsJson);',
      '    const call = async (method, args) => {',
      '      const raw = await rpc.call(method, JSON.stringify(args));',
      '      const res = JSON.parse(raw);',
      '      if (!res.ok) throw new Error(res.error || ("bridge call failed: " + method));',
      '      return res.value;',
      '    };',
      '    const tools = new Proxy({}, {',
      '      get(_t, prop) {',
      '        if (typeof prop !== "string") return undefined;',
      '        return (arg) => call("tool", [prop, arg]);',
      '      },',
      '    });',
      '    const bash = (cmd, opts) => call("bash", [cmd, opts]);',
      '    const copy = (from, to) => call("copy", [from, to]);',
      '    const bridgeFetch = (url, init) => call("fetch", [url, init]);',
      '    const image = (src, detail) => call("image", [src, detail]);',
      '    const load = (key) => call("load", [key]);',
      '    const store = (key, val) => call("store", [key, val]);',
      '    const notify = (val) => call("notify", [val]);',
      '    const text = (val) => call("text", [val]);',
      '    const yield_control = (val) => call("yield_control", [val]);',
      '    const exit = () => { throw EXIT; };',
      '    const cellConsole = {',
      '      log: (...a) => text(a.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")),',
      '      error: (...a) => text("ERR: " + a.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")),',
      '    };',
      '    try {',
      '      const returnValue = await cell(tools, ALL_TOOLS, bash, copy, bridgeFetch, image, load, store, notify, text, yield_control, exit, cellConsole);',
      '      return JSON.stringify({ ok: true, returnValue });',
      '    } catch (err) {',
      '      if (err === EXIT) return JSON.stringify({ ok: true });',
      '      return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });',
      '    }',
      '  }',
      '}',
    ].join("\n");

    try {
      const cfModName = "cloudflare:workers";
      const cfWorkers = (await import(/* @vite-ignore */ cfModName)) as {
        RpcTarget: new () => object;
      };
      class RpcCellBridge extends cfWorkers.RpcTarget {
        async call(method: string, argsJson: string): Promise<string> {
          try {
            const args = JSON.parse(argsJson) as unknown[];
            const value = await bridge.dispatch(method, args);
            return JSON.stringify({ ok: true, value });
          } catch (err) {
            return JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      const handle = options.loader.get(cellId, () => ({
        compatibilityDate: options.compatibilityDate ?? "2026-10-16",
        mainModule: "entry.js",
        modules: {
          "entry.js": entryModule,
          "cell.js": cellModule,
        },
        globalOutbound: null,
      }));
      const ep = handle.getEntrypoint() as unknown as {
        run(rpc: object, defsJson: string): Promise<string>;
      };
      const raw = await ep.run(new RpcCellBridge(), toolDefsJson);
      const payload = JSON.parse(raw) as { ok?: boolean; returnValue?: unknown; error?: string };
      return {
        ok: !!payload.ok,
        cellId,
        mode: "loader",
        output: bridge.getResult(),
        returnValue: payload.returnValue,
        error: payload.error,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        cellId,
        mode: "loader",
        output: bridge.getResult(),
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started,
      };
    }
  }

  if (!options.allowInProcessFallback) {
    return {
      ok: false,
      cellId,
      mode: "unavailable",
      output: bridge.getResult(),
      error: "env.LOADER binding is not configured for Code Mode execution",
      durationMs: Date.now() - started,
    };
  }

  // In-process fallback wired to the exact same CellBridge globals.
  const toolsProxy = new Proxy<Record<string, (arg?: unknown) => Promise<unknown>>>(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return (arg?: unknown) => bridge.dispatch("tool", [prop, arg]);
      },
    },
  );
  const ALL_TOOLS = bridge.toolDefinitions();
  const bash = (cmd: string, opts?: { cwd?: string; timeoutMs?: number }) =>
    bridge.dispatch("bash", [cmd, opts]);
  const copy = (from: string | { path: string }, to: string | { path: string }) =>
    bridge.dispatch("copy", [from, to]);
  const bridgeFetch = (url: string, init?: RequestInit) =>
    bridge.dispatch("fetch", [url, init]);
  const image = (src: string | { image_url?: string; file_id?: string }, detail?: string | null) =>
    bridge.dispatch("image", [src, detail]);
  const load = (key: string) => bridge.dispatch("load", [key]);
  const store = (key: string, value: unknown) => bridge.dispatch("store", [key, value]);
  const notify = (value: unknown) => bridge.dispatch("notify", [value]);
  const text = (value: unknown) => bridge.dispatch("text", [value]);
  const yield_control = (payload?: unknown) => bridge.dispatch("yield_control", [payload]);
  const exit = () => {
    throw new LocalExitSentinel();
  };

  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...fnArgs: unknown[]) => Promise<unknown>;
    const fn = new AsyncFunction(
      "tools",
      "ALL_TOOLS",
      "bash",
      "copy",
      "fetch",
      "image",
      "load",
      "store",
      "notify",
      "text",
      "yield_control",
      "exit",
      options.code,
    );
    const returnValue = await fn(
      toolsProxy,
      ALL_TOOLS,
      bash,
      copy,
      bridgeFetch,
      image,
      load,
      store,
      notify,
      text,
      yield_control,
      exit,
    );
    return {
      ok: true,
      cellId,
      mode: "in_process",
      output: bridge.getResult(),
      returnValue,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof LocalExitSentinel) {
      return {
        ok: true,
        cellId,
        mode: "in_process",
        output: bridge.getResult(),
        durationMs: Date.now() - started,
      };
    }
    return {
      ok: false,
      cellId,
      mode: "in_process",
      output: bridge.getResult(),
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - started,
    };
  }
}
