import assert from 'node:assert/strict'
import { clock } from '../runtime/clock.mjs'
import { context, simulation } from '../runtime/simulation.mjs'
import { host } from '../runtime/world-host.mjs'
import { syntheticUpstream } from '../provider/upstream.mjs'
import { submit } from './commands.sim.mjs'
import { clientStep } from './web/view.mjs'

export async function journey(step, view, world, seed) {
  let random = seed
  const pick = n => ((random = (Math.imul(random, 1664525) + 1013904223) >>> 0) % n)
  const { now, advance, timeout } = clock(1800000000000)
  let active = false, expires, signedOut = false
  function workspace(action, want, present = false, offline = false) {
    const plan = step({ event: 'workspace', action, active, present, offline }, want)
    active = plan.effect === 'browser'
    if (plan.effect === 'persist') expires = now() + 3600000
    if (plan.effect === 'discard') { signedOut = true; expires = undefined }
    return plan
  }
  function restore(want, offline = false) {
    active = step({ event: 'restore', present: !!expires, expires, now: now(), offline }, want).effect === 'browser'
  }
  restore('browser')
  workspace('cancel', 'idle')
  workspace('finish', 'ignore', true)
  assert.equal(expires, undefined)
  workspace('start', 'browser')
  assert.match(workspace('finish', 'idle', false, true).message, /offline/)
  workspace('start', 'browser')
  workspace('finish', 'persist', true)
  restore('wait', true)
  advance(expires - now() - 1)
  restore('resume')
  advance(1)
  restore('browser')
  workspace('finish', 'persist', true)

  // Exercise ingress denials before booting a separate credential vault.
  const check = step({ event: 'credential', action: 'check' }, 'request')
  assert.equal(check.method, 'GET')
  assert.equal(check.path, '/api/credential')
  const offline = await world.exchange(check.path, undefined, { authorization: '' })
  assert.equal(step({ event: 'settings', status: offline.status }, 'hide').outcome, 'failed')
  const faults = [401, 403, 302, 304, 503, 0, 'challenge']
  while (faults.length) {
    const fault = faults.splice(pick(faults.length), 1)[0]
    const trusted = fault === 'challenge'
    const status = trusted ? 302 : fault
    const denied = status === 401 || status === 403
    let plan = step({ event: 'session', status, trusted, get: false, json: false },
      denied ? 'request' : trusted ? 'expire' : 'continue')
    if (plan.effect === 'request') {
      assert.equal(plan.method, 'GET', 'never replay the original mutation')
      assert.equal(plan.path, check.path)
      const headers = status === 401 ? { authorization: '' } : { origin: 'https://other.invalid' }
      const reply = await world.exchange(plan.path, undefined, headers)
      assert.equal(reply.status, status)
      plan = step({ event: 'session', active: true, get: true, status: reply.status }, 'expire')
    }
    if (plan.effect === 'expire') {
      workspace('expire', 'browser')
      workspace('finish', 'persist', true)
    }
  }

  // Only the issuer and identity check are scripted. Keep URLs, snapshots
  // and API keys out of the client trace, as the real hosts do.
  let nonce, unavailable = false, exchanges = 0, vault, ready
  const { worker, RelayCredentials } = simulation({
    now, timeout, sleep: advance, uuid: world.uuid, randomUrl: () => 'v'.repeat(43),
    'jose.verify': () => unavailable ? undefined : { sub: 'owner', nonce },
    fetch(url) {
      if (url.endsWith('/revoke')) return new Response(null, { status: 200 })
      assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token')
      const header = Buffer.from(JSON.stringify({ kid: 'simulation' })).toString('base64url')
      return Response.json({ id_token: `${header}.e30.fake`, token_type: 'bearer', expires_in: 600,
        scope: 'openid offline_access resource.invoke chatgpt.tokens.use.direct',
        access_token: 'synthetic', refresh_token: `synthetic-${++exchanges}` })
    },
  })
  const ctx = context()
  ctx.blockConcurrencyWhile = fn => (ready = fn())
  const env = { LOCAL_TOKEN: 'simulation-only', CREDENTIALS: { getByName: () => vault } }
  async function restart() {
    vault = new RelayCredentials(ctx, env)
    await ready
  }
  await restart()
  async function send({ path, method }, body) {
    const response = await worker.fetch(new Request(`http://localhost${path}`, {
      method, headers: { authorization: `Bearer ${env.LOCAL_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), env)
    return { status: response.status, body: await response.json() }
  }
  let previous
  function display({ status, body: { connected, zen, anthropic, local, recover } }) {
    const plan = step({ event: 'settings', status, connected, zen, anthropic, local,
      present: typeof connected === 'boolean', previous, signedOut }, 'show')
    assert.equal(plan.render, !signedOut && previous !== connected)
    assert.equal(plan.outcome, connected || zen || anthropic ? 'ok' : 'connect')
    if (plan.render) previous = plan.connected
    if (signedOut) return
    const card = step({ event: 'account', apple: true, connected, local, recover }, 'render')
    assert.equal(card.showLogin, !connected)
    assert.equal(card.showDisconnect, connected)
    const listed = step({ event: 'account', apple: true, connected, listed: true }, 'render')
    assert.equal(listed.showLogin, false)
    assert.equal(card.retention, connected ? '' : recover ? 'Open Relay on the iPhone or Mac where you signed in to ChatGPT.'
      : 'Connect ChatGPT to sign in on this device.')
  }
  display(await send(check))
  const providers = ['zen', 'anthropic']
  while (providers.length) {
    const provider = providers.splice(pick(providers.length), 1)[0]
    let connected = false
    const card = (editing, present) => step({ event: 'account', provider, connected, editing, present }, 'render')
    const loss = pick(2) ? 'save' : 'remove'
    for (const action of ['save', 'save', 'remove']) {
      const save = action === 'save'
      const before = card(false, false)
      assert.equal(before.showDisconnect, connected)
      assert.equal(before.showLogin, false)
      assert.equal(before.label, connected ? 'Replace key' : 'Add key')
      if (save) {
        assert.equal(card(true, false).save, false)
        assert.equal(card(true, true).save, true)
      }
      const plan = step({ event: 'credential', action, provider, present: save }, 'request')
      assert.equal(plan.method, save ? 'POST' : 'DELETE')
      assert.equal(plan.path, `/api/credential/${provider}`)
      if (save && !connected) {
        const denied = await world.exchange(plan.path, { key: 'synthetic' }, { origin: 'https://other.invalid' })
        assert.equal(denied.status, 403)
        step({ event: 'session', status: denied.status, json: denied.headers.get('content-type').startsWith('application/json') }, 'continue')
        step({ event: 'changed', action, provider, status: denied.status }, 'failed')
        assert.equal((await send(check)).body[provider], false)
      }
      const reply = await send(plan, save ? { key: `synthetic-${pick(100)}` } : undefined)
      assert.equal(reply.body[provider], save)
      const lost = action === loss && connected !== save
      const change = step({ event: 'changed', action, provider, status: lost ? 0 : reply.status }, lost ? 'failed' : 'refresh')
      if (change.effect !== 'failed') connected = change.connected
      assert.equal(card(false, false).showDisconnect, lost ? !save : save)
      if (lost) await restart()
      const confirmed = await send(check)
      display(confirmed)
      connected = confirmed.body[provider]
      assert.equal(connected, save)
    }
  }

  const wait = step({ event: 'wait' }, 'wait')
  assert.equal(wait.delay, 600000)
  const attempts = ['cancel', 'expire', 'untrusted']
  let snapshot, late
  function accept({ status, body }, want) {
    const result = step({ event: 'device', apple: true, present: !!body.snapshot, signedOut, status }, want)
    if (result.effect === 'clear') snapshot = undefined
    if (result.effect === 'persist') snapshot = body.snapshot
  }
  while (!snapshot) {
    const fault = attempts.length ? attempts.splice(pick(attempts.length), 1)[0] : 'complete'
    const begin = step({ event: 'credential', action: 'login' }, 'request')
    assert.equal(begin.delay, wait.delay)
    const end = now() + begin.delay
    const { body, status } = await send(begin, {})
    const url = new URL(body.url)
    if (fault === 'untrusted') url.host = 'other.invalid'
    const link = step({ event: 'login', action: 'login', apple: true, status, present: true,
      secure: url.protocol === 'https:', trusted: url.host === 'auth.openai.com' }, fault === 'untrusted' ? 'failed' : 'authorize')
    if (link.effect === 'failed') continue
    const params = url.searchParams
    nonce = params.get('nonce')
    const state = params.get('state')
    const callback = { url: `${params.get('redirect_uri')}?state=${state}&code=test&client_id=client`, device: true }
    let listening = link.showCancel
    const receive = (token, want) => step({ event: 'credential', action: 'callback', apple: true,
      active: listening, matches: token === state }, want)
    receive(world.uuid(), 'ignore')
    if (fault === 'cancel') {
      listening = step({ event: 'login', action: 'cancel', apple: true }, 'dismiss').effect !== 'dismiss'
      receive(state, 'ignore')
      step({ event: 'login', action: 'cancel' }, 'reload')
      continue
    }
    const poll = step({ event: 'wait', expires: end, now: now(), connected: (await send(check)).body.connected }, 'poll')
    assert.equal(poll.delay, 3000)
    advance(fault === 'expire' ? begin.delay : poll.delay * (1 + pick(5)))
    await restart()
    const request = receive(state, 'request')
    listening = false
    step({ event: 'login', action: 'cancel', apple: true, finishing: true }, 'ignore')
    receive(state, 'ignore')
    const response = await send(request, callback)
    step({ event: 'login', action: 'callback', apple: true, status: response.status }, fault === 'expire' ? 'failed' : 'complete')
    // A pasted duplicate bypasses the Apple listener, but not the Worker.
    const paste = step({ event: 'credential', action: 'callback', active: true }, 'request')
    const duplicate = await send(paste, { url: callback.url })
    assert.equal(duplicate.status, 400)
    assert.equal(step({ event: 'login', action: 'callback', status: duplicate.status }, 'failed').showLogin, true)
    late = await send(check)
    step({ event: 'wait', expires: end, now: now(), connected: late.body.connected }, 'reload')
    assert.equal(exchanges, fault === 'expire' ? 0 : 1)
    if (fault === 'complete') {
      accept(response, 'persist')
      assert.ok(snapshot)
      assert.ok(!Object.hasOwn(late.body, 'snapshot'), 'web status leaked a device credential')
      const web = step({ event: 'login', status: late.status, connected: late.body.connected }, 'render')
      assert.ok(web.showDisconnect && !web.showLogin)
      display(late)
    }
  }

  await restart()
  display(await send(check))
  const device = step({ event: 'device', apple: true, present: !!snapshot }, 'request')
  assert.equal(device.method, 'POST')
  const outage = await world.exchange(device.path, { snapshot }, { origin: 'https://other.invalid' })
  accept({ status: outage.status, body: await outage.json() }, 'ignore')
  accept(await send(device, { snapshot }), 'ignore')
  advance(600000)
  unavailable = true
  const pending = await send(device, { snapshot })
  assert.equal(pending.status, 202)
  accept(pending, 'persist')
  unavailable = false
  const rotated = await send(device, { snapshot })
  accept(rotated, 'persist')
  assert.equal(exchanges, 2)

  // Native sync refreshes device credentials before a prompt or handoff.
  // Revoke between those two requests while an older settings GET is in flight.
  let state = await world.request('state'), credentials
  const chat = () => view({ state, page: 'chat', thread: 'scout', chatGPTConnected: credentials?.connected })
  async function dispatch(op, fields) {
    const row = chat().rows.find(r => r.action.type === op)
    const { command } = submit(state, row, fields)
    const begin = clientStep('transport', { event: 'begin', command: true, apple: true, current: state.revision,
      client: !!command.clientId, op: command.type })
    if (begin.checkCredential && snapshot) {
      const { status, body } = await send(check)
      const plan = step({ event: 'settings', apple: true, status, present: !!body, connected: body.connected,
        previous: credentials?.connected, current: credentials?.connected })
      if (plan.effect === 'show') credentials = body
    }
    const response = await world.exchange(begin.path, command)
    assert.equal(response.status, 200)
    state = await response.json()
  }
  await dispatch('message.send', { text: 'Hand off', clientId: world.uuid() })
  assert.equal(credentials?.connected, true)
  const started = credentials.connected
  const staleCheck = await send(check)
  const remove = step({ event: 'credential', action: 'remove' }, 'request')
  assert.equal(remove.method, 'DELETE')
  for (const want of ['refresh', 'warn']) {
    const { status, body } = await send(remove)
    step({ event: 'changed', action: 'remove', status, revoked: body.revoked }, want)
  }
  await dispatch('run.reassign', {})
  assert.equal(credentials?.connected, false, 'handoff retained the revoked account')
  assert.equal(state.runs.at(-1).botId, 'writer')
  // The older task is cancelled before decoding its now-stale response.
  const cancelled = step({ event: 'settings', apple: true, previous: started,
    current: credentials.connected, cancelled: true, present: false })
  if (cancelled.effect === 'hide') credentials = undefined
  if (cancelled.effect === 'show') credentials = staleCheck.body
  const card = cancelled.render && credentials && step({ event: 'account', apple: true, connected: credentials.connected })
  assert.ok(card?.showLogin && !card.showDisconnect, 'cancelled refresh hid or restored the revoked account')
  accept(await send(device, { snapshot }), 'clear')
  display(await send(check))
  assert.equal(previous, false)
  assert.equal(workspace('logout', 'discard').path, '/cdn-cgi/access/logout')
  for (const reply of pick(2) ? [rotated, late] : [late, rotated]) {
    if (reply === late) display(reply)
    else accept(reply, 'clear')
    assert.equal(snapshot, undefined)
    assert.equal(previous, false)
  }
  await setup(step, view, pick)
}

async function setup(step, view, pick) {
  const upstream = syntheticUpstream('zen', [])
  using world = host(upstream, {}, [])
  await world.drain()
  const { target } = upstream.server
  const inputs = [['headers', ['bad']], ['headers', { count: pick(100) }], ['bearer', ''],
    ['headers', { authorization: `Bearer ${target.auth.token}` }], ['bearer', target.auth.token]]
  let accepted = 0
  while (inputs.length) {
    const [auth, value] = inputs.splice(pick(inputs.length), 1)[0]
    const state = await world.request('state')
    assert.ok(view({ state, page: 'connections', thread: 'scout' }).rows.some(row => row.kind === 'setup'))
    const change = step({ event: 'setup', transport: target.type, auth }, 'reject')
    assert.equal(change.required, true)
    const valid = auth === 'headers' ? !!value.authorization : !!value
    const plan = step({ event: 'setup', transport: target.type, auth, present: !!value,
      object: typeof value === 'object' && !Array.isArray(value),
      textValues: Object.values(value).every(v => typeof v === 'string') }, valid ? 'connect' : 'reject')
    if (plan.effect === 'connect') {
      await world.request('mcp', { type: plan.effect, name: auth,
        target: { type: plan.target, url: target.url, auth: { type: auth, [plan.field]: value } } })
      accepted++
    }
    assert.equal((await world.request('state')).mcp.connections.length, accepted)
  }
}
