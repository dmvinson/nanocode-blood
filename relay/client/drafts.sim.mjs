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
    { key: 'recipient:room', text: 'bot' }, { key: 'editor', text: 'temporary' }] })
  check(saved.storage === 'write' && saved.entries.length === 2, 'only chat fields survive')
  const restored = step({ event: 'restore', outbox: saved.outbox, entries: saved.entries, composed: ['a'] })
  check(restored.error && restored.entries.length === 2 && restored.entries[0].clientId === 'a', 'restart retains ownership')
  const confirm = { event: 'settle', outbox: restored.outbox, composed: ['a'], confirmed: ['a'] }
  check(!step({ ...confirm, entries: edited }).clear.length, 'late receipt preserves edit')
  const delivered = step({ ...confirm, entries: restored.entries })
  check(!delivered.outbox.length && delivered.clear[0] === key, 'receipt clears restored text')
  check(!step({ ...failure, outbox: delivered.outbox }).error, 'late failure cannot undo receipt')
  check(!step({ event: 'enqueue', intent, retry: true, outbox: delivered.outbox }).send, 'retired retry rejected')

  const photo = { ...intent, text: '', attached: true }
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
  check(step({ event: 'save', apple: true, outbox: discarded.outbox }).storage === 'remove', 'empty storage removed')
  check(!step({ event: 'save', apple: true, signedOut: true }).storage, 'expiry preserves disk')
  check(!step({ ...apple, signedOut: true }).send, 'no send after expiry')
  const run = step({ event: 'enqueue', intent: { type: 'run.retry', runId: 'r', clientId: 'c' } })
  check(step({ event: 'settle', outbox: run.outbox, missing: ['c'] }).remove[0] === 'c', 'retire missing run')
}
