import { registerHooks } from 'node:module'
import '../plugins/wasm-loader.mjs'

// Load the production objects, Blood modules and MCP manager. Only the
// Cloudflare host and model are simulated; scenarios drive alarm delivery.
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === 'cloudflare:workers' || id === '../provider/index') return { shortCircuit: true, url: `mock:${id}` }
    return next(/^(?:\.\.?\/)+[\w/-]+$/.test(id) ? `${id}.ts` : id, context)
  },
  load(url, context, next) {
    if (!url.startsWith('mock:')) return next(url, context)
    return { shortCircuit: true, format: 'module', source: url === 'mock:cloudflare:workers'
      ? 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }'
      : 'export const providerFor = env => env.provider, readExecutor = () => null, credentialRequest = null, RelayCredentials = null' }
  },
})
export const { default: worker, Workspace, Run } = await import('./index.ts')
hooks.deregister()

export function context() {
  const data = new Map()
  let alarm = null
  return { getWebSockets: () => [], waitUntil() {}, storage: {
    getAlarm: async () => alarm, setAlarm: async time => { alarm = time }, deleteAlarm: async () => { alarm = null },
    kv: {
      get: key => structuredClone(data.get(key)), put: (key, value) => data.set(key, structuredClone(value)),
      delete: key => data.delete(key),
      // Like SQLite, list in key order rather than insertion order.
      list: ({ prefix }) => structuredClone([...data].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1)),
    },
  } }
}
