// bun provider/fake-sim.mjs after bun run build. The actual Run, Workspace
// and provider parser must discard partial replies across restart and retry.
import assert from 'node:assert/strict'
import { submit } from '../client/commands.sim.mjs'
import { clientStep } from '../client/web/view.mjs'
import { project } from '../runtime/schedules.mjs'
import { peer } from '../runtime/world.mjs'
import { host, legacyHost } from '../runtime/world-host.mjs'
import { accounts, endpoints, syntheticUpstream } from './upstream.mjs'

const seed = Number(process.argv[2] ?? 42)
assert.equal(seed, seed >>> 0)

// Only the issuer and signature verifier are synthetic. Eviction loses the
// hosted grant, so the second device must present the actual issued snapshot.
function identity(upstream) {
  let nonce
  const model = upstream.fetch
  upstream.env = {}
  upstream.fetch = async (url, init) => {
    if (url === 'https://auth.openai.com/api/accounts/oauth/revoke') return new Response(null)
    if (url !== 'https://auth.openai.com/api/accounts/oauth/token') return model(url, init)
    return Response.json({ id_token: 'eyJraWQiOiJzaW0ifQ.e30.fake', token_type: 'bearer', expires_in: 3600,
      scope: 'openid offline_access resource.invoke chatgpt.tokens.use.direct', access_token: 'fake-chatgpt', refresh_token: 'synthetic' })
  }
  return {
    effects: { randomUrl: n => 'a'.repeat(n), 'jose.verify': () => ({ sub: 'owner', nonce }) },
    async begin(world) {
      const login = new URL((await world.request('credential/login', {})).url).searchParams
      nonce = login.get('nonce')
      return `${login.get('redirect_uri')}?code=sim&state=${login.get('state')}&client_id=issued`
    },
    async login(world, device = false) {
      return world.exchange('/api/credential/callback', { url: await this.begin(world), device })
    },
  }
}

// Replace the API key while discovery is suspended. The old catalog must not
// survive, and the retry's chosen model must reach the same provider after eviction.
async function discovery(replaceFirst) {
  const trace = []
  const upstream = syntheticUpstream('anthropic', [{ prompt: 'Route?', chunks: ['OK'] }])
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  using world = legacyHost({ ...upstream, async fetch(url, init) {
    if (init.method !== 'GET') return upstream.fetch(url, init)
    const request = new Request(url, init)
    assert.equal(request.url, 'https://api.anthropic.com/v1/models?limit=100')
    if (request.headers.get('x-api-key') === 'old') {
      started.resolve()
      await release.promise
      return Response.json({ data: [{ id: 'old-model' }] })
    }
    assert.equal(request.headers.get('x-api-key'), upstream.key)
    return Response.json({ data: [{ id: 'retired', lifecycle: 'retired' },
      { id: 'claude-sonnet-5-5', display_name: 'Account Sonnet', lifecycle: 'active' }] })
  } }, {}, trace)
  await world.drain()
  const pick = listing => clientStep('forms', { event: 'model', provider: 'anthropic:', listing })
  const path = pick('').modelsPath
  await world.request('credential/anthropic', { key: 'old' })
  const stale = world.exchange(path)
  await Promise.race([started.promise, stale.then(() => assert.fail('missing discovery'))])
  if (replaceFirst) await world.request('credential/anthropic', { key: upstream.key })
  release.resolve()
  assert.equal((await stale).status, replaceFirst ? 409 : 200)
  if (!replaceFirst) await world.request('credential/anthropic', { key: upstream.key })
  const picker = pick(await (await world.exchange(path)).text())
  assert.deepEqual(picker.choices, [{ id: 'claude-sonnet-5-5', title: 'Account Sonnet' }])
  const { command } = clientStep('forms', { event: 'submit', kind: 'profile', text: 'Scout', action: { botId: 'scout' },
    provider: picker.provider, model: picker.choices[0].id })
  await world.request('command', command)
  await world.restart()
  await world.request('command', { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Route?', clientId: 'model' })
  while (await world.tick()) {}
  assert.equal((await world.request('state')).runs[0].status, 'completed')
  upstream.assertDone()
  return trace
}
for (const before of [!!(seed & 1), !(seed & 1)]) assert.deepEqual(await discovery(before), await discovery(before))

async function run(account, upstream) {
  const trace = []
  const auth = identity(upstream)
  using world = legacyHost(upstream, { duplicateParity: seed % 2 }, trace, auth.effects)
  await world.drain()
  if (account === 'chatgpt') assert.equal((await auth.login(world)).status, 200)
  else {
    await world.request(`credential/${account}`, { key: upstream.key })
    await world.request('command', { type: 'bot.update', botId: 'scout', name: 'Scout', instructions: '', model: upstream.model })
  }
  await world.request('command', { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Route?', clientId: 'send' })
  for (let attempt = 1; attempt <= 3; attempt++) {
    while (await world.tick()) {}
    const { runs, messages } = await world.request('state')
    assert.equal(upstream.calls.length, attempt)
    assert.equal(runs.length, 1)
    trace.push([runs[0].status, messages.length])
    if (attempt < 3) {
      assert.equal(runs[0].status, 'failed')
      assert.equal(messages.length, 1)
      assert.doesNotMatch(runs[0].text, /partial/)
      if (attempt === 1 + (seed % 2)) {
        await world.restart()
        if (account === 'chatgpt') assert.equal((await auth.login(world)).status, 200)
      }
      await world.request('command', { type: 'run.retry', runId: runs[0].id, clientId: `retry-${attempt}` })
    } else {
      assert.equal(runs[0].status, 'completed')
      assert.equal(messages.length, 2)
      assert.equal(messages[1].replyTo, messages[0].id)
      assert.equal(messages[1].text, 'North 🌲')
    }
  }
  upstream.assertDone()
  return trace
}

for (const account of accounts) {
  const faults = [
    { prompt: 'Route?', status: 429 },
    { prompt: 'Route?', chunks: ['partial'], truncate: true },
  ]
  if (seed & 2) faults.reverse()
  const upstream = syntheticUpstream(account, [...faults, { prompt: 'Route?', chunks: ['North ', '🌲'] }])
  const trace = await run(account, upstream)
  assert.deepEqual(await run(account, upstream.replay()), trace)
  console.log(`${account}: 429, incomplete stream and successful retry replayed`)
}

// A second client can restore the grant without refreshing this client's account.
async function recovery() {
  const upstream = syntheticUpstream('chatgpt', [{ prompt: 'second', chunks: ['success'] }])
  const auth = identity(upstream), trace = []
  using world = legacyHost(upstream, { duplicateParity: seed % 2 }, trace, auth.effects)
  const phone = peer('phone', trace)
  await world.drain()
  const { snapshot } = await (await auth.login(world, true)).json()
  assert.ok(snapshot)
  await world.restart()
  for (const text of ['first', 'second', 'third']) {
    const connected = text === 'second'
    if (connected) assert.equal((await world.request('credential/restore', { snapshot })).connected, true)
    if (text === 'third') {
      if (seed & 1) await world.restart()
      await world.request('credential/restore', { snapshot, disconnect: true })
      await world.request('credential/restore', { snapshot }, 409)
    }
    await world.request('command', { type: 'message.send', threadId: 'scout', botId: 'scout', text, clientId: text })
    while (await world.tick()) {}
    phone.receive({ status: 200, state: await world.request('state') })
    const rows = phone.screen().rows
    assert.equal(phone.state.runs.at(-1).status, connected ? 'completed' : 'failed')
    assert.equal(rows.filter(r => r.kind === 'connectChatGPT').length, connected ? 0 : 1)
    assert.ok(rows.some(r => r.action.type === 'run.retry' && r.action.runId === phone.state.runs[0].id))
  }
  upstream.assertDone()
  return trace
}
assert.deepEqual(await recovery(), await recovery())

// A provider 401 asks for reconnection without signing out of the workspace.
// A later workspace 401 must instead fence every outstanding client callback.
async function chat({ account, offlineMs, lateFirst }, upstream) {
  const trace = []
  const auth = identity(upstream)
  using world = legacyHost(upstream, { duplicateParity: offlineMs % 2 }, trace, auth.effects)
  const phone = peer('phone', trace)
  const { request } = world
  const rows = () => phone.screen().rows
  const receive = state => phone.receive({ status: 200, state })
  const settle = async () => { while (await world.tick()) {} }
  async function saveKey() {
    const save = clientStep('accounts', { event: 'credential', action: 'save', provider: account, present: true })
    assert.equal(save.method, 'POST')
    assert.equal((await request(save.path.slice(5), { key: upstream.key }))[account], true)
  }
  await world.drain()
  if (account === 'chatgpt') assert.equal((await auth.login(world)).status, 200)
  else {
    await saveKey()
    await request('command', { type: 'bot.update', botId: 'scout', name: 'Scout', instructions: '', model: upstream.model })
  }
  receive(await request('state'))
  const compose = (text, attachment = false) => submit(phone.state, rows().find(r => r.kind === 'compose'),
    { clientId: world.uuid(), text, attachment }).command
  const source = '~~~???' // Standard Base64 contains both + and /.
  const completion = { event: 'file', name: 'map.txt', bytes: source.length, utf8: true }
  const writes = []
  async function deliver(plan, intent) {
    trace.push(['callback', plan.effect])
    if (plan.effect === 'request') {
      writes.push(plan.path)
      return world.exchange(plan.path, { url: intent })
    }
    if (plan.effect === 'attach') {
      // The peer queues the wire command. The composer owns the file by receipt.
      phone.queue(intent)
      writes.push('command')
      const attachment = { name: plan.name, type: plan.mime, data: btoa(source) }
      return request('command', { ...phone.next, attachment })
    }
  }
  const callback = active => clientStep('accounts', { event: 'credential', action: 'callback', apple: true, active, matches: true })
  const send = compose('Route?', true)
  const draft = clientStep('drafts', { event: 'enqueue', apple: true, composing: true, intent: { ...send, attached: true } })
  assert.equal(draft.transfer, send.threadId)
  assert.equal(draft.send, send.clientId)
  const sent = await deliver(clientStep('media', completion), send)
  assert.equal(phone.pending, 1)
  const receipt = phone.receive({ status: 200, state: sent, command: true, chat: true, clientId: send.clientId })
  assert.deepEqual(receipt.confirmed, [send.clientId])
  assert.equal(phone.pending, 0)
  assert.deepEqual(clientStep('drafts', { event: 'settle', apple: true, outbox: draft.outbox, confirmed: receipt.confirmed }).remove, [send.clientId])
  await settle()
  receive(await request('state'))
  const failed = phone.state.runs[0]
  assert.equal(failed.status, 'failed')
  const label = { zen: 'OpenCode Zen', anthropic: 'Claude', chatgpt: 'ChatGPT' }[account]
  assert.equal(failed.text, `Connect ${label} to continue`)
  assert.equal(phone.state.messages.length, 1)
  assert.equal(rows()[0].detail, 'Route?\nmap.txt')
  assert.equal(phone.state.messages[0].attachment.data, '')
  await world.restart()
  if (account === 'chatgpt') {
    assert.ok(rows().some(r => r.kind === 'connectChatGPT'))
    const response = await deliver(callback(true), await auth.begin(world))
    const login = clientStep('accounts', { event: 'login', apple: true, action: 'callback', status: response.status })
    // Account recovery does not advance the transcript revision.
    const connected = phone.screen('chat', login.effect === 'complete' && (await response.json()).connected).rows
    assert.ok(!connected.some(r => r.kind === 'connectChatGPT' || r.detail === failed.text))
    assert.ok(connected.some(r => r.action.type === 'run.retry' && r.action.runId === failed.id))
  } else {
    assert.equal((await request('credential'))[account], false)
    await saveKey()
  }
  const retry = rows().find(r => r.action.type === 'run.retry')
  assert.equal(retry.action.runId, failed.id)
  phone.queue(submit(phone.state, retry, { clientId: world.uuid() }).command)
  receive(await request('command', phone.next))
  assert.equal(phone.pending, 0)
  await settle()
  receive(await request('state'))
  assert.equal(phone.state.runs.length, 1)
  assert.equal(phone.state.messages[1].replyTo, failed.messageId)
  assert.equal(phone.state.messages[1].text, 'North 🌲')

  const socket = await request('events', undefined, 101, { upgrade: 'websocket' })
  phone.queue(compose('Distance?'))
  const ack = await request('command', phone.next)
  const running = settle()
  await Promise.race([upstream.held('reply'), running.then(() => assert.fail('missed model barrier'))])
  let partial
  try {
    partial = await request('state')
    assert.equal(partial.runs.at(-1).status, 'running')
    assert.equal(partial.runs.at(-1).text, 'Two')
    assert.equal(socket.frames.at(-1), partial.revision)
    phone.receive({ event: socket.frames.at(-1), connected: true })
    socket.close()
    const close = clientStep('transport', { event: 'close', apple: true, plan: phone.receive({ connected: false }) })
    assert.equal(close.effect, 'schedule')
    assert.ok(offlineMs < close.ms)
    world.advance(offlineMs)
    const importIntent = compose('Delayed file', true)
    const redirect = await auth.begin(world)
    const headers = { authorization: 'expired' }
    const lost = await world.exchange('/api/state', undefined, headers)
    const probe = clientStep('accounts', { event: 'session', status: lost.status, get: true })
    assert.equal(probe.effect, 'request')
    const res = await world.exchange(probe.path, undefined, headers)
    assert.equal(res.status, 401)
    const expired = clientStep('accounts', { event: 'session', status: res.status, get: true, active: true })
    const workspace = clientStep('accounts', { event: 'workspace', action: expired.effect })
    const denied = phone.receive({ status: workspace.effect === 'browser' ? res.status : 0 })
    assert.ok(denied.signOut && !denied.pollMs && !denied.reconnectMs)
    assert.equal(clientStep('transport', { event: 'close', apple: true, plan: denied }).effect, 'stop')
    const cancel = denied.signOut && clientStep('media', { event: 'cancelImport' })
    const pending = phone.pending, revision = partial.revision
    assert.deepEqual(writes, account === 'chatgpt' ? ['command', '/api/credential/callback'] : ['command'])
    writes.length = 0
    const callbacks = [() => deliver(clientStep('media', { ...completion, cancelled: cancel.effect === 'clear' }), importIntent),
      () => deliver(callback(!denied.signOut), redirect)]
    for (const complete of lateFirst ? callbacks.reverse() : callbacks) {
      await complete()
      assert.deepEqual(writes, [])
      assert.equal(phone.pending, pending)
      assert.equal((await request('state')).revision, revision)
    }
  } finally {
    upstream.release('reply')
    await running
  }
  const final = await request('state')
  assert.deepEqual(final.messages.map(m => m.text), ['Route?', 'North 🌲', 'Distance?', 'Two miles.'])
  assert.equal(final.messages[3].replyTo, final.messages[2].id)
  const callbacks = [{ state: ack, command: true, chat: true, clientId: ack.messages[2].clientId }, { state: partial }]
  for (const callback of lateFirst ? callbacks.reverse() : callbacks) {
    const late = phone.receive({ status: 200, ...callback })
    assert.ok(late.signOut && !late.accepted && !late.apply && !late.refresh)
    assert.equal(phone.state, undefined)
  }
  assert.deepEqual(upstream.calls, ['model', 'model', 'model'])
  upstream.assertDone()
  return trace
}

const journeys = project('chat_journey', seed)
assert.deepEqual(journeys.map(({ account, lateFirst }) => [account, lateFirst]),
  ['zen', 'anthropic', 'chatgpt'].flatMap(account => [[account, false], [account, true]]))
for (const journey of journeys) {
  const upstream = syntheticUpstream(journey.account, journey.replies)
  const trace = await chat(journey, upstream)
  assert.deepEqual(await chat(journey, upstream.replay()), trace)
}
console.log(`Chat seed ${seed}: ${journeys.length} attachment, retry and sign-out journeys replayed`)

// Independent peers validate their own endpoint, credential, model and SSE.
// The run must never forward one child's output to its sibling or publish it.
async function delegate(mode) {
  const trace = [], calls = []
  const task = 'Which trail?'
  const text = mode === 'retry' ? `/agents zen:glm-5.3 anthropic:claude-sonnet-5-5\n${task}`
    : `Scout, please spawn subagents using GLM-5.3 and Claude Sonnet 5.5 to ${task}`
  const success = mode === 'retry' || mode === 'publish'
  const paused = mode === 'cancel' || mode === 'crash'
  const zen = { prompt: task, chunks: ['North'] }
  const peers = [
    syntheticUpstream('zen', paused ? [{ ...zen, hold: 'child', after: 1 }] : mode === 'retry' ? [zen, zen] : success ? [zen] : []),
    syntheticUpstream('anthropic', [...(mode === 'retry' ? [{ prompt: task, status: 429 }] : []),
      ...(success || paused ? [{ prompt: task, chunks: ['South'] }] : [])]),
    syntheticUpstream('chatgpt', success ? [{ chunks: ['Take the ridge.'] }] : []),
  ]
  const upstream = { calls, async fetch(url, init) {
    const req = new Request(url, init)
    if (req.method === 'GET') return Response.json({ models: [], data: [] })
    const i = endpoints.indexOf(req.url)
    const body = await req.clone().json()
    calls.push([accounts[i], body.model])
    assert.equal(body.tools, undefined)
    assert.doesNotMatch(JSON.stringify(body), /private instruction/)
    if (i === 2) {
      const prompt = body.input.at(-1).content
      assert.match(prompt, /Which trail\?/)
      assert.match(prompt, /zen:glm-5\.3.*North.*anthropic:claude-sonnet-5-5.*South/)
    }
    return peers[i].fetch(req)
  } }
  using scope = new DisposableStack()
  const auth = identity(upstream)
  let world = scope.use(legacyHost(upstream, { publish: mode === 'publish' && (seed & 1 ? 'after' : 'before'), duplicateParity: seed % 2 }, trace, auth.effects))
  const command = body => world.request('command', body)
  const settle = async () => { while (await world.tick()) {} return world.request('state') }
  await world.drain()
  if (mode !== 'signed-out') assert.equal((await auth.login(world)).status, 200)
  if (mode !== 'missing') for (const name of ['zen', 'anthropic']) await world.request(`credential/${name}`, { key: `fake-${name}` })
  await command({ type: 'bot.update', botId: 'scout', name: 'Scout', instructions: 'private instruction', model: 'gpt-6.3-astra' })
  const send = { type: 'message.send', botId: 'scout', threadId: 'scout', text, clientId: 'send' }
  if (mode === 'deny') {
    const group = await command({ type: 'group.create', name: 'Team', botIds: ['scout'] })
    const runId = (await command(send)).runs[0].id
    await command({ type: 'run.reassign', runId, botId: 'writer' })
    assert.equal((await settle()).runs[0].status, 'failed')
    const model = `zen:${String.fromCharCode(97 + seed % 20)}`
    const invalid = [['zen:glm-5.3', 'gpt-6'], ['chatgpt:zen:glm-5.3', 'anthropic:other'], [model, model],
      Array.from({ length: 5 + seed % 3 }, (_, i) => `${model}${i}`)]
    const denied = [{ threadId: group.threads.at(-1).id }, { attachment: { name: 'map.txt', type: 'text/plain', data: 'YQ==' } },
      ...invalid.map(names => ({ text: `/agents ${names.join(' ')}\n${task}` }))]
    const ambiguous = ['Use Sonnet and GLM-5.3 as subagents to', 'Spawn subagents to',
      'Spawn one subagent using GLM-5.3 and Claude Sonnet 5.5 to', 'Scout, use five DeepSeek agents to',
      'Spawn subagents using GLM-5.3 but not Claude Sonnet 5.5 to']
    // Interleave denied and ambiguous requests in one history. No child may
    // run even when a duplicate send crosses eviction or a clarification.
    let draw = seed
    while (denied.length || ambiguous.length) {
      draw = (Math.imul(draw, 1664525) + 1013904223) >>> 0
      const index = draw % (denied.length + ambiguous.length)
      const reject = index < denied.length
      const patch = reject ? denied.splice(index, 1)[0] : { text: `${ambiguous.splice(index - denied.length, 1)[0]} ${task}` }
      const message = { ...send, ...patch, clientId: world.uuid() }
      const { runs } = await command(message)
      if ((draw & 4) || denied.length + ambiguous.length === 5) {
        world = scope.use(world.crash())
        await world.drain()
        assert.equal((await auth.login(world)).status, 200)
      }
      assert.equal((await command(message)).runs.length, runs.length)
      const state = await settle()
      assert.equal(state.runs.at(-1).status, reject ? 'failed' : 'completed')
      if (!reject) assert.match(state.messages.at(-1).text, /Which models.*Claude Sonnet 5\.6.*Claude Sonnet 5\.5/)
      assert.equal(calls.length, 0)
      trace.push([index, state.runs.at(-1).status])
    }
  } else {
    const runId = (await command(send)).runs[0].id
    if (paused) {
      await world.tick()
      const active = world.tick()
      await Promise.race([peers[0].held('child'), active.then(() => assert.fail('missed barrier'))])
      assert.equal(peers[1].calls.length, 1, 'second model did not run while first was suspended')
      assert.equal((await world.request('state')).runs[0].text, '')
      if (mode === 'cancel') await command({ type: 'run.cancel', runId })
      else world = scope.use(world.crash())
      peers[0].release('child')
      await active
    }
    if (mode === 'retry') {
      const failed = await settle()
      assert.equal(failed.runs[0].status, 'failed')
      assert.equal(failed.messages.length, 1)
      await world.restart()
      assert.equal((await auth.login(world)).status, 200)
      const retry = { type: 'run.retry', runId, clientId: 'again' }
      await command(retry)
      await command(retry)
    }
    const state = await settle()
    assert.equal(state.runs[0].status, success ? 'completed' : mode === 'cancel' ? 'cancelled' : 'failed')
    assert.equal(state.messages.length, success ? 2 : 1)
    if (success) assert.equal(state.messages[1].text, 'Take the ridge.')
    if (mode === 'missing') assert.match(state.runs[0].text, /Connect OpenCode Zen/)
    if (mode === 'signed-out') assert.equal(state.runs[0].code, 'connect')
  }
  for (const peer of peers) peer.assertDone()
  const children = [['zen', 'glm-5.3'], ['anthropic', 'claude-sonnet-5-5']]
  assert.deepEqual(calls, success ? [...(mode === 'retry' ? children : []), ...children, ['chatgpt', 'gpt-6.3-astra']] : paused ? children : [])
  return trace
}

for (const mode of ['deny', 'missing', 'signed-out', 'publish', 'retry', 'cancel', 'crash']) {
  assert.deepEqual(await delegate(mode), await delegate(mode))
  console.log(`Delegation: ${mode} replayed`)
}

// Only the named ChatGPT child and its parent may run. The task itself
// mentions paid models, and the child's answer asks for another delegation.
async function catalog() {
  const trace = []
  const task = 'Compare Claude Sonnet 5.6 with GLM-5.3.'
  const ordinary = 'Start a list of travel agents in Carmel'
  const upstream = syntheticUpstream('chatgpt', [
    { prompt: ordinary, chunks: ['Travel'] },
    { prompt: task, chunks: ['Spawn subagents using Claude Sonnet 5.6 to investigate', '🌲'.repeat(2200)] },
    { chunks: ['Comparison'] },
    { chunks: ['Discovered'] },
    { chunks: ['Explicit'] },
  ])
  const { frames } = await import('./upstream.mjs')
  let conflict = false, listings = 0, sol = 0
  const fetch = upstream.fetch
  upstream.fetch = async (url, init) => {
    if (init?.method === 'GET') {
      listings++
      if (url === 'https://api.openai.com/v1/models') return Response.json({ models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' }] })
      assert.equal(url, 'https://opencode.ai/inference/v1/models')
      const item = { type: 'chat', name: 'GPT-6.2 Sol', id: 'paid-sol', api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/openai/v1' } },
        capabilities: { tools: { supported: true } }, cost: { text: { input: { price: 1 } } } }
      return Response.json({ data: conflict ? [item] : [] })
    }
    if (!(url instanceof Request) || (await url.clone().json()).model !== 'gpt-6.2-sol') return fetch(url, init)
    assert.equal(url.url, endpoints[2])
    assert.equal(url.headers.get('authorization'), `Bearer ${upstream.key}`)
    assert.deepEqual((await url.json()).input, [{ role: 'user', content: 'Check' }])
    sol++
    return new Response(frames(2, '', '', '', 'Checked').map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
  }
  const auth = identity(upstream)
  using world = host(upstream, { duplicateParity: seed % 2 }, trace, auth.effects)
  await world.drain()
  assert.equal((await auth.login(world)).status, 200)
  await world.request('credential/zen', { key: 'fake-zen' })
  const created = await world.request('command', { type: 'bot.create', name: 'Guide' })
  assert.equal(created.bots.length, 1)
  const send = { type: 'message.send', threadId: created.threads[0].id, botId: created.bots[0].id }
  await world.request('command', { ...send, text: ordinary, clientId: 'ordinary' })
  while (await world.tick()) {}
  assert.equal((await world.request('state')).messages.at(-1).text, 'Travel')
  assert.equal(listings, 0)
  await world.request('command', { ...send,
    text: `Use GPT-6.3 Astra as a subagent to ${task}`, clientId: 'single' })
  while (await world.tick()) {}
  assert.equal((await world.request('state')).messages.at(-1).text, 'Comparison')
  const ask = async text => {
    await world.request('command', { ...send, text, clientId: world.uuid() })
    while (await world.tick()) {}
    return (await world.request('state')).messages.at(-1).text
  }
  const request = 'Spawn a subagent with GPT-6.2 Sol to Check'
  assert.equal(await ask(request), 'Discovered')
  assert.equal(sol, 1)
  conflict = true
  if (seed & 1) {
    await world.restart()
    assert.equal((await auth.login(world)).status, 200)
  }
  assert.match(await ask(request), /chatgpt:gpt-6\.2-sol.*zen:paid-sol/)
  assert.equal(sol, 1)
  const before = listings
  assert.equal(await ask('/agents chatgpt:gpt-6.2-sol\nCheck'), 'Explicit')
  assert.equal(sol, 2)
  assert.equal(listings, before)
  upstream.assertDone()
  return trace
}
assert.deepEqual(await catalog(), await catalog())
