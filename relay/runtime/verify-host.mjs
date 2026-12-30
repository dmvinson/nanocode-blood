import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { load, syncDecision } from '../client/web/view.mjs'
import { legacyHost } from './world-host.mjs'

const { invoke } = await import('./dist/bridge.mjs')

// The outbox may forget exactly the acknowledged command. Cross message and
// retry evidence independently, including wrong author, target and stale ID.
await load(readFileSync(process.argv[2]))
const state = { revision: 5, bots: [], threads: [], pack: [], camps: [], campId: '', expenses: [], note: '', memories: [], approvals: [] }
const ids = ['', 'old', 'current']
let receipts = 0, untargeted = 0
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
        // A restored intent without a target cannot match even a malformed
        // empty ID, nor can it establish that a specific run is missing.
        const incomplete = outbox.map(item => ({ ...item, threadId: '', runId: '' }))
        const malformed = { ...state, messages: [{ ...state.messages[0], threadId: threadId === 'dm' ? '' : threadId }],
          runs: [{ ...state.runs[0], id: id === 'r' ? '' : id }] }
        const ignored = syncDecision({ current, status: 200, state: malformed, outbox: incomplete })
        assert.deepEqual(ignored.confirmed, [])
        assert.deepEqual(ignored.missing, [])
        untargeted++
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
    if (mode === 'repair') {
      if (n) {
        delete rows.get('run:0').messageId
        rows.get(`run:${n - 1}`).status = 'failed'
      } else {
        // A legacy writer advanced the header past the empty graph.
        rows.get('state').revision++
        expected.revision++
      }
    }
    assert.deepEqual(await loadState(), warm ? original : expected)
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
      const migration = ['state', 'ws:actor:1', ...original.messages.map((_, i) => `message:${i}`), ...original.runs.map((_, i) => `run:${i}`)]
      assert.deepEqual(writes.splice(0, writes.indexOf('state') + 1).sort(), migration.sort(), trace)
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
// Cross UTF-16 name, MIME and canonical payload boundaries through the
// Worker. Reopen before redelivery, claim the exact bytes, then publish twice.
// The in-memory actor hosts do not establish platform KV limits or durability.
const names = ['file', '😀'.repeat(127) + 'a', '😀'.repeat(128), ' \ufeff']
const types = ['text/plain', 'image/png', 'image/jpeg', 'application/octet-stream']
const payloads = [1, 131071, 131072, 131073, 131074].map(size => ({ data: Buffer.alloc(size, 97).toString('base64'), size }))
for (const data of ['', 'YR==', '!']) payloads.push({ data, size: 0 })
let uploads = 0, published = 0
for (const name of names) for (const type of types) for (const { data, size } of payloads) {
  using world = legacyHost({}, {}, [])
  const initial = await world.request('state')
  const attachment = { name, type, data }
  const command = { type: 'message.send', clientId: 'send', botId: 'scout', threadId: 'scout', text: '', attachment }
  const valid = name.trim() && name.length <= 255 && type !== 'application/octet-stream' && size > 0 && size <= 128 * 1024
  const sent = await world.request('command', command, valid ? 200 : 400)
  await world.restart()
  uploads++
  if (!valid) {
    assert.deepEqual(await world.request('state'), initial)
    assert.equal(world.inbox.storage.kv.list({ prefix: 'file:' }).size, 0)
    assert.equal(world.inbox.storage.kv.get('client:send'), undefined)
    assert.equal(await world.tick(), false)
    assert.equal(world.runContexts.length, 0)
    continue
  }
  assert.deepEqual(sent.messages[0].attachment, { name, type, data: '' })
  await world.request('command', { ...command, attachment: { ...attachment, data: 'Yg==' } }, 409)
  assert.deepEqual(await world.request('command', command), sent)
  assert.equal(await world.tick(), true)
  assert.equal(world.runContexts.length, 1)
  const assignment = world.runContexts[0].storage.kv.get('assignment')
  assert.deepEqual((await world.workspace.claim(assignment)).attachment, attachment)
  await world.workspace.finish(assignment, { text: 'received' }, false)
  await world.restart()
  await world.workspace.finish(assignment, { text: 'duplicate' }, true)
  const final = await world.request('state')
  assert.deepEqual(final.runs.map(run => run.status), ['completed'])
  assert.deepEqual(final.messages.map(message => message.text), ['', 'received'])
  assert.equal(final.messages[1].replyTo, sent.messages[0].id)
  published++
}
console.log(`receipt decisions=${receipts} untargeted=${untargeted} transcript transitions=${transitions} uploads=${uploads} published=${published}`)
