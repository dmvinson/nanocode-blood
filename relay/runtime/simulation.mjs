import { mock } from 'bun:test'
import '../plugins/wasm-loader.mjs'

mock.module('cloudflare:workers', () => ({
  DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env } },
}))

// Most scenarios supply a scripted stream. The cross-client world instead
// runs the real account adapters and intercepts their outbound HTTP.
const { providerFor: accounts, ...provider } = await import('../provider/index.ts')
mock.module('../provider/index.ts', () => ({ ...provider, providerFor: env => env.provider ?? accounts(env) }))
export const { default: worker, Workspace, Run, RelayCredentials } = await import('./index.ts')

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
