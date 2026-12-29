// Local-only experiment. Never expose this module loader as an app route.
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false,
  name: 'probe',
  compatibilityDate: '2026-11-01',
  workerLoaders: { LOADER: {} },
  modules: true,
  script: `
    import { WorkerEntrypoint } from 'cloudflare:workers'
    export class Pack extends WorkerEntrypoint {
      count() { return 3 }
    }
    export class Control extends Pack {
      readBudget() { return 17 }
      fetch() { return new Response('ok') }
    }
    export default {
      async fetch(request, env, ctx) {
        const control = new URL(request.url).pathname === '/control'
        const plugin = env.LOADER.load({
          compatibilityDate: '2026-11-01',
          globalOutbound: control ? ctx.exports.Control({}) : null,
          env: { PACK: control ? ctx.exports.Control({}) : ctx.exports.Pack({}) },
          mainModule: 'entry.js',
          modules: {
            'probe.wasm': { wasm: await request.arrayBuffer() },
            'entry.js': ${JSON.stringify(`
              import module from './probe.wasm'
              export default {
                async fetch(request, env) {
                  const version = new WebAssembly.Instance(module).exports.probe_version()
                  const count = await env.PACK.count()
                  let readDenied = false, outboundDenied = false
                  try { await env.PACK.readBudget() } catch { readDenied = true }
                  try { await fetch('https://outbound.test/') } catch { outboundDenied = true }
                  return Response.json({ version, count, readDenied, outboundDenied })
                }
              }`)}
          }
        })
        return plugin.getEntrypoint().fetch('https://plugin.test/')
      }
    }`,
}))
try {
  for (const [version, denied] of [[1, false], [1, true], [2, true]]) {
    const response = await mf.dispatchFetch(denied ? 'https://host.test/' : 'https://host.test/control', {
      method: 'POST', body: readFileSync(`dist/${version}.wasm`),
    })
    if (!response.ok) throw new Error(await response.text())
    assert.deepEqual(await response.json(), { version, count: 3, readDenied: denied, outboundDenied: denied })
  }
} finally {
  await mf.dispose()
}
