import assert from 'node:assert/strict'
import { restoreSnapshot, saveEnqueue, saveSnapshot, snapshot, storageKey } from './web/storage.mjs'
import { syncDecision } from './web/view.mjs'

function check(condition, message) {
  if (!condition) throw Error(message)
}

export function journey(step) {
  const intent = { type: 'message.send', threadId: 'room', botId: 'bot', text: 'first', clientId: 'a' }
  const key = 'compose:room'
  const queued = step({ event: 'enqueue', composing: true, intent })
  check(queued.send === 'a' && queued.append && queued.clear[0] === key, 'compose clears on enqueue')
  const web = { outbox: queued.outbox, composed: ['a'] }
  const repeated = step({ event: 'enqueue', ...web, intent: { ...intent, clientId: 'b' } })
  check(repeated.send === 'a' && repeated.outbox.length === 1, 'repeat reuses receipt')
  const failure = { event: 'complete', ...web, clientId: 'a', visible: true, error: 'offline' }
  const edited = [{ key, text: 'second' }]
  check(!step({ ...failure, entries: edited }).entries.length, 'in-flight edit wins')
  const failed = step(failure)
  check(failed.error === 'offline' && failed.hideNotice && failed.entries[0].text === 'first', 'restore failed text')
  const saved = step({ event: 'save', ...web, entries: [...failed.entries,
    { key: 'recipient:room', text: 'bot' }, { key: 'editor', text: 'temporary' }] }, 'write')
  check(saved.entries.length === 2, 'only chat fields survive')
  const restored = step({ event: 'restore', outbox: saved.outbox, entries: saved.entries, composed: ['a'] })
  check(restored.error && restored.entries.length === 2 && restored.entries[0].clientId === 'a', 'restart retains ownership')
  const confirm = { event: 'settle', outbox: restored.outbox, composed: ['a'], confirmed: ['a'] }
  check(!step({ ...confirm, entries: edited }).clear.length, 'late receipt preserves edit')
  const delivered = step({ ...confirm, entries: restored.entries })
  check(!delivered.outbox.length && delivered.clear[0] === key, 'receipt clears restored text')
  check(!step({ ...failure, outbox: delivered.outbox }).error, 'late failure cannot undo receipt')
  check(!step({ event: 'enqueue', intent, retry: true, outbox: delivered.outbox }).send, 'retired retry rejected')

  // A document can disappear between any two requests. Only serialized tab data survives.
  let committed = null, full = false
  const tab = { sessionStorage: {
    getItem: key => key === storageKey ? committed : null,
    setItem(key, value) {
      if (full) throw new DOMException('Full', 'QuotaExceededError')
      if (key === storageKey) committed = value
    },
  } }
  function reopen() {
    const drafts = new Map(), outbox = new Map()
    restoreSnapshot(tab, drafts, outbox)
    return { drafts, outbox, state: () => snapshot(drafts, outbox) }
  }
  const current = { entries: [{ key, text: intent.text }], outbox: [], composed: [] }
  assert.ok(saveSnapshot(current, tab))
  const draft = committed
  full = true
  for (const attempt of [queued, step({ event: 'enqueue', intent }),
    step({ event: 'enqueue', intent: { type: 'run.retry', runId: 'r', clientId: 'c' } })]) {
    assert.equal(saveEnqueue(current, attempt, tab), false)
    assert.equal(committed, draft)
    assert.equal(current.entries[0].text, intent.text)
    assert.equal(current.outbox.length, 0)
  }
  full = false
  assert.ok(saveEnqueue(current, queued, tab))
  assert.deepEqual(JSON.parse(committed).compose, [])
  const pending = committed
  let page = reopen()
  assert.deepEqual([...page.outbox.keys()], ['a'])
  assert.deepEqual(page.outbox.get('a').command, intent)
  assert.match(page.outbox.get('a').error, /confirm/)
  assert.deepEqual(page.drafts.get(key), { text: 'first', clientId: 'a' })
  assert.deepEqual(page.state().composed, ['a'])
  full = true
  page.drafts.set(key, { text: 'volatile' })
  const extra = { ...intent, clientId: 'b', text: 'unsaved' }
  page.outbox.set('b', { command: extra })
  assert.equal(saveSnapshot(page.state(), tab), false)
  assert.equal(committed, pending)
  assert.equal(page.outbox.size, 2)
  page = reopen()
  assert.deepEqual(page.state().outbox, [intent])
  assert.equal(page.drafts.get(key).text, 'first')
  const replay = step({ event: 'enqueue', ...page.state(), intent: page.outbox.get('a').command, retry: true })
  check(replay.send === 'a' && !replay.append, 'retry after lost ACK must reuse the committed ID')
  assert.ok(saveEnqueue(page.state(), replay, tab))
  assert.equal(committed, pending)
  full = false
  page.drafts.set(key, { text: 'edited' })
  assert.ok(saveSnapshot(page.state(), tab))
  const message = { id: 'm', author: 'user', threadId: 'room', text: 'first', clientId: 'a' }
  const state = { revision: 4, bots: [], threads: [], messages: [message], runs: [], pack: [], camps: [],
    campId: '', expenses: [], note: '', memories: [], approvals: [] }
  // Receipt retirement itself can fail to persist. The next snapshot must reconcile it again.
  for (const quota of [true, false]) {
    full = quota
    const decision = syncDecision({ current: 5, status: 200, state, outbox: page.state().outbox })
    assert.equal(decision.apply, false)
    assert.deepEqual(decision.confirmed, ['a'])
    const plan = step({ event: 'settle', ...page.state(), confirmed: decision.confirmed })
    assert.deepEqual(plan.remove, ['a'])
    assert.deepEqual(plan.clear, [])
    for (const id of plan.remove) page.outbox.delete(id)
    assert.equal(saveSnapshot(page.state(), tab), !quota)
    assert.equal(step({ ...failure, ...page.state() }).error, '')
    page = reopen()
    assert.equal(page.outbox.size, quota ? 1 : 0)
    assert.equal(page.drafts.get(key).text, 'edited')
  }
  assert.equal(step({ event: 'enqueue', ...page.state(), intent, retry: true }).send, '')

  const photo = { ...intent, text: '', attached: true }
  // A file-only composer must survive quota failure and tab reload. A retry
  // belongs to its receipt, even with another attachment in the same room.
  const attachment = { name: 'plan.txt', type: 'text/plain', data: btoa('first file') }
  page.drafts.set(key, { attachment })
  assert.ok(saveSnapshot(page.state(), tab))
  page = reopen()
  assert.deepEqual(page.drafts.get(key).attachment, attachment)
  assert.ok(!JSON.stringify(page.state()).includes(attachment.data))
  const upload = step({ event: 'enqueue', ...page.state(), composing: true, intent: photo })
  assert.equal(upload.transfer, 'room')
  full = true
  assert.equal(saveEnqueue(page.state(), upload, tab), false)
  assert.deepEqual(reopen().drafts.get(key).attachment, attachment)
  full = false
  assert.ok(saveEnqueue(page.state(), upload, tab))
  page = reopen()
  assert.equal(page.drafts.has(key), false)
  assert.deepEqual(page.outbox.get('a').attachment, attachment)
  const newer = { ...attachment, data: btoa('second file') }
  const duplicate = JSON.parse(committed)
  duplicate.pending.push([intent, 'a', true, newer])
  committed = JSON.stringify(duplicate)
  page = reopen()
  assert.deepEqual(page.outbox.get('a').attachment, attachment)
  assert.equal(page.drafts.has(key), false)
  page.drafts.set(key, { attachment: newer })
  const again = step({ ...page.state(), event: 'enqueue', retry: true, intent: page.outbox.get('a').command })
  assert.equal(again.send, 'a')
  assert.ok(saveEnqueue(page.state(), again, tab))
  page = reopen()
  assert.deepEqual(page.outbox.get('a').attachment, attachment)
  assert.deepEqual(page.drafts.get(key).attachment, newer)
  assert.equal(step({ event: 'enqueue', composing: true, outbox: [intent],
    intent: { ...intent, attached: true, clientId: 'another' } }).send, 'another')

  const apple = { apple: true, composing: true, event: 'enqueue', intent: photo }
  const file = step(apple)
  check(file.transfer === 'room' && file.clear[0] === key, 'transfer attachment once')
  check(step({ event: 'complete', apple: true, clientId: 'a' }).refresh, 'lost response requests sync')
  const disk = step({ event: 'save', apple: true, outbox: file.outbox, files: ['other'] })
  const restart = step({ event: 'restore', apple: true, outbox: disk.outbox, files: disk.files })
  check(restart.files[0] === 'other' && restart.outbox[0].attached && !restart.entries.length, 'file stays pending')
  const retry = { ...apple, composing: false, intent: { ...photo, attached: false }, retry: true, outbox: restart.outbox }
  const resent = step(retry)
  check(resent.send === 'a' && !resent.transfer && !resent.append, 'retry original file with empty composer')
  check(!step({ ...retry, outbox: [{ ...photo, sending: true }] }).send, 'block concurrent retry')
  const discarded = step({ event: 'discard', apple: true, outbox: resent.outbox, clientId: 'a' })
  check(!discarded.outbox.length && discarded.remove[0] === 'a', 'discard retires attachment')
  step({ event: 'save', apple: true, outbox: discarded.outbox }, 'remove')
  step({ event: 'save', apple: true, signedOut: true }, 'none')
  check(!step({ ...apple, signedOut: true }).send, 'no send after expiry')
  const run = step({ event: 'enqueue', intent: { type: 'run.retry', runId: 'r', clientId: 'c' } })
  check(step({ event: 'settle', outbox: run.outbox, missing: ['c'] }).remove[0] === 'c', 'retire missing run')
}
