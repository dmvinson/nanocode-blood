// From relay/: bun provider/network.sim.mjs [uint32 seed] [case index]
import assert from 'node:assert/strict'
import { legacyHost } from '../runtime/world-host.mjs'
import { project } from '../runtime/schedules.mjs'
import { clock } from '../runtime/clock.mjs'
import { syntheticUpstream } from './upstream.mjs'

export function networkSchedule(seed) {
  assert.equal(seed, seed >>> 0, 'expected uint32 seed')
  return project('network', seed)
}

async function exercise({ account, fault, width, delay, skew }, decisionMode) {
  const pressure = fault === 'Backpressure' || fault === 'Stale'
  const partial = fault === 'Partial' || fault === 'PartialText'
  const textReply = pressure || fault === 'PartialText'
  const upstream = syntheticUpstream(account, textReply ? [{ chunks: ['Trip ', '🌲'] }] : undefined)
  const issued = 1800000000000
  const time = clock(issued)
  const trace = [], progress = [], actions = []
  const gate = (pressure || fault === 'Cancel') && { entered: Promise.withResolvers(), resume: Promise.withResolvers() }
  let attempts = 0, refreshes = 0, pulls = 0, cancels = 0, delivered = false
  let nonce, bodyStream
  async function fetch(url, init) {
    if (String(url).startsWith('https://notes.test')) return upstream.fetch(url, init)
    if (url === 'https://auth.openai.com/api/accounts/oauth/token') {
      if (new URLSearchParams(init.body).get('grant_type') === 'authorization_code') {
        return Response.json({ id_token: 'eyJraWQiOiJzaW0ifQ.e30.fake', token_type: 'bearer', expires_in: 181,
          scope: 'openid offline_access resource.invoke chatgpt.tokens.use.direct', access_token: upstream.key, refresh_token: 'synthetic' })
      }
      refreshes++
      return Response.json({}, { status: 503 })
    }
    if (attempts++) return upstream.fetch(url, init)
    if (fault === 'LoseRequest') throw Error('offline')
    if (fault === 'FetchTimeout') time.advance(delay)
    const response = await upstream.fetch(url, init)
    if (fault === 'LoseResponse' || fault === 'Unauthorized') {
      await response.body.cancel()
      if (fault === 'LoseResponse') throw Error('offline')
      return new Response('private-response', { status: 401 })
    }
    // Preserve the proposal. Damage only the final event or its delimiter,
    // so dispatching a tool before the terminal frame is observable.
    let wire = await response.text()
    if (fault === 'Backpressure') {
      // A provider can split a UTF-16 pair between JSON events, independently
      // of where the transport splits the encoded bytes. Keep an intact control.
      const frame = wire.split('\n\n').find(line => line.includes('🌲'))
      assert.ok(frame)
      wire = wire.replace(frame, [frame, frame.replace('🌲', ' \\ud83c'), frame.replace('🌲', '\\udf32')].join('\n\n'))
    }
    const terminal = wire.lastIndexOf('data:')
    const body = fault === 'Malformed' ? wire.slice(0, terminal) + 'data: {\n\n'
      : partial ? wire.slice(0, -1) : wire
    const bytes = new TextEncoder().encode(body)
    let offset = 0
    bodyStream = new ReadableStream({
      async pull(stream) {
        pulls++
        if (offset === bytes.length) return stream.close()
        if (pulls === 2 && !pressure) {
          time.advance(delay)
          if (fault === 'Cancel') { gate.entered.resolve(); await gate.resume.promise }
          if (init.signal.aborted) return
        }
        const chunk = bytes.subarray(offset, offset + width)
        offset += chunk.length
        delivered = offset === bytes.length
        stream.enqueue(chunk)
      },
      cancel() { cancels++ },
    }, { highWaterMark: 0 })
    return new Response(bodyStream, { headers: response.headers })
  }
  const chat = account === 'chatgpt'
  using world = legacyHost({ ...upstream, env: {} }, { duplicateParity: width % 2 }, trace, {
    fetch, timeout: time.timeout, now: time.now, randomUrl: n => 'a'.repeat(n),
    'jose.verify': () => ({ sub: 'owner', nonce }),
  })
  const { request } = world
  async function connectChat() {
    const login = new URL((await request('credential/login', {})).url).searchParams
    nonce = login.get('nonce')
    await request('credential/callback', { url: `${login.get('redirect_uri')}?code=sim&state=${login.get('state')}&client_id=issued` })
  }
  await world.drain()
  if (chat) {
    await connectChat()
    time.advance(skew)
  } else await request(`credential/${account}`, { key: upstream.key })
  await request('command', { type: 'bot.update', botId: 'scout', name: 'Scout', instructions: '', model: upstream.model })
  await request('mcp', upstream.server)
  const [connection] = (await request('state')).mcp.connections
  const grant = { type: 'grant', connectionId: connection.id, botId: 'scout', tool: 'post_note', mode: 'ask' }
  await request('mcp', grant)
  const send = { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Post Trip', clientId: 'send' }
  const [run] = (await request('command', send)).runs
  if (!chat && delay % 2) await world.restart()
  await request('command', send)
  const update = world.workspace.progress.bind(world.workspace)
  world.workspace.progress = async (assignment, text) => {
    const before = pulls
    if (pressure) { gate.entered.resolve(); await gate.resume.promise }
    const accepted = await update(assignment, text)
    progress.push([text, before, pulls, accepted])
    return accepted
  }
  const invoke = world.workspace.invoke.bind(world.workspace)
  world.workspace.invoke = (assignment, ...args) => {
    actions.push([delivered, ...args])
    return invoke(assignment, ...args)
  }
  async function settle() {
    while (await world.tick()) {
      const state = await request('state')
      assert.equal(state.runs.length, 1)
      assert.ok(state.mcp.requests.length <= 1)
      assert.ok(!/fake-|private-response/.test(JSON.stringify(state)), 'provider data leaked into state')
      trace.push([state.runs[0].status, state.messages.length])
    }
  }
  const pending = settle()
  const cancelled = fault === 'Cancel' || fault === 'Stale'
  if (gate) {
    await Promise.race([gate.entered.promise, pending.then(() => assert.fail('missed stream barrier'))])
    if (pressure) time.advance(delay)
    if (fault === 'Stale') {
      // Lose the stop RPC. Only the Workspace's rejection of the delayed
      // progress update can now stop the reader; the signal is still live.
      const binding = world.workspace.env.RUNS
      const lookup = binding.getByName
      binding.getByName = () => ({ async cancel() { trace.push(['lost stop']) } })
      await request('command', { type: 'run.cancel', runId: run.id })
      binding.getByName = lookup
      assert.deepEqual(trace.at(-1), ['lost stop'])
    } else if (cancelled) await request('command', { type: 'run.cancel', runId: run.id })
    gate.resume.resolve()
  }
  await pending
  const { runs: [result], mcp, messages } = await request('state')
  const label = { chatgpt: 'ChatGPT', zen: 'OpenCode Zen', anthropic: 'Claude' }[account]
  const refresh = fault === 'RefreshDue' || fault === 'Expired'
  const approval = fault === 'Pass' || fault === 'BeforeRefresh'
  assert.equal(refreshes, Number(refresh))
  assert.equal(attempts, Number(!refresh))
  assert.deepEqual(upstream.calls.filter(c => c === 'model'), refresh || fault === 'LoseRequest' || fault === 'FetchTimeout' ? [] : ['model'])
  assert.ok(!upstream.calls.includes('tools/call'))
  const credentials = await request('credential')
  assert.equal(chat ? credentials.connected : credentials[account], chat || fault !== 'Unauthorized')
  assert.equal(mcp.requests.length, Number(approval))
  assert.deepEqual(actions, approval ? [[true, 0, connection.id, 'post_note', { text: 'Trip' }]] : [])
  assert.equal(result.status, cancelled ? 'cancelled' : approval ? 'waiting' : pressure ? 'completed' : 'failed')
  assert.equal(messages.length, fault === 'Backpressure' ? 2 : 1)
  if (fault === 'PartialText') assert.equal(progress[0][0], 'Trip ')
  if (pressure) {
    const [[text, before, after, accepted]] = progress
    assert.equal(accepted, fault !== 'Stale')
    assert.equal(text, 'Trip ')
    assert.ok(before > 0 && before === after)
    if (fault === 'Stale') {
      assert.equal(pulls, after)
    } else {
      assert.ok(after < pulls)
      assert.equal(result.text, 'Trip 🌲 🌲')
    }
  }
  const connect = `Connect ${label} to continue`
  if (result.status === 'failed') {
    const reconnect = refresh || fault === 'Unauthorized'
    assert.equal(result.text, reconnect ? connect : 'Could not finish the reply. Check provider sign-in and try again.')
    assert.equal(result.code || '', reconnect && chat ? 'connect' : '')
  }
  if (fault === 'Cancel' || fault === 'Timeout') assert.equal(pulls, 2)
  if (partial || fault === 'Malformed') assert.ok(delivered)
  if (pulls) assert.equal(cancels, partial ? 0 : 1)
  if (bodyStream) assert.equal(bodyStream.locked, false)
  if (approval) {
    assert.equal(mcp.requests[0].id, result.requestId)
    assert.equal(mcp.requests[0].status, 'pending')
    const revoke = decisionMode === 'invalidated'
    const decision = { type: 'decide', requestId: result.requestId, approve: decisionMode !== 'rejected' }
    if (revoke) {
      await request('mcp', { ...grant, mode: 'off' })
      await request('mcp', grant)
    }
    await request('mcp', decision, revoke ? 400 : 200)
    await world.restart()
    await request('mcp', decision, 400)
    if (chat) await connectChat()
    await settle()
    const final = await request('state')
    const outcome = final.mcp.requests[0].status
    assert.equal(outcome, decisionMode)
    assert.equal(final.runs[0].status, 'completed')
    assert.equal(upstream.calls.filter(c => c === 'tools/call').length, Number(outcome === 'completed'))
    assert.equal(final.messages[1].text, outcome === 'completed' ? 'Posted Trip.' : `post_note: ${outcome}. Check Approvals before retrying.`)
    upstream.assertDone()
    trace.push([outcome, attempts])
  }
  return { attempts, refreshes, pulls, cancels, progress, trace, status: result.status, elapsed: time.now() - issued }
}

export async function runNetwork(seed, index) {
  const plan = networkSchedule(seed)
  const common = ['Pass', 'LoseRequest', 'LoseResponse', 'Malformed', 'Partial', 'Backpressure',
    'Timeout', 'Cancel', 'Unauthorized', 'FetchTimeout', 'Stale', 'PartialText']
  const accounts = ['zen', 'anthropic', 'chatgpt']
  const outcomes = ['completed', 'rejected', 'invalidated']
  const matrix = accounts.flatMap(account => common.map(fault => `${account}:${fault}`))
  matrix.push('chatgpt:BeforeRefresh', 'chatgpt:RefreshDue', 'chatgpt:Expired')
  if (index !== undefined) assert.ok(Number.isInteger(index) && index >= 0 && index < plan.length)
  const trace = []
  for (const [i, item] of plan.entries()) {
    if (index !== undefined && i !== index) continue
    try {
      // Rotate all three decisions across protocols on every complete replay.
      const mode = item.fault === 'Pass' ? outcomes[(seed + accounts.indexOf(item.account)) % 3] : 'completed'
      const observed = await exercise(item, mode)
      assert.deepEqual(await exercise(item, mode), observed)
      trace.push([item, observed])
    } catch (cause) {
      throw Error(`Replay: bun provider/network.sim.mjs ${seed} ${i} (${item.account} ${item.fault})`, { cause })
    }
  }
  if (index === undefined) {
    assert.deepEqual(trace.map(([c]) => `${c.account}:${c.fault}`), matrix)
    const decisions = trace.filter(([c]) => c.fault === 'Pass').map(([, result]) => result.trace.at(-1)[0])
    assert.deepEqual(new Set(decisions), new Set(outcomes))
  }
  return trace
}

if (import.meta.main) {
  const seed = Number(process.argv[2] ?? 42)
  const trace = await runNetwork(seed, process.argv[3] === undefined ? undefined : Number(process.argv[3]))
  console.log(`network seed=${seed} replayed ${trace.length} scenarios`)
}
