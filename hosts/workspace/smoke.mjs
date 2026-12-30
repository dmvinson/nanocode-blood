import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "workspace-"));
async function withServer(run) {
  const child = fork(new URL("./server.mjs", import.meta.url), {
    env: { PORT: "0", WORKSPACE_DB: join(dir, "tasks.db") },
  });
  const exit = once(child, "exit");
  try {
    const [port] = await once(child, "message", { signal: AbortSignal.timeout(10000) });
    await run(async body => {
      const res = await fetch(`http://127.0.0.1:${port}/${body ? "tasks" : "state"}`, body && {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return (await res.json()).tasks;
    });
  } finally {
    child.kill();
    await exit;
  }
}

try {
  let source;
  await withServer(async request => {
    [source] = await request({ name: "List", title: "Book tickets\n\nPack lunch" });
    assert.equal(source.output, "☐ Book tickets\n☐ Pack lunch");
  });
  await withServer(async request => {
    assert.deepEqual(await request(), [source]);
    const tasks = await request({ name: "Count", title: "", source: source.id });
    assert.deepEqual(tasks[0], source);
    assert.equal(tasks[1].title, source.output);
    assert.equal(tasks[1].output, "2 non-empty lines");
  });
  console.log("Workspace HTTP handoff across process restart passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
