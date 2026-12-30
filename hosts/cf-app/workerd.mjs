import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

// Exercise the shipped entrypoint, with no external bindings or network.
const bundle = await build({
  entryPoints: ["src/cf-entry.ts"], bundle: true, write: false, format: "esm",
  external: ["*.wasm", "node:*", "cloudflare:workers"],
});
const options = convertV4MiniflareOptions({
  compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"],
  modules: [
    { type: "ESModule", path: "src/worker.js", contents: bundle.outputFiles[0].text },
    ...["nanocode.wasm", "nanocode_resume.wasm"].map(name => ({
      type: "CompiledWasm", path: `wasm/${name}`, contents: readFileSync(`../../dist/${name}`),
    })),
  ],
  durableObjects: { NANOCODE_DO: { className: "NanocodeAgentDO", useSQLite: true } },
  outboundService: () => new Response("offline", { status: 503 }),
});
const mf = new Miniflare(options);
try {
  async function post(path, body, expectedOk = true) {
    const res = await mf.dispatchFetch(`https://app.test/api/${path}`, {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
    });
    const text = await res.text();
    assert.equal(res.status, 200, text.slice(0, 300));
    const value = JSON.parse(text);
    assert.equal(value.ok, expectedOk, value.reply?.error || value.error || path);
    return value;
  }
  const crash = await post("session/restart/crash-recover", {});
  assert.equal(crash.replayed_tools, 0);
  assert.equal(crash.stale_hand_verdict.code, "stale_epoch");
  const spill = await post("session/spill/spill-test", {});
  assert.equal(spill.value_limit_bytes, 2_097_152);
  assert.equal(spill.spill_chunks, 2);
  const board = "board/build/op";
  await post(board, { kind: "post", id: "t1", title: "build" });
  await post(board, { kind: "post", id: "t2", title: "deploy", needs: ["t1"] });
  const claim = await post(board, { kind: "claim", owner: "w1", lease_ms: 10000, now_ms: 1000 });
  assert.equal(claim.reply.task.id, "t1");
  const content = "δ".repeat(1 << 20) + "λ".repeat(1 << 20) + "!";
  const path = "src/report.txt";
  const write = await post("vfs/doc/op", { kind: "write", path, content: "δ" });
  assert.equal(write.files[0].inlined, true);
  const edit = await post("vfs/doc/op", { kind: "edit", path, old_text: "δ", new_text: content });
  assert.equal(edit.files[0].inlined, false);
  await post("vfs/doc/op", { kind: "write", path: "copy.txt", content });
  await post("vfs/doc/op", { kind: "remove", path: "copy.txt" });
  await post("vfs/doc/op", { kind: "write", path: "src2/other.txt", content: "other" });
  await mf.setOptions(options);
  const complete = { kind: "complete", id: "t1", owner: "w1", text: "built", now_ms: 1200 };
  const epoch = claim.reply.task.lease_epoch;
  const stale = await post(board, { ...complete, lease_epoch: epoch + 99 }, false);
  assert.equal(stale.reply.error, "lease fence mismatch");
  await post(board, { ...complete, lease_epoch: epoch });
  const next = await post(board, { kind: "claim", owner: "w2", lease_ms: 10000, now_ms: 2000 });
  assert.equal(next.reply.task.id, "t2");
  const listed = await post("vfs/doc/op", { kind: "bash", command: "ls /src" });
  assert.equal(listed.bash.stdout, `${path}\n`);
  const prefix = await post("vfs/doc/op", { kind: "list", prefix: "src" });
  assert.deepEqual(prefix.reply.paths, [path, "src2/other.txt"]);
  const read = await post("vfs/doc/op", { kind: "bash", command: `cat ${path}` });
  assert.equal(read.bash.stdout, content);
  console.log("workerd SQLite crash recovery, spill and offloaded VFS passed");
} finally {
  await mf.dispose();
}
