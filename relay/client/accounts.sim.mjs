// Simulate only observations at the secure input boundary, never credential data.
export function journey(step, view) {
  function expect(input, { effect, ...expected }) {
    const plan = step(input, effect)
    for (const [key, value] of Object.entries(expected)) {
      if (plan[key] !== value) throw Error(`accounts ${input.event}.${key}: expected ${value}, got ${plan[key]}`)
    }
    return plan
  }

  const cold = expect({ event: 'restore' }, { effect: 'browser' })
  const cancel = expect({ event: 'workspace', action: 'cancel', active: cold.effect === 'browser' }, { effect: 'idle' })
  const finish = { event: 'workspace', action: 'finish', present: true }
  expect({ ...finish, active: cancel.effect === 'browser' }, { effect: 'ignore' })
  expect({ ...finish, present: false, active: true, offline: true }, { effect: 'idle', message: 'You’re offline. Check your connection and try again.' })
  const retry = expect({ event: 'workspace', action: 'start' }, { effect: 'browser' })
  const signedIn = expect({ ...finish, active: retry.effect === 'browser' }, { effect: 'persist' })
  const saved = { event: 'restore', present: signedIn.effect === 'persist', expires: 500 }
  expect({ ...saved, now: 499 }, { effect: 'resume' })
  expect({ event: 'session', status: 403, json: true }, { effect: 'continue' })
  for (const status of [304, 302, 503, 0]) expect({ event: 'session', status }, { effect: 'continue' })
  for (const status of [401, 403]) {
    expect({ event: 'session', status }, { effect: 'request', path: '/api/credential' })
    expect({ event: 'session', status, active: true }, { effect: 'expire' })
  }
  expect({ event: 'session', status: 302, trusted: true }, { effect: 'expire' })
  expect({ event: 'workspace', action: 'expire' }, { effect: 'browser' })
  expect({ ...saved, now: 500 }, { effect: 'browser' })
  expect({ ...saved, offline: true }, { effect: 'wait' })
  expect({ event: 'workspace', action: 'logout' }, { effect: 'discard' })

  const device = { event: 'device', apple: true, present: true }
  expect({ ...device, apple: false }, { effect: 'reject' })
  expect(device, { effect: 'request', method: 'POST', path: '/api/credential/restore' })
  expect({ ...device, status: 202 }, { effect: 'persist' })
  expect({ ...device, status: 503 }, { effect: 'ignore' })
  expect({ ...device, status: 200, present: false }, { effect: 'ignore' })
  expect({ ...device, status: 200 }, { effect: 'persist' })
  const revoked = expect({ ...device, status: 409 }, { effect: 'clear' })
  expect({ ...device, status: 200, signedOut: true }, { effect: 'clear' })

  expect({ event: 'credential', action: 'check' }, { method: 'GET', path: '/api/credential' })
  expect({ event: 'settings', status: 404 }, { effect: 'hide', outcome: 'skipped' })
  expect({ event: 'settings', status: 200 }, { effect: 'show', outcome: 'connect' })
  for (const provider of ['zen', 'anthropic']) {
    const account = { event: 'account', provider, apple: true, editing: true }
    expect(account, { effect: 'render', save: false, showDisconnect: false })
    const edit = expect({ ...account, present: true }, { save: true })
    const save = { event: 'credential', action: 'save', provider, present: edit.save }
    expect(save, { effect: 'request', method: 'POST', path: `/api/credential/${provider}` })
    expect({ event: 'changed', provider, action: 'save', status: 503 }, { effect: 'failed' })
    expect({ event: 'credential', action: 'check' }, { method: 'GET' })
    expect({ event: 'settings', status: 200, [provider]: true }, { outcome: 'ok' })
    const confirmed = expect({ ...save, event: 'changed', status: 200 }, { effect: 'refresh', connected: true })
    expect({ event: 'account', provider, connected: confirmed.connected }, { label: 'Replace key', showDisconnect: true })
    expect({ event: 'credential', provider, action: 'remove' }, { method: 'DELETE', path: `/api/credential/${provider}` })
    expect({ event: 'changed', provider, action: 'remove', status: 204 }, { connected: false })
  }
  expect({ event: 'credential', action: 'save', present: true }, { effect: 'reject' })
  const chat = { event: 'account', apple: true }
  const fresh = { label: '', showLogin: true, retention: 'Connect ChatGPT to sign in on this device.' }
  expect(chat, fresh)
  expect({ ...chat, connected: true, recover: false }, { showDisconnect: true, retention: '' })
  expect({ ...chat, connected: true, recover: true }, { showDisconnect: true, retention: '' })
  expect({ ...chat, recover: true }, { showLogin: true, retention: 'Open Relay on the iPhone or Mac where you signed in to ChatGPT.' })
  expect({ ...chat, connected: revoked.connected }, fresh)
  expect({ event: 'account', apple: true, listed: true }, { showLogin: false })
  expect({ event: 'account', apple: true, provider: 'zen' }, { showLogin: false })
  const begin = expect({ event: 'credential', action: 'login' }, { path: '/api/credential/login', delay: 600000 })
  const login = { event: 'login', action: 'login', status: 200, present: true, secure: true }
  expect(login, { effect: 'failed' })
  const link = expect({ ...login, trusted: true }, { effect: 'authorize', showCancel: true })
  const callback = { event: 'credential', action: 'callback', apple: true, active: link.effect === 'authorize' }
  expect(callback, { effect: 'ignore' })
  expect({ ...callback, matches: true }, { effect: 'request', path: '/api/credential/callback' })
  expect({ ...callback, active: false, matches: true }, { effect: 'ignore' })
  expect({ event: 'login', action: 'callback', status: 400 }, { effect: 'failed', showLogin: true })
  expect({ event: 'login', action: 'callback', status: 200, apple: true }, { effect: 'complete' })
  expect({ event: 'login', action: 'callback', status: 0, apple: true }, { effect: 'failed' })
  expect({ event: 'login', action: 'cancel', apple: true, finishing: true }, { effect: 'ignore' })
  expect({ event: 'login', action: 'cancel', apple: true }, { effect: 'dismiss' })
  expect({ event: 'login', action: 'cancel' }, { effect: 'reload' })
  const wait = expect({ event: 'wait' }, { effect: 'wait', delay: begin.delay })
  const poll = { event: 'wait', expires: 10 + wait.delay, now: 10 }
  expect(poll, { effect: 'poll', delay: 3000 })
  expect({ ...poll, now: poll.expires }, { effect: 'reload' })
  expect({ ...poll, connected: true }, { effect: 'reload' })
  expect({ event: 'login', status: 200, connected: true }, { showDisconnect: true, showLogin: false })
  expect({ event: 'credential', action: 'remove' }, { path: '/api/credential', method: 'DELETE' })
  expect({ event: 'changed', action: 'remove', status: 200, revoked: false }, { effect: 'warn' })
  expect({ event: 'changed', action: 'remove', status: 200, revoked: true }, { effect: 'refresh' })

  const setup = { event: 'setup', transport: 'http', auth: 'headers', present: true }
  expect({ ...setup, object: true }, { effect: 'reject' })
  expect({ ...setup, textValues: true }, { effect: 'reject' })
  expect({ ...setup, object: true, textValues: true }, { effect: 'connect', field: 'headers' })
  expect({ ...setup, auth: 'bearer' }, { field: 'token', required: true })
  expect({ ...setup, transport: 'stdio' }, { local: true, field: '', required: false })
  expect({ ...setup, auth: 'oauth', present: false }, { effect: 'connect', field: '' })
}
