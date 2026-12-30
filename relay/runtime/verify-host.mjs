import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { load, syncDecision } from '../client/web/view.mjs'
import '../plugins/wasm-loader.mjs'

const { invoke } = await import('./dist/bridge.mjs')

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
  for (const mode of ['legacy', 'warm', 'restart', 'repair']) for (const appendMessage of [false, true]) for (const appendRun of [false, true]) {
    const rows = new Map()
    const writes = []
    const kv = {
      get: key => structuredClone(rows.get(key)),
      put(key, value) { writes.push(key); rows.set(key, structuredClone(value)) },
      list: ({ prefix }) => [...rows.keys()].sort().filter(k => k.startsWith(prefix)).map(k => [k, structuredClone(rows.get(k))]),
    }
    // Isolate transcript writes from the independent launcher migration.
    const actor = { ctx: { storage: { kv }, getWebSockets: () => [] }, env: {}, local: { checkedLauncher: true } }
    const loadState = () => invoke(actor, 'relay_workspace_load', [])
    const saveState = (edit = {}) => invoke(actor, 'relay_workspace_save', [{ updates: [], ...edit }])
    const original = { ...state, revision: 1, messages: Array.from({ length }, (_, i) => ({ id: `m${i}` })),
      runs: Array.from({ length: n }, (_, i) => ({ id: `r${i}`, messageId: `m${i}`, status: 'queued' })) }
    for (const { id, messageId } of original.runs) kv.put(id, { id, messageId, attempt: `attempt-${id}` })
    const expected = structuredClone(original)
    const warm = mode === 'warm'
    if (mode !== 'legacy') original.revision = 0
    kv.put('state', original)
    if (mode === 'restart' || mode === 'repair') await saveState()
    if (mode === 'repair' && n) {
      delete rows.get('run:0').messageId
      rows.get(`run:${n - 1}`).status = 'failed'
    }
    if (!warm) assert.deepEqual(await loadState(), expected)
    const updates = []
    for (const [index, run] of expected.runs.entries()) if (mask & (1 << index)) {
      updates.push({ index, action: 'Cancel', attempt: '' })
      run.status = 'cancelled'
    }
    if (appendMessage) expected.messages.push({ id: 'new' })
    if (appendRun) {
      kv.put('new', { id: 'new', messageId: 'new', attempt: 'attempt-new' })
      updates.push({ index: n, action: 'Submit', attempt: 'attempt-new' }, { index: n, action: 'Start', attempt: '' })
      expected.runs.push({ id: 'new', messageId: 'new', status: 'running' })
    }
    writes.length = 0
    const current = await saveState({ warm, updates, message: appendMessage ? { id: 'new' } : null,
      run: appendRun ? { id: 'new', messageId: 'new', status: 'queued' } : null })
    expected.revision++
    const trace = JSON.stringify({ length, n, mask, mode, appendMessage, appendRun })
    assert.deepEqual(current, expected, trace)
    if (warm) {
      assert.equal(writes.filter(key => key === 'state').length, 2, trace)
      writes.splice(0, writes.indexOf('state') + 1)
    }
    const changed = ['state', 'ws:actor:1']
    for (const i of expected.messages.keys()) if (mode === 'legacy' || i >= length) changed.push(`message:${i}`)
    for (const i of expected.runs.keys()) {
      const repaired = mode === 'repair' && (i === 0 || i === n - 1)
      if (mode === 'legacy' || repaired || i >= n || (mask & (1 << i))) changed.push(`run:${i}`)
    }
    assert.deepEqual(writes.sort(), changed.sort(), trace)
    // Cold reads project checkpoint statuses, so also check the physical rows.
    for (const [i, run] of expected.runs.entries()) assert.deepEqual(kv.get(`run:${i}`), run, trace)
    assert.deepEqual(await loadState(), expected, trace)
    transitions++
    writes.length = 0
    await saveState()
    expected.revision++
    assert.deepEqual(writes.sort(), ['state', 'ws:actor:1'], trace)
    assert.deepEqual(await loadState(), expected, trace)
    transitions++
  }
}
console.log(`receipt decisions=${receipts} transcript transitions=${transitions}`)
