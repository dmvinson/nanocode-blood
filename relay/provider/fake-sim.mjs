// bun provider/fake-sim.mjs after bun run build. The actual Run, Workspace
// and provider parser must discard partial replies across restart and retry.
import assert from 'node:assert/strict'
import { submit } from '../client/commands.sim.mjs'
import { clientStep } from '../client/web/view.mjs'
import { project } from '../runtime/schedules.mjs'
import { peer } from '../runtime/world.mjs'
import { host, legacyHost } from '../runtime/world-host.mjs'
import { accounts, endpoints, syntheticUpstream } from './upstream.mjs'

// Replace the API key while discovery is suspended. The old catalog must not
// survive, and the retry's chosen model must reach the same provider after eviction.
{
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
  } }, {}, [])
  await world.drain()
  const pick = listing => clientStep('forms', { event: 'model', provider: 'anthropic:', listing })
  const path = pick('').modelsPath
  await world.request('credential/anthropic', { key: 'old' })
  const stale = world.exchange(path)
  await started.promise
  await world.request('credential/anthropic', { key: upstream.key })
  release.resolve()
  assert.equal((await stale).status, 409)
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
}

async function run(account, upstream) {
  const trace = []
  using world = legacyHost(upstream, {}, trace)
  await world.drain()
  if (account !== 'chatgpt') {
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
      await world.restart()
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
  const upstream = syntheticUpstream(account, [
    { prompt: 'Route?', status: 429 },
    { prompt: 'Route?', chunks: ['partial'], truncate: true },
    { prompt: 'Route?', chunks: ['North ', '🌲'] },
  ])
  const trace = await run(account, upstream)
  assert.deepEqual(await run(account, upstream.replay()), trace)
  console.log(`${account}: 429, incomplete stream and successful retry replayed`)
}

// A second client can restore the grant without refreshing this client's account.
{
  const upstream = syntheticUpstream('chatgpt', [{ prompt: 'second', chunks: ['success'] }])
  let connected = false
  upstream.env.CREDENTIALS.getByName = () => ({ accessToken: async () => connected ? upstream.key : null })
  using world = legacyHost(upstream, {}, [])
  const phone = peer('phone', [])
  await world.drain()
  for (const text of ['first', 'second', 'third']) {
    connected = text === 'second'
    await world.request('command', { type: 'message.send', threadId: 'scout', botId: 'scout', text, clientId: text })
    while (await world.tick()) {}
    phone.receive({ status: 200, state: await world.request('state') })
    const rows = phone.screen().rows
    assert.equal(phone.state.runs.at(-1).status, connected ? 'completed' : 'failed')
    assert.equal(rows.filter(r => r.kind === 'connectChatGPT').length, connected ? 0 : 1)
    assert.ok(rows.some(r => r.action.type === 'run.retry' && r.action.runId === phone.state.runs[0].id))
  }
  upstream.assertDone()
}

// A provider 401 asks for reconnection without signing out of the workspace.
// A later workspace 401 must instead fence every outstanding client callback.
async function chat({ account, offlineMs, lateFirst }, upstream) {
  const trace = []
  using world = legacyHost(upstream, {}, trace)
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
  if (account !== 'chatgpt') {
    await saveKey()
    await request('command', { type: 'bot.update', botId: 'scout', name: 'Scout', instructions: '', model: upstream.model })
  }
  receive(await request('state'))
  const compose = (text, attachment = false) => submit(phone.state, rows().find(r => r.kind === 'compose'),
    { clientId: world.uuid(), text, attachment }).command
  const source = '~~~???' // Standard Base64 contains both + and /.
  const completion = { event: 'file', name: 'map.txt', bytes: source.length, utf8: true }
  const file = clientStep('media', completion)
  assert.equal(file.effect, 'attach')
  const send = compose('Route?', true)
  const draft = clientStep('drafts', { event: 'enqueue', apple: true, composing: true, intent: { ...send, attached: true } })
  assert.equal(draft.transfer, send.threadId)
  assert.equal(draft.send, send.clientId)
  const attachment = { name: file.name, type: file.mime, data: btoa(source) }
  const sent = await request('command', { ...send, attachment })
  const receipt = phone.receive({ status: 200, state: sent, command: true, chat: true, clientId: send.clientId, outbox: draft.outbox })
  assert.deepEqual(receipt.confirmed, [send.clientId])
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
    // OAuth is external. The synthetic token source supplies the next grant.
    assert.ok(rows().some(r => r.kind === 'connectChatGPT'))
    assert.equal(clientStep('accounts', { event: 'login', apple: true, action: 'callback', status: 200 }).effect, 'complete')
    // Account recovery does not advance the transcript revision.
    const connected = phone.screen('chat', true).rows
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
    await request('state', undefined, 401, { authorization: 'expired' })
    const probe = clientStep('accounts', { event: 'session', status: 401, get: true })
    assert.equal(probe.effect, 'request')
    await request(probe.path.slice('/api/'.length), undefined, 401, { authorization: 'expired' })
    const expired = clientStep('accounts', { event: 'session', status: 401, get: true, active: true })
    assert.equal(expired.effect, 'expire')
    assert.equal(clientStep('accounts', { event: 'workspace', action: expired.effect }).effect, 'browser')
    const denied = phone.receive({ status: 401 })
    assert.ok(denied.signOut && !denied.pollMs && !denied.reconnectMs)
    assert.equal(clientStep('transport', { event: 'close', apple: true, plan: denied }).effect, 'stop')
    const cancel = clientStep('media', { event: 'cancelImport' })
    assert.equal(clientStep('media', { ...completion, cancelled: cancel.effect === 'clear' }).effect, 'none')
    assert.equal(clientStep('accounts', { event: 'credential', action: 'callback', apple: true,
      active: !denied.signOut, matches: true }).effect, 'ignore')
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

const seed = Number(process.argv[2] ?? 42)
assert.equal(seed, seed >>> 0)
const journeys = project('chat_journey', seed)
assert.deepEqual(journeys.map(j => [j.account, j.lateFirst]), accounts.flatMap(a => [[a, false], [a, true]]))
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
  const upstream = { calls, env: { CREDENTIALS: { getByName: () => ({
    fetch: async () => Response.json([]),
    accessToken: async () => mode === 'signed-out' ? null : peers[2].key,
    apiKey: async account => mode === 'missing' ? null : peers[accounts.indexOf(account)].key,
  }) } }, async fetch(url, init) {
    const req = new Request(url, init)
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
  let world = scope.use(legacyHost(upstream, { publish: mode === 'publish' && 'before', duplicateParity: 0 }, trace))
  const command = body => world.request('command', body)
  const settle = async () => { while (await world.tick()) {} return world.request('state') }
  await world.drain()
  await command({ type: 'bot.update', botId: 'scout', name: 'Scout', instructions: 'private instruction', model: 'gpt-6.3-astra' })
  const send = { type: 'message.send', botId: 'scout', threadId: 'scout', text, clientId: 'send' }
  if (mode === 'deny') {
    const group = await command({ type: 'group.create', name: 'Team', botIds: ['scout'] })
    const runId = (await command(send)).runs[0].id
    await command({ type: 'run.reassign', runId, botId: 'writer' })
    assert.equal((await settle()).runs[0].status, 'failed')
    for (const patch of [{ threadId: group.threads.at(-1).id }, { attachment: { name: 'map.txt', type: 'text/plain', data: 'YQ==' } },
      { text: '/agents zen:glm-5.3 gpt-6\nTask' }, { text: '/agents chatgpt:zen:glm-5.3 anthropic:other\nTask' },
      { text: '/agents zen:a zen:a\nTask' }, { text: '/agents zen:a zen:b zen:c zen:d zen:e\nTask' }]) {
      await command({ ...send, ...patch, clientId: world.uuid() })
      assert.equal((await settle()).runs.at(-1).status, 'failed')
    }
  } else if (mode === 'clarify') {
    for (const text of ['Use Sonnet and GLM-5.3 as subagents to compare trails', 'Spawn subagents to research this',
      'Spawn one subagent using GLM-5.3 and Claude Sonnet 5.5 to compare trails',
      'Scout, use five DeepSeek agents to research this', 'Spawn subagents using GLM-5.3 but not Claude Sonnet 5.5 to compare trails']) {
      await command({ ...send, text, clientId: world.uuid() })
      assert.match((await settle()).messages.at(-1).text, /Which models.*Claude Sonnet 5\.6.*Claude Sonnet 5\.5/)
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

for (const mode of ['deny', 'clarify', 'missing', 'signed-out', 'publish', 'retry', 'cancel', 'crash']) {
  assert.deepEqual(await delegate(mode), await delegate(mode))
  console.log(`Delegation: ${mode} replayed`)
}

// Only the named ChatGPT child and its parent may run. The task itself
// mentions paid models, and the child's answer asks for another delegation.
{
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
  upstream.env.CREDENTIALS.getByName = () => ({ accessToken: async () => upstream.key, async fetch(request) {
    listings++
    const provider = new URL(request.url).pathname.split('/').at(-1)
    if (provider === 'chatgpt') return Response.json([{ provider, id: 'gpt-6.2-sol', title: 'GPT-6.2 Sol' }])
    if (provider === 'zen' && conflict) return Response.json([{ provider, id: 'paid-sol', title: 'GPT-6.2 Sol' }])
    return Response.json([])
  } })
  const fetch = upstream.fetch
  upstream.fetch = async (url, init) => {
    if (!(url instanceof Request) || (await url.clone().json()).model !== 'gpt-6.2-sol') return fetch(url, init)
    assert.equal(url.url, endpoints[2])
    assert.equal(url.headers.get('authorization'), `Bearer ${upstream.key}`)
    assert.deepEqual((await url.json()).input, [{ role: 'user', content: 'Check' }])
    sol++
    return new Response(frames(2, '', '', '', 'Checked').map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
  }
  using world = host(upstream, {}, [])
  await world.drain()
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
  assert.match(await ask(request), /chatgpt:gpt-6\.2-sol.*zen:paid-sol/)
  assert.equal(sol, 1)
  const before = listings
  assert.equal(await ask('/agents chatgpt:gpt-6.2-sol\nCheck'), 'Explicit')
  assert.equal(sol, 2)
  assert.equal(listings, before)
  upstream.assertDone()
}
