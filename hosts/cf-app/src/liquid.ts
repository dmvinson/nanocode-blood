// Durable Object SQLite Liquid Software state + multi-tab live SSE broadcaster.
// 100% erasable TypeScript syntax (runs on Cloudflare Workers and Node 24 natively).

import type { SqlHost } from "../../ts/Contracts.ts";
import { queryRaw } from "../../cloudflare/Sql.ts";

export type LiquidSlot = "sidebar" | "panel" | "topbar" | "overlay" | "app" | "theme";
export type LiquidLayoutMode = "chat" | "split" | "app";

export interface LiquidShell {
  title?: string;
  heading?: string;
  theme_css?: string;
  layout_mode?: LiquidLayoutMode;
  right_pane_width?: number;
  sidebar_open?: boolean;
  active_app_id?: string;
}

export interface LiquidExt {
  id: string;
  name: string;
  description?: string;
  slot: LiquidSlot;
  enabled: boolean;
  version: number;
  html?: string;
  css?: string;
  js?: string;
  tool_name?: string;
  tool_description?: string;
  tool_schema?: Record<string, unknown>;
  tool_code?: string;
  updated_at_ms: number;
}

export interface BrowserError {
  ext_id: string;
  message: string;
  source?: string;
  at_ms: number;
}

export interface LiquidState {
  revision: number;
  shell: LiquidShell;
  extensions: LiquidExt[];
  kv: Record<string, unknown>;
  errors: BrowserError[];
}

export interface LiquidExtPatch {
  id: string;
  name?: string;
  description?: string;
  slot?: LiquidSlot;
  enabled?: boolean;
  html?: string;
  css?: string;
  js?: string;
  tool_name?: string;
  tool_description?: string;
  tool_schema?: Record<string, unknown>;
  tool_code?: string;
}

export interface LiquidPatch {
  shell?: Partial<LiquidShell>;
  upsert_extensions?: LiquidExtPatch[];
  extensions?: LiquidExtPatch[];
  remove_extensions?: string[];
  toggle_extensions?: Record<string, boolean>;
  kv_set?: Record<string, unknown>;
  kv_delete?: string[];
  clear_errors?: boolean;
}

export interface DynamicToolSpec {
  ext_id: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  code: string;
}

const MAX_HISTORY = 24;
const MAX_ERRORS = 20;
const VALID_SLOTS = new Set<string>(["sidebar", "panel", "topbar", "overlay", "app", "theme"]);
const VALID_MODES = new Set<string>(["chat", "split", "app"]);

export function emptyLiquidState(): LiquidState {
  return {
    revision: 0,
    shell: {},
    extensions: [],
    kv: {},
    errors: [],
  };
}

export function initLiquidSchema(sql: SqlHost): void {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS mws_liquid (" +
      "id INTEGER PRIMARY KEY CHECK (id = 1), " +
      "revision INTEGER NOT NULL, " +
      "state_json TEXT NOT NULL, " +
      "updated_at_ms INTEGER NOT NULL" +
      ")",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS mws_liquid_history (" +
      "revision INTEGER PRIMARY KEY, " +
      "state_json TEXT NOT NULL, " +
      "updated_at_ms INTEGER NOT NULL" +
      ")",
  );
}

function normalizeSlot(raw: unknown, fallback: LiquidSlot = "panel"): LiquidSlot {
  if (typeof raw === "string" && VALID_SLOTS.has(raw)) {
    return raw as LiquidSlot;
  }
  return fallback;
}

function parseStateJson(raw: string): LiquidState {
  try {
    const obj = JSON.parse(raw) as Partial<LiquidState>;
    return {
      revision: typeof obj.revision === "number" ? obj.revision : 0,
      shell: obj.shell && typeof obj.shell === "object" ? obj.shell : {},
      extensions: Array.isArray(obj.extensions) ? obj.extensions : [],
      kv: obj.kv && typeof obj.kv === "object" && !Array.isArray(obj.kv) ? obj.kv : {},
      errors: Array.isArray(obj.errors) ? obj.errors : [],
    };
  } catch {
    return emptyLiquidState();
  }
}

export class LiquidStore {
  private readonly sql: SqlHost;
  private readonly subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private readonly enc = new TextEncoder();

  constructor(sql: SqlHost) {
    this.sql = sql;
    initLiquidSchema(sql);
  }

  getState(): LiquidState {
    const rows = queryRaw(this.sql, "SELECT state_json FROM mws_liquid WHERE id = 1");
    const raw = rows[0]?.[0];
    if (typeof raw === "string" && raw.length > 0) {
      return parseStateJson(raw);
    }
    return emptyLiquidState();
  }

  private persistState(state: LiquidState, saveHistory: boolean): void {
    const now = Date.now();
    const json = JSON.stringify(state);
    this.sql.exec(
      "INSERT INTO mws_liquid (id, revision, state_json, updated_at_ms) VALUES (1, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, state_json = excluded.state_json, updated_at_ms = excluded.updated_at_ms",
      state.revision,
      json,
      now,
    );
    if (saveHistory) {
      this.sql.exec(
        "INSERT INTO mws_liquid_history (revision, state_json, updated_at_ms) VALUES (?, ?, ?) " +
          "ON CONFLICT(revision) DO UPDATE SET state_json = excluded.state_json, updated_at_ms = excluded.updated_at_ms",
        state.revision,
        json,
        now,
      );
      this.sql.exec(
        "DELETE FROM mws_liquid_history WHERE revision NOT IN (" +
          "SELECT revision FROM mws_liquid_history ORDER BY revision DESC LIMIT ?" +
          ")",
        MAX_HISTORY,
      );
    }
  }

  apply(patch: LiquidPatch): LiquidState {
    const now = Date.now();
    const next = this.sql.transactionSync(() => {
      const cur = this.getState();

      // Ensure baseline revision is snapshotted so 1-click rollback to rev 0 always works.
      const hasCur = queryRaw(
        this.sql,
        "SELECT 1 FROM mws_liquid_history WHERE revision = ?",
        cur.revision,
      );
      if (hasCur.length === 0) {
        this.sql.exec(
          "INSERT OR IGNORE INTO mws_liquid_history (revision, state_json, updated_at_ms) VALUES (?, ?, ?)",
          cur.revision,
          JSON.stringify(cur),
          now,
        );
      }

      const nextShell: LiquidShell = { ...cur.shell };
      if (patch.shell && typeof patch.shell === "object") {
        const ps = patch.shell;
        if (ps.title !== undefined) nextShell.title = ps.title || undefined;
        if (ps.heading !== undefined) nextShell.heading = ps.heading || undefined;
        if (ps.theme_css !== undefined) nextShell.theme_css = ps.theme_css || undefined;
        if (ps.layout_mode !== undefined && VALID_MODES.has(ps.layout_mode)) {
          nextShell.layout_mode = ps.layout_mode;
        }
        if (typeof ps.right_pane_width === "number" && Number.isFinite(ps.right_pane_width)) {
          nextShell.right_pane_width = Math.max(240, Math.min(900, Math.round(ps.right_pane_width)));
        }
        if (typeof ps.sidebar_open === "boolean") nextShell.sidebar_open = ps.sidebar_open;
        if (ps.active_app_id !== undefined) nextShell.active_app_id = ps.active_app_id || undefined;
      }

      const extMap = new Map<string, LiquidExt>();
      for (const e of cur.extensions) extMap.set(e.id, { ...e });

      const upserts = [
        ...(Array.isArray(patch.upsert_extensions) ? patch.upsert_extensions : []),
        ...(Array.isArray(patch.extensions) ? patch.extensions : []),
      ];

      let addedPanel = false;
      let addedAppId: string | undefined;

      for (const u of upserts) {
        if (!u || typeof u.id !== "string" || !u.id.trim()) continue;
        const id = u.id.trim();
        const prev = extMap.get(id);
        const slot = normalizeSlot(u.slot, prev?.slot ?? "panel");
        const enabled = typeof u.enabled === "boolean" ? u.enabled : (prev?.enabled ?? true);
        const merged: LiquidExt = {
          id,
          name: typeof u.name === "string" && u.name.trim() ? u.name.trim() : (prev?.name ?? id),
          description: u.description !== undefined ? u.description : prev?.description,
          slot,
          enabled,
          version: (prev?.version ?? 0) + 1,
          html: u.html !== undefined ? u.html : prev?.html,
          css: u.css !== undefined ? u.css : prev?.css,
          js: u.js !== undefined ? u.js : prev?.js,
          tool_name: u.tool_name !== undefined ? u.tool_name : prev?.tool_name,
          tool_description: u.tool_description !== undefined ? u.tool_description : prev?.tool_description,
          tool_schema: u.tool_schema !== undefined ? u.tool_schema : prev?.tool_schema,
          tool_code: u.tool_code !== undefined ? u.tool_code : prev?.tool_code,
          updated_at_ms: now,
        };
        extMap.set(id, merged);
        if (enabled && slot === "panel") addedPanel = true;
        if (enabled && slot === "app") addedAppId = id;
      }

      if (patch.toggle_extensions && typeof patch.toggle_extensions === "object") {
        for (const [id, enabled] of Object.entries(patch.toggle_extensions)) {
          const ex = extMap.get(id);
          if (ex && typeof enabled === "boolean") {
            ex.enabled = enabled;
            ex.updated_at_ms = now;
          }
        }
      }

      if (Array.isArray(patch.remove_extensions)) {
        for (const id of patch.remove_extensions) {
          extMap.delete(String(id));
        }
      }

      // Smart layout ergonomics when the agent adds a panel or app without specifying layout_mode.
      if (!patch.shell?.layout_mode) {
        if (addedAppId) {
          nextShell.layout_mode = "app";
          nextShell.active_app_id = addedAppId;
        } else if (addedPanel && nextShell.layout_mode !== "split" && nextShell.layout_mode !== "app") {
          nextShell.layout_mode = "split";
        }
      }

      const nextKv: Record<string, unknown> = { ...cur.kv };
      if (patch.kv_set && typeof patch.kv_set === "object") {
        for (const [k, v] of Object.entries(patch.kv_set)) {
          nextKv[k] = v;
        }
      }
      if (Array.isArray(patch.kv_delete)) {
        for (const k of patch.kv_delete) {
          delete nextKv[String(k)];
        }
      }

      const nextState: LiquidState = {
        revision: cur.revision + 1,
        shell: nextShell,
        extensions: Array.from(extMap.values()),
        kv: nextKv,
        errors: patch.clear_errors ? [] : cur.errors.slice(-MAX_ERRORS),
      };

      this.persistState(nextState, true);
      return nextState;
    });

    this.broadcast(next);
    return next;
  }

  rollback(toRevision?: number): { ok: boolean; state: LiquidState; rolled_back_to: number; error?: string } {
    const result = this.sql.transactionSync(() => {
      const cur = this.getState();
      if (cur.revision === 0 && (toRevision === undefined || toRevision === 0)) {
        return { ok: true, state: cur, rolled_back_to: 0 };
      }

      let targetState: LiquidState | null = null;
      if (typeof toRevision === "number" && Number.isFinite(toRevision)) {
        const targetRev = Math.max(0, Math.floor(toRevision));
        const rows = queryRaw(
          this.sql,
          "SELECT state_json FROM mws_liquid_history WHERE revision = ?",
          targetRev,
        );
        const raw = rows[0]?.[0];
        if (typeof raw === "string") {
          targetState = parseStateJson(raw);
        } else if (targetRev === 0) {
          targetState = emptyLiquidState();
        } else {
          return {
            ok: false,
            state: cur,
            rolled_back_to: cur.revision,
            error: "Revision " + targetRev + " not found in history",
          };
        }
      } else {
        const rows = queryRaw(
          this.sql,
          "SELECT state_json FROM mws_liquid_history WHERE revision < ? ORDER BY revision DESC LIMIT 1",
          cur.revision,
        );
        const raw = rows[0]?.[0];
        if (typeof raw === "string") {
          targetState = parseStateJson(raw);
        } else {
          targetState = emptyLiquidState();
        }
      }

      this.sql.exec("DELETE FROM mws_liquid_history WHERE revision > ?", targetState.revision);
      this.persistState(targetState, true);
      return { ok: true, state: targetState, rolled_back_to: targetState.revision };
    });

    if (result.ok) {
      this.broadcast(result.state);
    }
    return result;
  }

  kvOp(op: {
    action?: "get" | "set" | "delete" | "list";
    key?: string;
    value?: unknown;
    entries?: Record<string, unknown>;
  }): { state: LiquidState; value?: unknown; keys?: string[] } {
    const action = op.action ?? (op.entries || op.value !== undefined ? "set" : op.key ? "get" : "list");
    if (action === "get") {
      const st = this.getState();
      return { state: st, value: op.key !== undefined ? st.kv[op.key] : st.kv };
    }
    if (action === "list") {
      const st = this.getState();
      return { state: st, keys: Object.keys(st.kv) };
    }

    const next = this.sql.transactionSync(() => {
      const cur = this.getState();
      const kv = { ...cur.kv };
      if (action === "set") {
        if (op.entries && typeof op.entries === "object") {
          for (const [k, v] of Object.entries(op.entries)) kv[k] = v;
        }
        if (typeof op.key === "string" && op.key.length > 0) {
          kv[op.key] = op.value;
        }
      } else if (action === "delete" && typeof op.key === "string") {
        delete kv[op.key];
      }
      const updated: LiquidState = { ...cur, kv };
      this.persistState(updated, false);
      return updated;
    });

    this.broadcast(next);
    return {
      state: next,
      value: typeof op.key === "string" ? next.kv[op.key] : undefined,
      keys: Object.keys(next.kv),
    };
  }

  recordError(err: { ext_id?: string; message: string; source?: string }): LiquidState {
    const entry: BrowserError = {
      ext_id: String(err.ext_id || "unknown").slice(0, 80),
      message: String(err.message || "Unknown widget error").slice(0, 1000),
      ...(err.source ? { source: String(err.source).slice(0, 200) } : {}),
      at_ms: Date.now(),
    };
    const next = this.sql.transactionSync(() => {
      const cur = this.getState();
      const errors = [...cur.errors, entry].slice(-MAX_ERRORS);
      const updated: LiquidState = { ...cur, errors };
      this.persistState(updated, false);
      return updated;
    });
    this.broadcast(next);
    return next;
  }

  getDynamicTools(): DynamicToolSpec[] {
    const st = this.getState();
    const out: DynamicToolSpec[] = [];
    for (const ext of st.extensions) {
      if (!ext.enabled || !ext.tool_name || !ext.tool_code) continue;
      const name = ext.tool_name.trim();
      if (!name) continue;
      out.push({
        ext_id: ext.id,
        name,
        description: ext.tool_description || ext.description || "Custom dynamic tool from extension " + ext.id,
        parameters:
          ext.tool_schema && typeof ext.tool_schema === "object"
            ? ext.tool_schema
            : { type: "object", properties: {} },
        code: ext.tool_code,
      });
    }
    return out;
  }

  broadcast(state: LiquidState): void {
    if (this.subscribers.size === 0) return;
    const chunk = this.enc.encode("event: liquid\ndata: " + JSON.stringify(state) + "\n\n");
    for (const ctrl of Array.from(this.subscribers)) {
      try {
        ctrl.enqueue(chunk);
      } catch {
        this.subscribers.delete(ctrl);
      }
    }
  }

  createEventStream(): Response {
    const self = this;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let activeCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        activeCtrl = controller;
        self.subscribers.add(controller);
        const initial = self.getState();
        controller.enqueue(
          self.enc.encode("event: liquid\ndata: " + JSON.stringify(initial) + "\n\n"),
        );
        pingTimer = setInterval(() => {
          try {
            controller.enqueue(self.enc.encode(": ping\n\n"));
          } catch {
            if (pingTimer !== null) clearInterval(pingTimer);
            self.subscribers.delete(controller);
          }
        }, 20_000);
      },
      cancel() {
        if (pingTimer !== null) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (activeCtrl) {
          self.subscribers.delete(activeCtrl);
          activeCtrl = null;
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }
}
