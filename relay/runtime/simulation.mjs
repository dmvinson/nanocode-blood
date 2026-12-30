import { mock } from 'bun:test'
import '../plugins/wasm-loader.mjs'

mock.module('cloudflare:workers', () => ({
  DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env } },
}))

export const { default: worker, Workspace, Run, RelayCredentials } = await import('./dist/worker.mjs')
export const { simulation } = await import('./dist/simulation.mjs')

// Pre-existing workspace for schedules that need both bots and real provider routing.
export function legacyInbox() {
  const bots = [{ id: 'scout', name: 'Scout' }, { id: 'writer', name: 'Writer' }]
  const state = { revision: 0, bots, threads: bots.map(bot => ({ ...bot, botIds: [bot.id] })),
    pack: [], camps: [], campId: '', expenses: [], note: '', memories: [], approvals: [], messageCount: 0, runCount: 0 }
  return { data: new Map([['state', state]]), alarm: null }
}

export function context(snapshot) {
  let durable = snapshot ?? { data: new Map(), alarm: null }
  let cut, batch
  const current = () => batch ?? durable
  // Only an armed actor needs a separate write set. A synchronous group sees
  // its own writes, but a crash can reopen only the last committed group.
  function write(op, key, value) {
    // Standalone alarm delivery/arming precedes the batch under test.
    if (op === 'alarm' && !batch) { durable.alarm = value; return }
    if (cut && !batch) {
      const pending = { data: new Map(durable.data), alarm: durable.alarm }
      batch = pending
      queueMicrotask(() => {
        if (batch === pending) { durable = pending; batch = undefined }
      })
    }
    const target = current()
    let result
    if (op === 'alarm') target.alarm = value
    else if (op === 'put') target.data.set(key, structuredClone(value))
    else result = target.data.delete(key)
    if (cut && cut.op === op && cut.site === key) {
      const { error } = cut
      if (cut.after) durable = batch
      if (op === 'alarm' || cut.after) batch = undefined
      cut = undefined
      throw error
    }
    return result
  }
  return { getWebSockets: () => [], waitUntil() {}, abort() { batch = undefined }, storage: {
    snapshot: () => structuredClone(durable),
    interrupt(site, after, op) {
      cut = { site, after, op, error: new Error(`interrupted at ${site}`) }
      return cut.error
    },
    getAlarm: async () => current().alarm,
    setAlarm: async time => write('alarm', 'setAlarm', time),
    deleteAlarm: async () => write('alarm', 'deleteAlarm', null),
    kv: {
      get: key => structuredClone(current().data.get(key)), put: (key, value) => write('put', key, value),
      delete: key => write('delete', key),
      // Like SQLite, list in key order rather than insertion order.
      list: ({ prefix }) => new Map(structuredClone([...current().data].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1))),
    },
  } }
}
