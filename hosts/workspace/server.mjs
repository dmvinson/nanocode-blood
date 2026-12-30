import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { NanocodeWasm } from "../ts/index.ts";

const runtime = new NanocodeWasm(
  new WebAssembly.Module(
    readFileSync(new URL("../../dist/nanocode.wasm", import.meta.url)),
  ),
);
const db = new DatabaseSync(process.env.WORKSPACE_DB || "workspace.db");
db.exec(`CREATE TABLE IF NOT EXISTS board (id INTEGER PRIMARY KEY, snapshot BLOB);
  CREATE TABLE IF NOT EXISTS bots (name TEXT PRIMARY KEY, role TEXT, snapshot BLOB)`);
const model = process.env.WORKSPACE_MODEL;
const local = [
  { name: "List", role: "Turn each line into a checklist item" },
  { name: "Count", role: "Count non-empty lines" },
];
const bots = () => [
  ...local,
  ...db.prepare("SELECT name, role FROM bots").all(),
];

function apply(command, now = Date.now()) {
  const snapshot = db
    .prepare("SELECT snapshot FROM board WHERE id=1")
    .get()?.snapshot;
  const { state, reply } = runtime.board(snapshot ?? new Uint8Array(), {
    ...command,
    now_ms: now,
  });
  if (!reply.ok) throw Error(reply.error);
  if (command.kind !== "list")
    db.prepare("INSERT OR REPLACE INTO board VALUES (1, ?)").run(state);
  return reply;
}

// A single server owns this file. Interrupted requests must not look like live work.
const restartedAt = Date.now();
apply({ kind: "expire" }, restartedAt);
for (const task of apply({ kind: "list" }).tasks) {
  if (task.status === "Running")
    apply({
      kind: "fail",
      id: task.id,
      owner: task.owner,
      lease_epoch: task.lease_epoch,
      text: "Server restarted. Send again.",
    }, restartedAt);
}

async function run({ id, owner, lease_epoch, title }) {
  const lease = { id, owner, lease_epoch };
  try {
    const bot = db.prepare("SELECT * FROM bots WHERE name=?").get(owner);
    const turn = runtime.drive(bot.snapshot ?? new Uint8Array(), {
      mode: "command",
      config: {
        provider: "OpenAiChat",
        model,
        system_prompt: bot.role,
        base_url: process.env.WORKSPACE_BASE_URL || "https://api.openai.com/v1",
        stream: false,
        tools: [],
      },
      command: { kind: "prompt", id, text: title, now_ms: Date.now() },
    });
    const op = turn.ops.find((o) => o.kind === "http");
    const headers = { "Content-Type": "application/json" };
    if (process.env.WORKSPACE_API_KEY)
      headers.Authorization = `Bearer ${process.env.WORKSPACE_API_KEY}`;
    const res = await fetch(op.url, {
      method: "POST",
      headers,
      body: op.body,
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) throw Error(`Model returned HTTP ${res.status}`);
    const result = runtime.drive(turn.state, {
      mode: "complete",
      completion: {
        kind: "http",
        op_id: op.op_id,
        status: res.status,
        body: await res.text(),
        now_ms: Date.now(),
      },
    });
    const text = result.ops.find((o) => o.kind === "done")?.text;
    if (!text) throw Error("Empty response");
    db.exec("BEGIN");
    db.prepare("UPDATE bots SET snapshot=? WHERE name=?").run(
      result.state,
      owner,
    );
    apply({ ...lease, kind: "complete", text });
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    console.error(error.message);
    const now = Date.now();
    apply({ kind: "expire" }, now);
    if (!apply({ kind: "list" }).tasks.some(
      (t) => t.id === id && t.status === "Running" && t.lease_epoch === lease_epoch,
    )) return;
    apply({
      ...lease,
      kind: "fail",
      text: "Model request failed. Check the server configuration.",
    }, now);
  }
}

createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.url === "/") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(readFileSync(new URL("index.html", import.meta.url)));
  }
  res.setHeader("Content-Type", "application/json");
  try {
    if (
      req.method === "POST" &&
      req.headers["content-type"] === "application/json"
    ) {
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) {
        body += chunk;
        if (body.length > 32000) throw Error("Task too long");
      }
      const { name, role, title, source } = JSON.parse(body);
      const exists = bots().some((bot) => bot.name === name);
      if (req.url === "/bots") {
        if (!model || exists || !name.trim() || !role.trim())
          throw Error(
            "Choose a unique name and a role with a model connected.",
          );
        db.prepare("INSERT INTO bots(name,role) VALUES (?,?)").run(name, role);
      } else if (req.url === "/tasks") {
        if (!exists || (!model && !local.some((bot) => bot.name === name)))
          throw Error("Bot unavailable");
        if (
          apply({ kind: "list" }).tasks.some(
            (t) => t.owner === name && t.status === "Running",
          )
        )
          throw Error("This bot is working. Try again shortly.");
        const { task } = apply({
          kind: "assign",
          id: crypto.randomUUID(),
          owner: name,
          title,
          needs: source ? [source] : [],
        });
        if (task.status === "Running") void run(task);
      } else throw Error("Unknown action");
    } else if (req.method !== "GET" || req.url !== "/state")
      throw Error("Unknown request");
    res.end(
      JSON.stringify({
        bots: bots(),
        model,
        tasks: apply({ kind: "list" }).tasks,
      }),
    );
  } catch (error) {
    res.writeHead(400).end(JSON.stringify({ error: error.message }));
  }
}).listen(Number(process.env.PORT || 3000), "127.0.0.1", function () {
  process.send?.(this.address().port);
});
