import assert from 'node:assert/strict'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { workerModules } from '../provider/worker-modules.mjs'
import phase14 from './phase14.json' with { type: 'json' }

// The generated Workspace executes the same submit as storage.sim.mjs. Abort
// the SQLite actor inside its write batch or after sync, before alarm delivery.
const modules = await workerModules({
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { Workspace } from './dist/worker.mjs'
    export class Probe extends Workspace {
      async fetch(request) {
        const phase = request.headers.get('phase')
        const { storage } = this.ctx
        if (phase === 'inspect') return Response.json({
          rows: Object.fromEntries(storage.kv.list({ prefix: '' })), alarm: await storage.getAlarm(),
        })
        if (phase === 'phase14') {
          const rows = await request.json()
          rows['message:0'].attachment = undefined
          for (const [key, value] of Object.entries(rows)) storage.kv.put(key, value)
          await storage.sync()
          this.ctx.abort('fixture committed')
        }
        if (!phase) return super.fetch(request)
        const ctx = {
          abort: reason => this.ctx.abort(reason),
          getWebSockets: () => [],
          storage: {
            kv: new Proxy(storage.kv, {
              get(kv, method) {
                if (method !== 'put') return kv[method].bind(kv)
                return (key, value) => kv.put(key, key === phase ? 'x'.repeat(10 * 1024 * 1024) : value)
              },
            }),
            setAlarm: async () => {
              // Keep the wakeup durable without racing delivery in the probe.
              const armed = storage.setAlarm(Date.now() + 60000)
              if (phase === 'before') this.ctx.abort('before commit')
              await armed
              await storage.sync()
              this.ctx.abort('after commit')
            },
          },
        }
        return Workspace.prototype.fetch.call({ ctx, env: this.env, local: {} }, request)
      }
    }
    export default { async fetch(request, env) {
      try { return await env.PROBE.getByName(request.headers.get('case')).fetch(request) }
      catch (error) { return new Response(error.message, { status: 503 }) }
    } }
  ` },
})
const mf = new Miniflare(convertV4MiniflareOptions({
  modules, compatibilityDate: '2026-06-01',
  durableObjects: { PROBE: { className: 'Probe', useSQLite: true } },
}))
try {
  for (const phase of ['phase14', 'before', 'after', 'message:0', 'run:0', 'state']) {
    const request = (mode = '', body) => mf.dispatchFetch(`https://relay.test/api/${body ? 'command' : 'state'}`, {
      method: body ? 'POST' : 'GET', headers: { case: phase, phase: mode }, body: JSON.stringify(body),
    })
    if (phase === 'phase14') {
      const { rows } = phase14.current
      assert.match(await (await request(phase, rows)).text(), /fixture committed/)
      const restored = await (await request()).json()
      assert.equal(restored.revision, rows.state.revision)
      assert.deepEqual(restored.threads, rows.state.threads)
      assert.deepEqual(restored.messages, [rows['message:0']])
      assert.deepEqual(restored.runs, [rows['run:0']])
      const replay = await request('after', { type: 'message.send', clientId: 'phone', threadId: 'scout', botId: 'scout', text: 'Trip' })
      assert.match(await replay.text(), /after commit/)
      assert.deepEqual((await (await request('inspect')).json()).rows, rows)
      assert.deepEqual(await (await request()).json(), restored)
      console.log('workerd: reopened Phase 14 rows and replayed queued send')
      continue
    }
    const fresh = await (await request()).json()
    assert.deepEqual(fresh.bots, [])
    assert.deepEqual(fresh.threads, [])
    const initial = await (await request('', { type: 'bot.create', name: 'Guide' })).json()
    const [bot] = initial.bots
    const before = await (await request('inspect')).json()
    const command = { type: 'message.send', clientId: 'storage', threadId: bot.id, botId: bot.id, text: 'storage' }
    const cut = await request(phase, command)
    assert.equal(cut.status, 503)
    const oversized = !['before', 'after'].includes(phase)
    assert.match(await cut.text(), oversized ? /Storage write failed/ : new RegExp(`${phase} commit`))
    const durable = await (await request('inspect')).json()
    if (phase !== 'after') assert.deepEqual(durable, before)
    const reopened = await (await request()).json()
    if (phase !== 'after') {
      assert.deepEqual(reopened, initial)
      const retry = await request('after', command)
      assert.match(await retry.text(), /after commit/)
      const recovered = await (await request()).json()
      assert.equal(recovered.runs.length, 1)
      assert.equal(recovered.messages.length, 1)
      assert.equal(recovered.messages[0].clientId, command.clientId)
    } else {
      assert.equal(reopened.revision, initial.revision + 1)
      assert.equal(reopened.runs.length, 1)
      assert.equal(reopened.runs[0].status, 'queued')
      assert.equal(reopened.messages.length, 1)
      assert.equal(reopened.messages[0].text, 'storage')
      assert.equal(reopened.messages[0].id, reopened.runs[0].messageId)
      assert.ok(Number.isFinite(durable.alarm))
      assert.equal(durable.rows['client:storage'].runId, reopened.runs[0].id)
      assert.equal(durable.rows[reopened.runs[0].id].messageId, reopened.messages[0].id)
      assert.notEqual(durable.rows['ws:actor:1'], before.rows['ws:actor:1'])
    }
    console.log(`workerd: ${phase}, reopened ${reopened.runs.length} runs`)
  }
} finally { await mf.dispose() }
