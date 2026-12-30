import assert from 'node:assert/strict'
import { syncDecision } from './web/view.mjs'
import { saveSnapshot, storageKey } from './web/storage.mjs'

export function journey(step, view) {
  function expect(input, { effect, ...expected }) {
    const result = step(input, effect)
    for (const [key, value] of Object.entries(expected)) {
      if (result[key] !== value) throw Error(`transport ${input.event}: expected ${key}=${value}, got ${result[key]}`)
    }
    return result
  }

  const state = { revision: 4, bots: [], threads: [], messages: [], runs: [], pack: [], camps: [],
    campId: '', expenses: [], note: '', memories: [], approvals: [] }
  expect({ event: 'subscribe', protocol: 'https:' }, { effect: 'connect', route: 'wss' })
  expect({ event: 'subscribe', apple: true, protocol: 'http:', hostname: 'remote.invalid' }, { effect: 'stop' })
  expect({ event: 'refresh' }, { effect: 'refresh' })
  expect({ event: 'begin' }, { path: '/api/state' })
  expect({ event: 'response', status: 200, plan: syncDecision({ status: 200 }) }, { effect: 'snapshot' })
  const hint = expect({ event: 'hint', revision: 6, plan: syncDecision({ event: 6 }) }, { effect: 'hint', wake: true, target: 6 })
  const target = hint.target
  expect({ event: 'refresh', refreshing: true }, { effect: 'stop' })
  expect({ event: 'response', status: 200, body: true, plan: syncDecision({ status: 200, state, target }) }, { effect: 'apply', feedback: 'clearAll' })
  expect({ event: 'poll', ok: true, plan: syncDecision({ current: 4, target, pollOK: true }) }, { effect: 'schedule', ms: 100, ready: false })
  expect({ event: 'begin', current: 4 }, { path: '/api/state?since=4' })
  const current = 6
  expect({ event: 'response', status: 200, body: true, current: 4,
    plan: syncDecision({ current: 4, target, status: 200, state: { ...state, revision: current } }) }, { effect: 'apply' })
  expect({ event: 'response', status: 200, body: true, current,
    plan: syncDecision({ current, target, status: 200, state }) }, { effect: 'accept' })
  expect({ event: 'hint', revision: 5, plan: syncDecision({ current, target, event: 5 }) }, { wake: false, target })
  expect({ event: 'poll', ok: true, plan: syncDecision({ current, target, connected: true, pollOK: true }) }, { ms: 15000, ready: true })
  expect({ event: 'hint', revision: 9007199254740992 }, { effect: 'close' })
  expect({ event: 'close', plan: syncDecision({ current }) }, { wake: true, ms: 3000 })
  expect({ event: 'failure', current }, { feedback: 'syncError' })
  expect({ event: 'poll', plan: syncDecision({ current }) }, { ms: 1200, ready: false })
  expect({ event: 'response', current, status: 204, plan: syncDecision({ current, status: 204 }) }, { unchanged: true, feedback: 'recover' })

  const send = { command: true, op: 'message.send', client: true }
  const start = expect({ event: 'begin', ...send }, { path: '/api/command', exclusive: true, chat: true, checkCredential: false })
  for (const op of ['message.send', 'run.retry', 'run.reassign', 'approval.decide', 'run.cancel']) {
    expect({ event: 'begin', apple: true, ...send, op }, { checkCredential: op !== 'run.cancel' })
  }
  expect({ event: 'begin', busy: start.exclusive, ...send }, { effect: 'stop', feedback: 'notice' })
  expect({ event: 'begin', busy: true, apple: true, ...send }, { exclusive: false, effect: 'request' })
  const receipt = { command: true, chat: true, clientId: 'pending' }
  const lost = { event: 'failure', ...send, chat: true, errorName: 'TimeoutError' }
  const failure = expect({ ...lost, plan: syncDecision({ ...receipt, outbox: [{ type: send.op, clientId: 'pending' }] }) }, { feedback: 'notice' })
  expect({ ...lost, plan: syncDecision(receipt) }, { effect: 'accept' })
  expect({ event: 'failure', apple: true, hasNotice: true }, { feedback: '' })
  expect({ event: 'failure', apple: true, cancelled: true }, { effect: 'stop' })
  expect({ event: 'response', apple: true, cancelled: true, status: 200, body: true,
    plan: syncDecision({ status: 200, state }) }, { effect: 'apply' })
  expect({ event: 'close', cancelled: true, plan: syncDecision({ current }) }, { wake: true })
  expect({ event: 'response', apple: true, status: 200, body: true, plan: syncDecision({ status: 200 }) },
    { effect: 'fail', notice: 'Unable to sync' })
  const unconfirmed = { event: 'response', apple: true, ...send, chat: true, status: 204,
    plan: syncDecision({ ...receipt, status: 204, outbox: [{ type: send.op, clientId: 'pending' }] }) }
  expect(unconfirmed, { effect: 'fail', feedback: 'poll' })
  expect({ ...unconfirmed, hasNotice: true }, { feedback: '' })
  expect({ event: 'response', apple: true, status: 204, pollFailed: true, plan: syncDecision({ status: 204 }) }, { feedback: 'clear' })
  const tool = { command: true, mcp: true, op: 'call' }
  expect({ event: 'begin', ...tool }, { path: '/api/mcp', ms: 90000 })
  expect({ event: 'response', ...tool, status: 200 }, { effect: 'decode' })
  expect({ event: 'response', ...tool, status: 200, body: true }, { effect: 'refresh' })
  expect({ event: 'response', ...tool, apple: true, status: 200 }, { effect: 'refresh' })
  const oauth = { event: 'response', ...tool, op: 'connect', status: 200, body: true, redirect: true }
  expect({ ...oauth, protocol: 'http:' }, { effect: 'fail' })
  expect({ ...oauth, protocol: 'https:' }, { effect: 'redirect' })

  expect({ event: 'check', hostname: 'localhost' }, { effect: 'check', ms: 2000 })
  const release = 'a'.repeat(64), next = 'b'.repeat(64)
  const check = { event: 'release', status: 200, current, release, next, idle: view({ state, page: 'chat', thread: '' }).idle,
    plan: syncDecision({ current, target }) }
  expect({ ...check, notice: failure.notice }, { effect: 'stop' })
  expect({ ...check, next: 'X'.repeat(64) }, { effect: 'stop' })
  expect({ ...check, drafts: [{ key: 'compose:test', text: false }] }, { effect: 'refresh' })
  expect({ ...check, refreshed: true, ok: true, drafts: [{ key: 'compose:test', text: true }] }, { effect: 'stop' })
  // Tab storage fails atomically. A release may reload only after a successful save.
  const disk = new Map()
  let full = false
  const tab = { sessionStorage: {
    setItem(key, value) {
      if (full) throw new DOMException('Full', 'QuotaExceededError')
      disk.set(key, value)
    },
    removeItem(key) { disk.delete(key) },
  } }
  const snapshot = { entries: [{ key: 'compose:test', text: 'draft' }, { key: 'recipient:test', text: 'first' }] }
  assert.ok(saveSnapshot(snapshot, tab))
  const before = disk.get(storageKey)
  assert.deepEqual(JSON.parse(before).compose, [['compose:test', 'draft', null]])
  snapshot.entries[0].text = 'newer draft'
  full = true
  assert.equal(saveSnapshot(snapshot, tab), false)
  assert.equal(disk.get(storageKey), before)
  assert.equal(snapshot.entries[0].text, 'newer draft')
  full = false
  assert.ok(saveSnapshot(snapshot, tab))
  const saved = disk.get(storageKey)
  assert.deepEqual(JSON.parse(saved).compose, [['compose:test', 'newer draft', null]])

  // Only a recipient selection remains after the user clears the composer.
  snapshot.entries.shift()
  snapshot.entries[0].text = 'second'
  const ready = { ...check, refreshed: true, ok: true, drafts: [{ key: 'recipient:test', text: false }] }
  full = true
  expect(ready, { effect: 'save' })
  expect({ event: 'saved', ok: saveSnapshot(snapshot, tab) }, { effect: 'stop' })
  assert.equal(disk.get(storageKey), saved)
  assert.equal(snapshot.entries[0].text, 'second')
  full = false
  expect(ready, { effect: 'save' })
  expect({ event: 'saved', ok: saveSnapshot(snapshot, tab) }, { effect: 'reload' })
  assert.deepEqual(JSON.parse(disk.get(storageKey)).recipients, [['recipient:test', 'second']])
  assert.ok(saveSnapshot({ entries: [] }, tab))
  assert.equal(disk.size, 0)
  expect({ ...check, lastTarget: next }, { effect: 'stop' })
  expect({ ...check, release: next, lastTarget: next }, { effect: 'clear' })
  expect({ event: 'response', status: 403, plan: syncDecision({ status: 403 }) }, { effect: 'signOut' })
  expect({ event: 'close', plan: syncDecision({ signedOut: true }) }, { effect: 'stop' })
  expect({ event: 'begin', signedOut: true }, { effect: 'stop' })
  expect({ event: 'begin' }, { effect: 'request', path: '/api/state' })
}
