import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { load, syncDecision } from '../client/web/view.mjs'
import { loadState, saveState } from './transcript.ts'

// The outbox may forget exactly the acknowledged command. Cross message and
// retry evidence independently, including wrong author, target and stale ID.
await load(readFileSync(process.argv[2]))
const state = { revision: 5, bots: [], threads: [], pack: [], camps: [], campId: '', expenses: [], note: '', memories: [], approvals: [] }
const ids = ['', 'old', 'current']
let receipts = 0
for (const author of ['user', 'bot']) for (const threadId of ['dm', 'group']) for (const id of ['r', 'other']) {
  for (const messageId of ids) for (const retryClientId of ids) for (const status of ['queued', 'running', 'completed', 'cancelled', 'failed', 'waiting']) {
    state.messages = [{ id: 'm', threadId, author, text: 'x', clientId: messageId }]
    state.runs = [{ id, threadId: 'dm', botId: 'bot', status, text: '', retryClientId }]
    const acknowledged = new Set()
    if (author === 'user' && threadId === 'dm' && messageId) acknowledged.add(`message.send:${messageId}`)
    if (id === 'r' && retryClientId) acknowledged.add(`run.retry:${retryClientId}`)
    for (const type of ['message.send', 'run.retry', 'unknown']) {
      const outbox = ids.map(clientId => ({ type, clientId, threadId: 'dm', runId: 'r', sending: clientId === 'current' }))
      const expected = ids.filter(key => acknowledged.has(`${type}:${key}`))
      for (const current of [-1, 4, 5, 6]) {
        const result = syncDecision({ current, status: 200, state, outbox })
        assert.equal(result.apply, current < state.revision)
        // A first snapshot can retire a restored retry, never one still in flight.
        const orphan = current === -1 && type === 'run.retry' && id !== 'r'
        assert.deepEqual(result.missing, orphan ? ['old'] : [])
        assert.deepEqual(result.confirmed, expected, JSON.stringify({ state, outbox, current }))
        receipts++
      }
    }
  }
}

// Abstract storage is a value-copying, synchronous KV with lexicographic
// scans. Assume complete saves, append-only messages and stable run positions.
// Compare cold reads and physical writes against an inline logical snapshot.
// Cover every subset of 0–3 runs and every subset of positions 2 and 10
// in an 11-run transcript, where lexicographic and numeric order differ.
let transitions = 0
const edits = [0, 1, 2, 3].flatMap(n => Array.from({ length: 2 ** n }, (_, mask) => ({ n, mask })))
for (const mask of [0, 1 << 2, 1 << 10, (1 << 2) | (1 << 10)]) edits.push({ n: 11, mask })
for (const length of [0, 2, 11, 12]) for (const { n, mask } of edits) {
  for (const mode of ['legacy', 'warm', 'restart']) for (const appendMessage of [false, true]) for (const appendRun of [false, true]) {
    const rows = new Map()
    const writes = []
    const kv = {
      get: key => structuredClone(rows.get(key)),
      put(key, value) { writes.push(key); rows.set(key, structuredClone(value)) },
      list: ({ prefix }) => [...rows.keys()].sort().filter(k => k.startsWith(prefix)).map(k => [k, structuredClone(rows.get(k))]),
    }
    const original = { revision: 1, messages: Array.from({ length }, (_, i) => ({ id: `m${i}` })),
      runs: Array.from({ length: n }, (_, i) => ({ id: `r${i}`, status: 'queued' })) }
    const expected = structuredClone(original)
    if (mode === 'legacy') kv.put('state', original)
    else saveState(kv, original)
    const current = mode === 'warm' ? original : loadState(kv)
    assert.deepEqual(current, expected)
    for (const snapshot of [current, expected]) {
      snapshot.revision++
      for (const [i, run] of snapshot.runs.entries()) if (mask & (1 << i)) run.status = 'cancelled'
      if (appendMessage) snapshot.messages.push({ id: 'new' })
      if (appendRun) snapshot.runs.push({ id: 'new', status: 'running' })
    }
    writes.length = 0
    saveState(kv, current)
    const trace = JSON.stringify({ length, n, mask, mode, appendMessage, appendRun })
    const changed = ['state']
    for (const i of expected.messages.keys()) if (mode === 'legacy' || i >= length) changed.push(`message:${i}`)
    for (const i of expected.runs.keys()) if (mode === 'legacy' || i >= n || (mask & (1 << i))) changed.push(`run:${i}`)
    assert.deepEqual(writes.sort(), changed.sort(), trace)
    assert.deepEqual(loadState(kv), expected, trace)
    transitions++
    writes.length = 0
    saveState(kv, current)
    assert.deepEqual(writes, ['state'], trace)
    assert.deepEqual(loadState(kv), expected, trace)
    transitions++
  }
}
console.log(`receipt decisions=${receipts} transcript transitions=${transitions}`)
