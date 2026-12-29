import { mock } from 'bun:test'
import '../plugins/wasm-loader.mjs'

mock.module('cloudflare:workers', () => ({
  DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env } },
}))

export const { default: worker, Workspace, Run, RelayCredentials } = await import('./dist/worker.mjs')

export function context() {
  const data = new Map()
  let alarm = null
  return { getWebSockets: () => [], waitUntil() {}, storage: {
    getAlarm: async () => alarm, setAlarm: async time => { alarm = time }, deleteAlarm: async () => { alarm = null },
    kv: {
      get: key => structuredClone(data.get(key)), put: (key, value) => { data.set(key, structuredClone(value)) },
      delete: key => data.delete(key),
      // Like SQLite, list in key order rather than insertion order.
      list: ({ prefix }) => new Map(structuredClone([...data].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1))),
    },
  } }
}
