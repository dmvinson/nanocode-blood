import assert from 'node:assert/strict'
import { submit } from './commands.sim.mjs'
import { syncDecision } from './web/view.mjs'
import { restoreSnapshot, saveEnqueue, saveSnapshot, snapshot, storageKey } from './web/storage.mjs'

export function storage() {
  const disk = new Map()
  return { disk, sessionStorage: {
    getItem: key => disk.get(key) ?? null,
    removeItem: key => disk.delete(key),
    setItem(key, value) {
      if (this.full) throw new DOMException('Full', 'QuotaExceededError')
      disk.set(key, value)
    },
  } }
}

export async function journey(step, view, world, seed) {
  const tab = storage(), drafts = new Map(), outbox = new Map()
  const local = () => snapshot(drafts, outbox)
  const reopen = () => {
    drafts.clear()
    outbox.clear()
    restoreSnapshot(tab, drafts, outbox)
  }
  const initial = await world.request('state')
  const thread = initial.bots[seed % initial.bots.length].id
  const chat = (state, room = thread) => view({ state, thread: room, page: 'chat' })
  const composer = chat(initial).rows.find(r => r.kind === 'compose')
  const key = composer.editorKey
  const text = `Trip ${seed}`
  const { command: intent } = submit(initial, composer, { text, clientId: world.uuid() })
  const { clientId } = intent
  drafts.set(key, { text })
  drafts.set('editor', { text: 'temporary' })
  drafts.set(`recipient:${thread}`, thread)
  assert.ok(saveSnapshot(local(), tab))
  const stage = (intent, composing = true) => {
    const plan = step({ event: 'enqueue', ...local(), composing, intent })
    assert.equal(plan.send, intent.clientId)
    assert.ok(plan.append)
    const before = tab.disk.get(storageKey)
    tab.sessionStorage.full = true
    assert.equal(saveEnqueue(local(), plan, tab), false)
    assert.equal(tab.disk.get(storageKey), before)
    tab.sessionStorage.full = false
    assert.ok(saveEnqueue(local(), plan, tab))
    assert.deepEqual(JSON.parse(tab.disk.get(storageKey)).compose, [])
    reopen()
    assert.ok(outbox.has(plan.send))
    return plan
  }
  const queued = stage(intent)
  assert.deepEqual(queued.clear, [key])
  assert.equal(drafts.has('editor'), false)
  assert.equal(drafts.get(`recipient:${thread}`), thread)
  assert.deepEqual(drafts.get(key), { text, clientId })
  assert.match(outbox.get(clientId).error, /confirm/)
  const repeated = step({ event: 'enqueue', ...local(), intent: { ...intent, clientId: world.uuid() } })
  assert.equal(repeated.send, clientId)
  assert.ok(!repeated.append)
  const failure = () => step({ event: 'complete', ...local(), clientId, visible: true, error: 'offline' })
  drafts.delete(key)
  if (seed & 1) drafts.set(key, { text: 'edited' })
  const failed = failure()
  assert.ok(failed.hideNotice && failed.error === 'offline')
  assert.deepEqual(failed.entries, seed & 1 ? [] : [{ key, text, clientId }])
  for (const entry of failed.entries) drafts.set(entry.key, { text: entry.text, clientId: entry.clientId })
  assert.ok(saveSnapshot(local(), tab))
  const posted = await world.request('command', queued.command)
  await world.restart() // POST reply lost after durable commit
  reopen()
  const retry = () => step({ event: 'enqueue', ...local(), intent, retry: true })
  const resend = retry()
  assert.equal(resend.send, clientId)
  assert.ok(!resend.append)
  tab.sessionStorage.full = true
  const pending = tab.disk.get(storageKey)
  drafts.set(key, { text: 'volatile' })
  assert.equal(saveSnapshot(local(), tab), false)
  assert.ok(saveEnqueue(local(), resend, tab))
  assert.equal(tab.disk.get(storageKey), pending)
  reopen()
  assert.equal(drafts.get(key).text, seed & 1 ? 'edited' : text)
  tab.sessionStorage.full = false
  assert.deepEqual(await world.request('command', resend.command), posted)
  assert.equal(posted.messages.filter(m => m.clientId === clientId).length, 1)
  // A → B → A is a new generation even when its bytes match the old one.
  if (seed & 1) drafts.set(key, { text })
  assert.ok(saveSnapshot(local(), tab))
  const cancel = chat(posted).rows.find(r => r.action.type === 'run.cancel')
  const cancelled = await world.request('command', submit(posted, cancel, {}).command)
  for (const full of [true, false]) {
    const decision = syncDecision({ current: cancelled.revision, status: 200, state: posted, outbox: local().outbox })
    assert.equal(decision.apply, false)
    assert.deepEqual(decision.confirmed, [clientId])
    const plan = step({ event: 'settle', ...local(), confirmed: decision.confirmed })
    assert.deepEqual(plan.remove, [clientId])
    assert.deepEqual(plan.clear, seed & 1 ? [] : [key])
    for (const id of plan.remove) outbox.delete(id)
    for (const k of plan.clear) drafts.delete(k)
    tab.sessionStorage.full = full
    assert.equal(saveSnapshot(local(), tab), !full)
    assert.equal(failure().error, '')
    reopen()
    assert.equal(outbox.size, Number(full))
    assert.equal(drafts.get(key)?.text, full || seed & 1 ? text : undefined)
  }
  assert.equal(retry().send, '')

  const file = { name: 'plan.txt', type: 'text/plain', data: btoa(`first file ${seed}`) }
  drafts.set(key, { attachment: file })
  assert.ok(saveSnapshot(local(), tab))
  reopen()
  assert.deepEqual(drafts.get(key).attachment, file)
  assert.ok(!JSON.stringify(local()).includes(file.data))
  const upload = submit(cancelled, composer, { text: '', attachment: true, clientId: world.uuid() }).command
  assert.equal(stage({ ...upload, attached: true }).transfer, thread)
  const newer = { ...file, data: btoa('replacement') }
  const duplicate = JSON.parse(tab.disk.get(storageKey))
  duplicate.pending.push([upload, upload.clientId, true, newer])
  tab.disk.set(storageKey, JSON.stringify(duplicate))
  reopen()
  assert.ok(!drafts.has(key))
  drafts.set(key, { attachment: newer })
  const again = step({ event: 'enqueue', ...local(), retry: true, intent: upload })
  assert.equal(again.send, upload.clientId)
  assert.ok(saveEnqueue(local(), again, tab))
  reopen()
  assert.deepEqual(drafts.get(key).attachment, newer)
  const attachment = outbox.get(again.send).attachment
  assert.deepEqual(attachment, file)
  const sent = await world.request('command', { ...again.command, attachment })
  assert.equal(chat(sent).inbox[0].detail, file.name)
  await nativeReceipts(step, world, chat, initial, sent, thread, file)
}

async function nativeReceipts(step, world, chat, initial, state, thread, file) {
  const apple = input => step({ apple: true, ...input })
  const action = (state, type, fields = {}, room = thread) => submit(state,
    chat(state, room).rows.find(r => type === 'message.send' ? r.kind === 'compose' : r.action.type === type),
    { clientId: world.uuid(), ...fields }).command
  const retry = action(state, 'run.retry')
  const staged = apple({ event: 'enqueue', intent: retry })
  const saved = apple({ event: 'save', outbox: staged.outbox, requiring: staged.send })
  assert.equal(saved.storage, 'write')
  await world.restart()
  const restored = apple({ event: 'restore', outbox: saved.outbox })
  const replay = apple({ event: 'enqueue', outbox: restored.outbox, retry: true, intent: retry })
  const inFlight = replay.outbox.map(item => ({ ...item, sending: true }))
  const receive = (state, outbox) => syncDecision({ status: 200, state, outbox })
  // A first GET left in the network predates this run. It may retire an
  // orphan from disk, but never an RPC that is still being sent.
  const orphan = receive(initial, restored.outbox)
  assert.deepEqual(orphan.missing, [retry.clientId])
  assert.deepEqual(apple({ event: 'settle', outbox: restored.outbox, missing: orphan.missing }).remove, orphan.missing)
  assert.deepEqual(receive(initial, inFlight).missing, [])
  const retried = await world.request('command', replay.command)
  assert.deepEqual(receive(state, inFlight).confirmed, [])
  assert.deepEqual(receive(retried, inFlight).confirmed, [retry.clientId])
  const cancelled = await world.request('command', action(retried, 'run.cancel'))
  const next = action(cancelled, 'run.retry')
  const queued = apple({ event: 'enqueue', intent: next })
  assert.deepEqual(receive(retried, queued.outbox).confirmed, [])
  const latest = await world.request('command', queued.command)
  assert.deepEqual(receive(latest, queued.outbox).confirmed, [next.clientId])
  assert.deepEqual(receive(latest, inFlight).confirmed, [])

  // Two devices chose the same ID for different rooms. A lost error must
  // not let the other device's message acknowledge this attachment.
  const intent = action(latest, 'message.send', { text: 'Map', attachment: true })
  const { clientId } = intent
  const other = initial.bots.find(b => b.id !== thread).id
  const filePlan = apple({ event: 'enqueue', composing: true, intent: { ...intent, attached: true } })
  assert.equal(filePlan.transfer, thread)
  assert.deepEqual(filePlan.clear, [`compose:${thread}`])
  const disk = apple({ event: 'save', outbox: filePlan.outbox, files: [other], requiring: clientId })
  const cold = apple({ event: 'restore', outbox: disk.outbox, files: disk.files })
  assert.deepEqual(cold.files, [other])
  assert.ok(cold.outbox[0].attached && !cold.entries.length)
  const resend = apple({ event: 'enqueue', outbox: cold.outbox, retry: true, intent })
  assert.ok(!resend.append && !resend.transfer && resend.send === clientId)
  const pending = resend.outbox.map(item => ({ ...item, sending: true }))
  const otherDevice = await world.request('command', action(latest, 'message.send', { text: 'Other', clientId }, other))
  assert.deepEqual(receive(otherDevice, pending).confirmed, [])
  assert.equal(apple({ event: 'enqueue', intent, retry: true, outbox: pending }).send, '')
  const discard = outbox => apple({ event: 'discard', outbox, clientId })
  assert.deepEqual(discard(pending).remove, [])
  await world.request('command', { ...resend.command, attachment: file }, 409)
  assert.ok(apple({ event: 'complete', clientId }).refresh)
  assert.deepEqual(receive(await world.request('state'), cold.outbox).confirmed, [])
  const discarded = discard(cold.outbox)
  assert.deepEqual(discarded.remove, [clientId])
  assert.equal(apple({ event: 'save', outbox: discarded.outbox }).storage, 'remove')
  const expired = await world.exchange('/api/state', undefined, { authorization: '' })
  const { signOut: signedOut } = syncDecision({ status: expired.status })
  assert.equal(apple({ event: 'save', signedOut }).storage, 'none')
  assert.equal(apple({ event: 'enqueue', signedOut, intent }).send, '')
}
